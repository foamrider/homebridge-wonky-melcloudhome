import { createFakeFetch, jsonResponse, redirectResponse, textResponse, type RecordedRequest } from "./fake-fetch";
import { MOBILE_APP_USER_AGENT, WS_HASH_URL } from "../client/constants";
import { MelCloudClient, type MelCloudClientOptions } from "../client/melcloud";
import { createTestLog, type LogEntry } from "./logging";
import { HttpClient, type FetchFunction } from "../utils/http";
import { RequestPacer } from "../utils/pacer";

export const FAKE_EMAIL = "user@example.test";
export const FAKE_PASSWORD = "correct-password";
export const COGNITO_LOGIN_URL = "https://fake-pool.auth.eu-west-1.amazoncognito.com/login?client_id=fake";

type Override = (request: RecordedRequest) => Response | Promise<Response> | undefined;

const route = (request: RecordedRequest): string =>
  `${request.method} ${request.url.host}${request.url.pathname}`;

/**
 * An in-memory MELCloud Home: IdentityServer + Cognito login, single-use rotating refresh tokens,
 * the mobile BFF, and the WebSocket hash endpoint. Tests change behavior with `override`.
 */
export class FakeMelCloud {
  readonly fetch: FetchFunction;
  readonly requests: RecordedRequest[];

  /** Seconds; at or below 60 the client treats every new token as already expired. */
  expiresIn = 3600;
  context: unknown = { buildings: [], guestBuildings: [] };
  /** Replaces the state the login redirect carries back; undefined echoes the client's state. */
  returnedState: string | undefined;

  private readonly validAccessTokens = new Set<string>();
  private readonly validRefreshTokens = new Set<string>();
  private readonly overrides: Array<{ route: string; handler: Override; once: boolean }> = [];
  private counter = 0;
  private parState = "";

  constructor() {
    const fake = createFakeFetch((request) => this.handle(request));
    this.fetch = fake.fetch;
    this.requests = fake.requests;
  }

  /** Answers `route` ("METHOD host/path") with `handler`; a handler returning undefined falls through. */
  override(routeKey: string, handler: Override, options: { once?: boolean } = {}): void {
    this.overrides.push({ route: routeKey, handler, once: options.once ?? false });
  }

  requestsTo(routeKey: string): RecordedRequest[] {
    return this.requests.filter((request) => route(request) === routeKey);
  }

  tokenRequests(grantType: string): RecordedRequest[] {
    return this.requestsTo("POST auth.melcloudhome.com/connect/token").filter(
      (request) => new URLSearchParams(request.body).get("grant_type") === grantType,
    );
  }

  revokeAccessTokens(): void {
    this.validAccessTokens.clear();
  }

  revokeRefreshTokens(): void {
    this.validRefreshTokens.clear();
  }

  private async handle(request: RecordedRequest): Promise<Response> {
    const key = route(request);
    for (const [index, entry] of this.overrides.entries()) {
      if (entry.route !== key) {
        continue;
      }

      const response = entry.handler(request);
      if (response) {
        if (entry.once) {
          this.overrides.splice(index, 1);
        }
        return await response;
      }
    }

    return this.defaultResponse(key, request);
  }

  private defaultResponse(key: string, request: RecordedRequest): Response {
    const hashUrl = new URL(WS_HASH_URL);
    switch (key) {
      case "POST auth.melcloudhome.com/connect/par":
        this.parState = new URLSearchParams(request.body).get("state") ?? "";
        return jsonResponse(201, { request_uri: "urn:fake:request" });
      case "GET auth.melcloudhome.com/connect/authorize":
        return redirectResponse(COGNITO_LOGIN_URL, { "Set-Cookie": "idsrv=session; Path=/; HttpOnly" });
      case "GET fake-pool.auth.eu-west-1.amazoncognito.com/login":
        return textResponse(
          200,
          '<html><form><input type="hidden" name="_csrf" value="csrf-token"></form></html>',
          { "Content-Type": "text/html", "Set-Cookie": "XSRF-TOKEN=csrf-cookie; Path=/; Secure" },
        );
      case "POST fake-pool.auth.eu-west-1.amazoncognito.com/login":
        return this.submitCredentials(request);
      case "GET auth.melcloudhome.com/connect/authorize/callback": {
        const state = this.returnedState ?? this.parState;
        return redirectResponse(`melcloudhome://?code=auth-code&state=${encodeURIComponent(state)}`);
      }
      case "POST auth.melcloudhome.com/connect/token":
        return this.token(request);
      case "GET mobile.bff.melcloudhome.com/context":
        return this.authorized(request) ?? jsonResponse(200, this.context);
      case `GET ${hashUrl.host}${hashUrl.pathname}`:
        return this.authorized(request) ?? jsonResponse(200, { hash: "ws-hash", userId: "user-1" });
      default:
        if (request.method === "PUT" && request.url.host === "mobile.bff.melcloudhome.com") {
          return this.authorized(request) ?? textResponse(200, "");
        }
        return textResponse(404, "not found");
    }
  }

  private submitCredentials(request: RecordedRequest): Response {
    const form = new URLSearchParams(request.body);
    if (form.get("_csrf") !== "csrf-token" || form.get("password") !== FAKE_PASSWORD) {
      return textResponse(200, "<html>Incorrect username or password.</html>", {
        "Content-Type": "text/html",
      });
    }

    return redirectResponse(
      "https://auth.melcloudhome.com/connect/authorize/callback?client_id=homemobile",
    );
  }

  private token(request: RecordedRequest): Response {
    const form = new URLSearchParams(request.body);
    if (form.get("grant_type") === "authorization_code") {
      return form.get("code") === "auth-code"
        ? this.issueTokens()
        : jsonResponse(400, { error: "invalid_grant" });
    }

    const refreshToken = form.get("refresh_token") ?? "";
    if (!this.validRefreshTokens.delete(refreshToken)) {
      return jsonResponse(400, { error: "invalid_grant" });
    }

    return this.issueTokens();
  }

  private issueTokens(): Response {
    this.counter += 1;
    const accessToken = `access-${this.counter}`;
    const refreshToken = `refresh-${this.counter}`;
    this.validAccessTokens.add(accessToken);
    this.validRefreshTokens.add(refreshToken);
    return jsonResponse(200, {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: this.expiresIn,
    });
  }

  private authorized(request: RecordedRequest): Response | undefined {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    return this.validAccessTokens.has(token) ? undefined : textResponse(401, "");
  }
}

/** A client wired to `server` with no request spacing and a zero-length merge window. */
export const createTestClient = (
  server: FakeMelCloud,
  options: MelCloudClientOptions = {},
): { client: MelCloudClient; entries: LogEntry[] } => {
  const { log, entries } = createTestLog();
  const http = new HttpClient(new RequestPacer(0), MOBILE_APP_USER_AGENT, { fetch: server.fetch });
  return { client: new MelCloudClient(log, http, { coalesceWindowMs: 0, ...options }), entries };
};
