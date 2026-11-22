import { createHash, randomBytes } from "node:crypto";

import type { Logging } from "homebridge";

import {
  AUTH_BASE_URL,
  COGNITO_DOMAIN_SUFFIX,
  COGNITO_LOGIN_USER_AGENT,
  MOBILE_APP_USER_AGENT,
  OAUTH_CLIENT_ID,
  OAUTH_REDIRECT_URI,
  OAUTH_SCOPES,
} from "./constants";
import {
  MelCloudApiError,
  MelCloudAuthenticationError,
  MelCloudCredentialsError,
  MelCloudTokenRejectedError,
} from "./errors";
import { isSuccessStatus, parseJsonText, redactUrl, transientStatusError } from "./responses";
import type { HttpClient, HttpResponse } from "../utils/http";

const CSRF_REGEXES = [
  /<input[^>]+name="_csrf"[^>]+value="([^"]+)"/i,
  /<input[^>]+value="([^"]+)"[^>]+name="_csrf"/i,
  /name="_csrf"\s+value="([^"]+)"/i,
];

const CALLBACK_PATH_REGEX = /\/connect\/authorize\/callback\?([^"' <>]+)/i;
const APP_REDIRECT_REGEX = /melcloudhome:\/\/[^"' <>]*/i;
const TOKEN_EXPIRY_BUFFER_MS = 60_000;

type Credentials = {
  email: string;
  password: string;
};

type AuthOperation = {
  kind: "login" | "recover";
  promise: Promise<void>;
};

type CognitoLoginPage = {
  url: string;
  html: string;
};

const toBase64Url = (value: Buffer): string => value.toString("base64url");

const formBody = (values: Record<string, string>): string => new URLSearchParams(values).toString();

const decodeHtmlAmpersands = (value: string): string => value.replace(/&amp;/g, "&");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseAuthJson = (response: HttpResponse, context: string): Record<string, unknown> => {
  let body: unknown;
  try {
    body = parseJsonText(response.text);
  } catch (error) {
    throw new MelCloudAuthenticationError(`${context} returned invalid JSON.`, { cause: error });
  }

  if (!isRecord(body)) {
    throw new MelCloudAuthenticationError(`${context} did not return a JSON object.`);
  }

  return body;
};

const throwIfTransient = (response: HttpResponse): void => {
  const error = transientStatusError(response);
  if (error) {
    throw error;
  }
};

const extractCsrfToken = (html: string): string | null => {
  for (const pattern of CSRF_REGEXES) {
    const match = html.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
};

const isCognitoHost = (url: string): boolean => new URL(url).hostname.endsWith(COGNITO_DOMAIN_SUFFIX);

/**
 * Returns the authorization code that `location` carries, or null when it carries none.
 * Throws when the redirect carries a state that is not the one this login generated.
 */
const readAuthorizationCode = (
  location: string,
  baseUrl: string,
  expectedState: string,
): string | null => {
  let url: URL;
  try {
    url = new URL(location, baseUrl);
  } catch {
    return null;
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return null;
  }

  const state = url.searchParams.get("state");
  if (state !== null && state !== expectedState) {
    throw new MelCloudAuthenticationError("MELCloud Home login returned an unexpected OAuth state.");
  }

  return code;
};

const parseExpiresIn = (value: unknown): number => {
  const expiresIn = Number(value);
  return Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
};

/**
 * Owns the OAuth tokens. Logins and token recoveries run one at a time: concurrent callers that
 * need a fresh token join the operation already running instead of starting their own.
 */
export class MelCloudAuth {
  private readonly log: Logging;
  private readonly http: HttpClient;

  private credentials?: Credentials;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private tokenExpiry = 0;
  private operation: AuthOperation | null = null;

  constructor(log: Logging, http: HttpClient) {
    this.log = log;
    this.http = http;
  }

  login(email: string, password: string): Promise<void> {
    this.credentials = { email, password };
    if (this.operation?.kind === "login") {
      return this.operation.promise;
    }

    // A login asked for during a recovery starts after it, so the two never share cookies or tokens.
    const previous = this.operation?.promise.catch(() => undefined) ?? Promise.resolve();
    return this.track(
      "login",
      previous.then(() => {
        this.clearTokenState();
        return this.performLogin();
      }),
    );
  }

  /** Returns a usable access token, refreshing it or logging in again first when it has expired. */
  async getAccessToken(): Promise<string> {
    if (this.accessToken && !this.isTokenExpired()) {
      return this.accessToken;
    }

    await this.recover();
    if (!this.accessToken) {
      throw new MelCloudAuthenticationError("No MELCloud Home access token is available.");
    }

    return this.accessToken;
  }

  /** The access token while it is valid, without refreshing it or logging in; otherwise null. */
  currentAccessToken(): string | null {
    return this.accessToken && !this.isTokenExpired() ? this.accessToken : null;
  }

  /** Recovers after the API rejected `rejectedToken`; does nothing when it was already replaced. */
  async handleRejectedToken(rejectedToken: string): Promise<void> {
    if (!this.operation && this.accessToken !== rejectedToken && !this.isTokenExpired()) {
      return;
    }

    if (!this.operation && this.accessToken === rejectedToken) {
      this.tokenExpiry = 0;
    }

    await this.recover();
  }

  private isTokenExpired(): boolean {
    return this.accessToken === null || Date.now() >= this.tokenExpiry - TOKEN_EXPIRY_BUFFER_MS;
  }

  private recover(): Promise<void> {
    if (this.operation) {
      return this.operation.promise;
    }

    return this.track("recover", this.refreshOrLogin());
  }

  private track(kind: AuthOperation["kind"], promise: Promise<void>): Promise<void> {
    const operation: AuthOperation = { kind, promise };
    this.operation = operation;
    const clear = (): void => {
      if (this.operation === operation) {
        this.operation = null;
      }
    };
    promise.then(clear, clear);
    return promise;
  }

  // A transient refresh failure keeps the refresh token and is rethrown; only a missing or
  // rejected refresh token leads to a full login with the stored credentials.
  private async refreshOrLogin(): Promise<void> {
    try {
      await this.refreshAccessToken();
      return;
    } catch (error) {
      if (!(error instanceof MelCloudTokenRejectedError)) {
        throw error;
      }
    }

    if (!this.credentials) {
      throw new MelCloudAuthenticationError(
        "MELCloud Home session recovery requires stored credentials.",
      );
    }

    this.log.info("MELCloud Home refresh token is no longer valid; signing in again.");
    await this.performLogin();
  }

  private async refreshAccessToken(): Promise<void> {
    const usedRefreshToken = this.refreshToken;
    if (!usedRefreshToken) {
      throw new MelCloudTokenRejectedError("No MELCloud Home refresh token is available.");
    }

    const response = await this.http.request({
      method: "POST",
      url: `${AUTH_BASE_URL}/connect/token`,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      body: formBody({
        grant_type: "refresh_token",
        refresh_token: usedRefreshToken,
        client_id: OAUTH_CLIENT_ID,
      }),
    });

    throwIfTransient(response);

    if (response.status === 400 || response.status === 401) {
      // Never undo tokens that a newer operation stored meanwhile.
      if (this.refreshToken === usedRefreshToken) {
        this.clearTokenState();
      }
      throw new MelCloudTokenRejectedError(`Refresh token rejected (HTTP ${response.status}).`);
    }

    if (!isSuccessStatus(response.status)) {
      throw new MelCloudApiError(`Token refresh failed (HTTP ${response.status}).`, response.status);
    }

    this.storeTokens(parseAuthJson(response, "Token refresh"), usedRefreshToken);
  }

  private async performLogin(): Promise<void> {
    this.http.clearCookies();

    const verifier = toBase64Url(randomBytes(32));
    const challenge = toBase64Url(createHash("sha256").update(verifier).digest());
    const state = toBase64Url(randomBytes(16));

    const credentials = this.credentials;
    if (!credentials) {
      throw new MelCloudAuthenticationError("MELCloud Home login requires credentials.");
    }

    const requestUri = await this.createParRequest(state, challenge);
    const loginPage = await this.fetchCognitoLoginPage(requestUri);
    const authCode = await this.submitCredentials(loginPage, credentials, state);
    await this.exchangeAuthorizationCode(authCode, verifier);
    this.http.clearCookies();

    this.log.info("MELCloud Home session validated successfully.");
  }

  private async createParRequest(state: string, codeChallenge: string): Promise<string> {
    const response = await this.http.request({
      method: "POST",
      url: `${AUTH_BASE_URL}/connect/par`,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      body: formBody({
        response_type: "code",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        client_id: OAUTH_CLIENT_ID,
        scope: OAUTH_SCOPES,
        redirect_uri: OAUTH_REDIRECT_URI,
      }),
      credentials: "include",
    });

    throwIfTransient(response);

    if (response.status !== 201) {
      throw new MelCloudAuthenticationError(`PAR request failed (HTTP ${response.status}).`);
    }

    const data = parseAuthJson(response, "PAR request");
    if (typeof data.request_uri !== "string" || data.request_uri.length === 0) {
      throw new MelCloudAuthenticationError("PAR request did not return a request_uri.");
    }

    return data.request_uri;
  }

  private async fetchCognitoLoginPage(requestUri: string): Promise<CognitoLoginPage> {
    const authorizeUrl = new URL(`${AUTH_BASE_URL}/connect/authorize`);
    authorizeUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
    authorizeUrl.searchParams.set("request_uri", requestUri);

    const response = await this.http.followRedirects({
      method: "GET",
      url: authorizeUrl.toString(),
      headers: {
        Accept: "text/html",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      credentials: "include",
    });

    throwIfTransient(response);

    const resolvedUrl = response.resolvedUrl ?? authorizeUrl.toString();
    const isLoginPage = isCognitoHost(resolvedUrl) && new URL(resolvedUrl).pathname.includes("/login");
    if (!isLoginPage || response.status !== 200) {
      throw new MelCloudAuthenticationError(
        `Expected the Cognito login page, got HTTP ${response.status} from ${redactUrl(resolvedUrl)}.`,
      );
    }

    return { url: resolvedUrl, html: response.text };
  }

  private async submitCredentials(
    loginPage: CognitoLoginPage,
    credentials: Credentials,
    state: string,
  ): Promise<string> {
    const csrfToken = extractCsrfToken(loginPage.html);
    if (!csrfToken) {
      throw new MelCloudAuthenticationError("Failed to extract the Cognito CSRF token.");
    }

    const response = await this.http.followRedirects({
      method: "POST",
      url: loginPage.url,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html",
        "User-Agent": COGNITO_LOGIN_USER_AGENT,
        Origin: new URL(loginPage.url).origin,
        Referer: loginPage.url,
      },
      body: formBody({
        _csrf: csrfToken,
        username: credentials.email,
        password: credentials.password,
        cognitoAsfData: "",
      }),
      credentials: "include",
    });

    throwIfTransient(response);

    const resolvedUrl = response.resolvedUrl ?? loginPage.url;
    const codeFromLocation = readAuthorizationCode(response.headers.location ?? "", resolvedUrl, state);
    if (codeFromLocation) {
      return codeFromLocation;
    }

    // Cognito answers rejected credentials by rendering its login page again.
    if (isCognitoHost(resolvedUrl)) {
      throw new MelCloudCredentialsError();
    }

    const codeFromUrl = readAuthorizationCode(resolvedUrl, resolvedUrl, state);
    if (codeFromUrl) {
      return codeFromUrl;
    }

    const callbackQuery = response.text.match(CALLBACK_PATH_REGEX)?.[1];
    if (callbackQuery) {
      return this.followAuthorizeCallback(decodeHtmlAmpersands(callbackQuery), state);
    }

    const appRedirect = response.text.match(APP_REDIRECT_REGEX)?.[0];
    const codeFromBody = appRedirect
      ? readAuthorizationCode(decodeHtmlAmpersands(appRedirect), resolvedUrl, state)
      : null;
    if (codeFromBody) {
      return codeFromBody;
    }

    throw new MelCloudAuthenticationError(
      "Failed to extract the MELCloud Home authorization callback URL.",
    );
  }

  private async followAuthorizeCallback(query: string, state: string): Promise<string> {
    const callbackUrl = `${AUTH_BASE_URL}/connect/authorize/callback?${query}`;
    const response = await this.http.followRedirects({
      method: "GET",
      url: callbackUrl,
      headers: {
        Accept: "text/html",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      credentials: "include",
    });

    throwIfTransient(response);

    const code = readAuthorizationCode(
      response.headers.location ?? "",
      response.resolvedUrl ?? callbackUrl,
      state,
    );
    if (!code) {
      throw new MelCloudAuthenticationError("Failed to extract the MELCloud Home authorization code.");
    }

    return code;
  }

  private async exchangeAuthorizationCode(authorizationCode: string, codeVerifier: string): Promise<void> {
    const response = await this.http.request({
      method: "POST",
      url: `${AUTH_BASE_URL}/connect/token`,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      body: formBody({
        grant_type: "authorization_code",
        code: authorizationCode,
        redirect_uri: OAUTH_REDIRECT_URI,
        code_verifier: codeVerifier,
        client_id: OAUTH_CLIENT_ID,
      }),
    });

    throwIfTransient(response);

    if (response.status !== 200) {
      throw new MelCloudAuthenticationError(`Token exchange failed (HTTP ${response.status}).`);
    }

    this.storeTokens(parseAuthJson(response, "Token exchange"), null);
  }

  private storeTokens(tokenData: Record<string, unknown>, previousRefreshToken: string | null): void {
    const { access_token: accessToken, refresh_token: refreshToken } = tokenData;
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      throw new MelCloudAuthenticationError(
        "MELCloud Home token response did not include an access token.",
      );
    }

    this.accessToken = accessToken;
    this.refreshToken =
      typeof refreshToken === "string" && refreshToken.length > 0 ? refreshToken : previousRefreshToken;
    this.tokenExpiry = Date.now() + parseExpiresIn(tokenData.expires_in) * 1000;
  }

  private clearTokenState(): void {
    this.accessToken = null;
    this.refreshToken = null;
    this.tokenExpiry = 0;
  }
}
