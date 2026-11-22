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
  MelCloudAuthenticationError,
  MelCloudRateLimitError,
  MelCloudServiceUnavailableError,
} from "./errors";
import type { HttpClient } from "../utils/http";

const CSRF_REGEXES = [
  /<input[^>]+name="_csrf"[^>]+value="([^"]+)"/i,
  /<input[^>]+value="([^"]+)"[^>]+name="_csrf"/i,
  /name="_csrf"\s+value="([^"]+)"/i,
];

const CALLBACK_PATH_REGEX = /\/connect\/authorize\/callback\?([^"' ]+)/i;
const AUTH_CODE_REGEX = /[?&]code=([^&"' ]+)/i;

type TokenState = {
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiry: number;
};

type PkcePair = {
  verifier: string;
  challenge: string;
};

type LoginTokenResponse = {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
};

const toBase64Url = (value: Buffer): string =>
  value
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

const buildUrlEncodedBody = (values: Record<string, string>): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    params.set(key, value);
  }
  return params.toString();
};

const parseJsonBody = <T>(text: string, context: string): T => {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new MelCloudAuthenticationError(
      `${context} returned invalid JSON: ${String(error)}`,
    );
  }
};

// Extract the Cognito CSRF token needed for credential form submission.
const extractCsrfToken = (html: string): string | null => {
  for (const pattern of CSRF_REGEXES) {
    const match = html.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
};

// Build an RFC 7636 PKCE verifier/challenge pair for OAuth login.
const generatePkcePair = (): PkcePair => {
  const verifier = toBase64Url(randomBytes(32));
  const challenge = toBase64Url(
    createHash("sha256").update(verifier).digest(),
  );

  return { verifier, challenge };
};

// Extract the auth code from a URL-like string or callback HTML body.
const extractAuthCode = (value: string): string | null => {
  const match = value.match(AUTH_CODE_REGEX);
  return match?.[1] ?? null;
};

// Parse a numeric token expiry with a safe default when the API omits it.
const parseExpiresIn = (value: unknown): number => {
  const expiresIn = Number(value);
  return Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
};

export class MelCloudAuth {
  private readonly log: Logging;
  private readonly http: HttpClient;

  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private tokenExpiry = 0;

  constructor(log: Logging, http: HttpClient) {
    this.log = log;
    this.http = http;
  }

  get isAuthenticated(): boolean {
    return this.accessToken !== null && !this.isTokenExpired();
  }

  get authorizationHeader(): string {
    if (!this.accessToken) {
      throw new MelCloudAuthenticationError(
        "No MELCloud Home access token is available.",
      );
    }

    return `Bearer ${this.accessToken}`;
  }

  async login(email: string, password: string): Promise<void> {
    this.clearTokenState();
    this.http.clearCookies();

    const { verifier, challenge } = generatePkcePair();
    const state = toBase64Url(randomBytes(16));
    const requestUri = await this.createParRequest(state, challenge);
    const cognitoLoginUrl = await this.fetchCognitoLoginPage(requestUri);
    const authCode = await this.submitCredentials(cognitoLoginUrl, email, password);
    await this.exchangeAuthorizationCode(authCode, verifier);

    this.log.info("MELCloud Home session validated successfully.");
  }

  async refreshAccessToken(): Promise<void> {
    if (!this.refreshToken) {
      throw new MelCloudAuthenticationError(
        "No MELCloud Home refresh token is available.",
      );
    }

    const response = await this.http.request({
      method: "POST",
      url: `${AUTH_BASE_URL}/connect/token`,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      body: buildUrlEncodedBody({
        grant_type: "refresh_token",
        refresh_token: this.refreshToken,
        client_id: OAUTH_CLIENT_ID,
      }),
    });

    if (response.status >= 500) {
      throw new MelCloudServiceUnavailableError(response.status);
    }

    if (response.status === 429) {
      throw new MelCloudRateLimitError();
    }

    if (response.status !== 200) {
      this.clearTokenState();
      throw new MelCloudAuthenticationError(
        `Refresh token rejected (HTTP ${response.status}).`,
      );
    }

    const tokenData = parseJsonBody<LoginTokenResponse>(
      response.text,
      "Token refresh",
    );
    this.storeTokens(tokenData, { preserveExistingRefreshToken: true });
  }

  isTokenExpired(bufferSeconds = 60): boolean {
    if (!this.accessToken) {
      return true;
    }

    return Date.now() >= this.tokenExpiry - bufferSeconds * 1000;
  }

  getTokenState(): TokenState {
    return {
      accessToken: this.accessToken,
      refreshToken: this.refreshToken,
      tokenExpiry: this.tokenExpiry,
    };
  }

  restoreTokenState(tokenState: TokenState): void {
    this.accessToken = tokenState.accessToken;
    this.refreshToken = tokenState.refreshToken;
    this.tokenExpiry = tokenState.tokenExpiry;
  }

  clearTokenState(): void {
    this.accessToken = null;
    this.refreshToken = null;
    this.tokenExpiry = 0;
  }

  private async createParRequest(
    state: string,
    codeChallenge: string,
  ): Promise<string> {
    const response = await this.http.request({
      method: "POST",
      url: `${AUTH_BASE_URL}/connect/par`,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      body: buildUrlEncodedBody({
        response_type: "code",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        client_id: OAUTH_CLIENT_ID,
        scope: OAUTH_SCOPES,
        redirect_uri: OAUTH_REDIRECT_URI,
      }),
    });

    if (response.status >= 500) {
      throw new MelCloudServiceUnavailableError(response.status);
    }

    if (response.status !== 201) {
      throw new MelCloudAuthenticationError(
        `PAR request failed (HTTP ${response.status}).`,
      );
    }

    const data = parseJsonBody<{ request_uri?: unknown }>(
      response.text,
      "PAR request",
    );
    if (typeof data.request_uri !== "string" || data.request_uri.length === 0) {
      throw new MelCloudAuthenticationError(
        "PAR request did not return a request_uri.",
      );
    }

    return data.request_uri;
  }

  private async fetchCognitoLoginPage(requestUri: string): Promise<string> {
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
    });

    if (response.status >= 500) {
      throw new MelCloudServiceUnavailableError(response.status);
    }

    const resolvedUrl = response.resolvedUrl ?? authorizeUrl.toString();
    const parsedUrl = new URL(resolvedUrl);
    const isCognitoLoginPage =
      parsedUrl.hostname.endsWith(COGNITO_DOMAIN_SUFFIX) &&
      parsedUrl.pathname.includes("/login");

    if (!isCognitoLoginPage || response.status !== 200) {
      throw new MelCloudAuthenticationError(
        `Expected Cognito login page, got ${resolvedUrl}.`,
      );
    }

    return resolvedUrl;
  }

  private async submitCredentials(
    loginPageUrl: string,
    email: string,
    password: string,
  ): Promise<string> {
    const loginPageResponse = await this.http.request({
      method: "GET",
      url: loginPageUrl,
      headers: {
        Accept: "text/html",
        "User-Agent": COGNITO_LOGIN_USER_AGENT,
      },
    });

    if (loginPageResponse.status >= 500) {
      throw new MelCloudServiceUnavailableError(loginPageResponse.status);
    }

    if (loginPageResponse.status !== 200) {
      throw new MelCloudAuthenticationError(
        `Login page request failed (HTTP ${loginPageResponse.status}).`,
      );
    }

    const csrfToken = extractCsrfToken(loginPageResponse.text);
    if (!csrfToken) {
      this.log.warn(
        "Unable to extract MELCloud Home Cognito CSRF token. Page snippet: %s",
        loginPageResponse.text.slice(0, 500),
      );
      throw new MelCloudAuthenticationError(
        "Failed to extract Cognito CSRF token.",
      );
    }

    const submitResponse = await this.http.followRedirects({
      method: "POST",
      url: loginPageUrl,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html",
        "User-Agent": COGNITO_LOGIN_USER_AGENT,
        Origin: new URL(loginPageUrl).origin,
        Referer: loginPageUrl,
      },
      body: buildUrlEncodedBody({
        _csrf: csrfToken,
        username: email,
        password,
        cognitoAsfData: "",
      }),
    });

    if (submitResponse.status >= 500) {
      throw new MelCloudServiceUnavailableError(submitResponse.status);
    }

    const resolvedUrl = submitResponse.resolvedUrl ?? loginPageUrl;
    const redirectLocation = submitResponse.headers.location ?? "";

    const authCodeFromLocation = extractAuthCode(redirectLocation);
    if (authCodeFromLocation) {
      return authCodeFromLocation;
    }

    if (new URL(resolvedUrl).hostname.endsWith(COGNITO_DOMAIN_SUFFIX)) {
      throw new MelCloudAuthenticationError(
        "Authentication failed: invalid MELCloud Home credentials.",
      );
    }

    const authCodeFromUrl = extractAuthCode(resolvedUrl);
    if (authCodeFromUrl) {
      return authCodeFromUrl;
    }

    const callbackMatch = submitResponse.text.match(CALLBACK_PATH_REGEX);
    if (!callbackMatch?.[1]) {
      const authCodeFromBody = extractAuthCode(submitResponse.text);
      if (authCodeFromBody) {
        return authCodeFromBody;
      }

      throw new MelCloudAuthenticationError(
        "Failed to extract the MELCloud Home authorization callback URL.",
      );
    }

    const callbackUrl = `${AUTH_BASE_URL}/connect/authorize/callback?${callbackMatch[1].replace(/&amp;/g, "&")}`;
    const callbackResponse = await this.http.request({
      method: "GET",
      url: callbackUrl,
      headers: {
        Accept: "text/html",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
    });

    if (callbackResponse.status >= 500) {
      throw new MelCloudServiceUnavailableError(callbackResponse.status);
    }

    const location = callbackResponse.headers.location ?? "";
    const authCode = extractAuthCode(location);
    if (authCode) {
      return authCode;
    }

    const redirectUrl =
      location.startsWith("http://") || location.startsWith("https://")
        ? location
        : location.startsWith("/")
          ? `${AUTH_BASE_URL}${location}`
          : null;

    if (redirectUrl) {
      const redirectResponse = await this.http.request({
        method: "GET",
        url: redirectUrl,
        headers: {
          Accept: "text/html",
          "User-Agent": MOBILE_APP_USER_AGENT,
        },
      });
      const redirectedAuthCode = extractAuthCode(
        redirectResponse.headers.location ?? "",
      );
      if (redirectedAuthCode) {
        return redirectedAuthCode;
      }
    }

    throw new MelCloudAuthenticationError(
      "Failed to extract MELCloud Home authorization code.",
    );
  }

  private async exchangeAuthorizationCode(
    authorizationCode: string,
    codeVerifier: string,
  ): Promise<void> {
    const response = await this.http.request({
      method: "POST",
      url: `${AUTH_BASE_URL}/connect/token`,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": MOBILE_APP_USER_AGENT,
      },
      body: buildUrlEncodedBody({
        grant_type: "authorization_code",
        code: authorizationCode,
        redirect_uri: OAUTH_REDIRECT_URI,
        code_verifier: codeVerifier,
        client_id: OAUTH_CLIENT_ID,
      }),
    });

    if (response.status >= 500) {
      throw new MelCloudServiceUnavailableError(response.status);
    }

    if (response.status !== 200) {
      throw new MelCloudAuthenticationError(
        `Token exchange failed (HTTP ${response.status}).`,
      );
    }

    const tokenData = parseJsonBody<LoginTokenResponse>(
      response.text,
      "Token exchange",
    );
    this.storeTokens(tokenData, { preserveExistingRefreshToken: false });
  }

  private storeTokens(
    tokenData: LoginTokenResponse,
    options: { preserveExistingRefreshToken: boolean },
  ): void {
    if (typeof tokenData.access_token !== "string" || tokenData.access_token.length === 0) {
      throw new MelCloudAuthenticationError(
        "MELCloud Home token response did not include an access token.",
      );
    }

    const nextRefreshToken =
      typeof tokenData.refresh_token === "string" && tokenData.refresh_token.length > 0
        ? tokenData.refresh_token
        : options.preserveExistingRefreshToken
          ? this.refreshToken
          : null;

    this.accessToken = tokenData.access_token;
    this.refreshToken = nextRefreshToken;
    this.tokenExpiry = Date.now() + parseExpiresIn(tokenData.expires_in) * 1000;
  }
}
