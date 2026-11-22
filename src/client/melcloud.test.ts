import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { COGNITO_LOGIN_USER_AGENT, MOBILE_APP_USER_AGENT, WS_HASH_URL } from "./constants";
import {
  MelCloudApiError,
  MelCloudAuthenticationError,
  MelCloudCredentialsError,
  MelCloudNetworkError,
  MelCloudRateLimitError,
  MelCloudServiceUnavailableError,
  MelCloudTimeoutError,
} from "./errors";
import { MelCloudClient } from "./melcloud";
import { jsonResponse, redirectResponse, textResponse } from "../testing/fake-fetch";
import {
  COGNITO_LOGIN_URL,
  createTestClient,
  FAKE_EMAIL,
  FAKE_PASSWORD,
  FakeMelCloud,
} from "../testing/fake-melcloud";
import { createTestLog } from "../testing/logging";
import { HttpClient, type FetchFunction } from "../utils/http";
import { RequestPacer } from "../utils/pacer";

const PAR = "POST auth.melcloudhome.com/connect/par";
const TOKEN = "POST auth.melcloudhome.com/connect/token";
const CONTEXT = "GET mobile.bff.melcloudhome.com/context";
const COGNITO_LOGIN = "fake-pool.auth.eu-west-1.amazoncognito.com/login";
const ATA_PUT = "PUT mobile.bff.melcloudhome.com/monitor/ataunit/unit-a";
const hashUrl = new URL(WS_HASH_URL);
const HASH = `GET ${hashUrl.host}${hashUrl.pathname}`;

const signedIn = async (server = new FakeMelCloud(), options = {}) => {
  const created = createTestClient(server, options);
  await created.client.login(FAKE_EMAIL, FAKE_PASSWORD);
  return { server, ...created };
};

const putBodies = (server: FakeMelCloud, routeKey = ATA_PUT): unknown[] =>
  server.requestsTo(routeKey).map((request) => JSON.parse(request.body) as unknown);

const networkFailure = (): Promise<Response> => Promise.reject(new TypeError("fetch failed"));
const timeoutFailure = (): Promise<Response> =>
  Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

describe("login", () => {
  test("signs in through PAR, Cognito, and the token endpoint, reusing the first login page", async () => {
    const { server } = await signedIn();

    assert.deepEqual(
      server.requests.map((request) => `${request.method} ${request.url.host}${request.url.pathname}`),
      [
        PAR,
        "GET auth.melcloudhome.com/connect/authorize",
        `GET ${COGNITO_LOGIN}`,
        `POST ${COGNITO_LOGIN}`,
        "GET auth.melcloudhome.com/connect/authorize/callback",
        TOKEN,
      ],
    );

    const [credentialPost] = server.requestsTo(`POST ${COGNITO_LOGIN}`);
    assert.equal(credentialPost?.headers.get("user-agent"), COGNITO_LOGIN_USER_AGENT);
    assert.equal(credentialPost?.headers.get("referer"), COGNITO_LOGIN_URL);
    assert.equal(credentialPost?.headers.get("cookie"), "XSRF-TOKEN=csrf-cookie");
    assert.equal(new URLSearchParams(server.tokenRequests("authorization_code")[0]?.body).get("code"), "auth-code");
  });

  test("the cookie jar is cleared after a successful token exchange", async () => {
    const server = new FakeMelCloud();
    const http = new HttpClient(new RequestPacer(0), MOBILE_APP_USER_AGENT, { fetch: server.fetch });
    const client = new MelCloudClient(createTestLog().log, http, { coalesceWindowMs: 0 });
    await client.login(FAKE_EMAIL, FAKE_PASSWORD);

    await http.request({ method: "GET", url: "https://auth.melcloudhome.com/probe", credentials: "include" });

    assert.equal(server.requestsTo("GET auth.melcloudhome.com/probe")[0]?.headers.get("cookie"), null);
  });

  test("rejected credentials fail with MelCloudCredentialsError", async () => {
    const { client } = createTestClient(new FakeMelCloud());

    await assert.rejects(client.login(FAKE_EMAIL, "wrong-password"), MelCloudCredentialsError);
  });

  test("a redirect that carries a different OAuth state is rejected", async () => {
    const server = new FakeMelCloud();
    server.returnedState = "forged-state";
    const { client } = createTestClient(server);

    await assert.rejects(client.login(FAKE_EMAIL, FAKE_PASSWORD), (error: unknown) => {
      assert.ok(error instanceof MelCloudAuthenticationError);
      assert.ok(!(error instanceof MelCloudCredentialsError));
      assert.match(error.message, /state/);
      return true;
    });
    assert.equal(server.tokenRequests("authorization_code").length, 0);
  });

  const transientCases = [
    {
      name: "429 with Retry-After seconds",
      route: PAR,
      respond: () => textResponse(429, "", { "Retry-After": "120" }),
      check: (error: unknown) => error instanceof MelCloudRateLimitError && error.retryAfterMs === 120_000,
    },
    {
      name: "429 on the credential form",
      route: `POST ${COGNITO_LOGIN}`,
      respond: () => textResponse(429, "<html>Too many requests</html>", { "Content-Type": "text/html" }),
      check: (error: unknown) => error instanceof MelCloudRateLimitError,
    },
    {
      name: "408 on the login page",
      route: "GET auth.melcloudhome.com/connect/authorize",
      respond: () => textResponse(408, ""),
      check: (error: unknown) => error instanceof MelCloudServiceUnavailableError && error.statusCode === 408,
    },
    {
      name: "503 from the token endpoint",
      route: TOKEN,
      respond: () => textResponse(503, ""),
      check: (error: unknown) => error instanceof MelCloudServiceUnavailableError,
    },
    {
      name: "a network failure",
      route: `POST ${COGNITO_LOGIN}`,
      respond: networkFailure,
      check: (error: unknown) => error instanceof MelCloudNetworkError,
    },
    {
      name: "a timeout",
      route: PAR,
      respond: timeoutFailure,
      check: (error: unknown) => error instanceof MelCloudTimeoutError,
    },
  ];

  for (const testCase of transientCases) {
    test(`${testCase.name} is transient, not bad credentials`, async () => {
      const server = new FakeMelCloud();
      server.override(testCase.route, testCase.respond);
      const { client } = createTestClient(server);

      await assert.rejects(client.login(FAKE_EMAIL, FAKE_PASSWORD), (error: unknown) => {
        assert.ok(testCase.check(error), `unexpected error: ${String(error)}`);
        assert.ok(!(error instanceof MelCloudAuthenticationError));
        return true;
      });
    });
  }

  test("concurrent logins run one sign-in flow", async () => {
    const server = new FakeMelCloud();
    const { client } = createTestClient(server);

    await Promise.all([client.login(FAKE_EMAIL, FAKE_PASSWORD), client.login(FAKE_EMAIL, FAKE_PASSWORD)]);

    assert.equal(server.requestsTo(PAR).length, 1);
    assert.equal(server.tokenRequests("authorization_code").length, 1);
  });
});

describe("token recovery", () => {
  test("concurrent requests that find the token expired share one refresh", async () => {
    const server = new FakeMelCloud();
    server.expiresIn = 30;
    const { client } = await signedIn(server);
    server.expiresIn = 3600;

    await Promise.all([client.fetchUnits(), client.fetchUnits(), client.fetchUnits()]);

    assert.equal(server.tokenRequests("refresh_token").length, 1);
    assert.equal(server.requestsTo(CONTEXT).length, 3);
  });

  test("concurrent 401 responses share one recovery and each request retries once", async () => {
    const { server, client } = await signedIn();
    server.revokeAccessTokens();

    await Promise.all([client.fetchUnits(), client.fetchUnits(), client.fetchUnits()]);

    assert.equal(server.tokenRequests("refresh_token").length, 1);
    assert.equal(server.requestsTo(CONTEXT).length, 6);
    assert.equal(server.requestsTo(PAR).length, 1);
  });

  const transientRefreshFailures = [
    { name: "503", respond: () => textResponse(503, ""), error: MelCloudServiceUnavailableError },
    { name: "429", respond: () => textResponse(429, ""), error: MelCloudRateLimitError },
    { name: "a network failure", respond: networkFailure, error: MelCloudNetworkError },
    { name: "a timeout", respond: timeoutFailure, error: MelCloudTimeoutError },
  ];

  for (const failure of transientRefreshFailures) {
    test(`a refresh that fails with ${failure.name} keeps the refresh token and does not sign in again`, async () => {
      const server = new FakeMelCloud();
      server.expiresIn = 30;
      const { client } = await signedIn(server);
      server.override(TOKEN, failure.respond, { once: true });

      await assert.rejects(client.fetchUnits(), failure.error);
      assert.equal(server.requestsTo(PAR).length, 1);

      await client.fetchUnits();
      const refreshes = server.tokenRequests("refresh_token");
      assert.equal(refreshes.length, 2);
      assert.equal(new URLSearchParams(refreshes[1]?.body).get("refresh_token"), "refresh-1");
      assert.equal(server.requestsTo(PAR).length, 1);
    });
  }

  test("a rejected refresh token leads to one full sign-in", async () => {
    const server = new FakeMelCloud();
    server.expiresIn = 30;
    const { client } = await signedIn(server);
    server.expiresIn = 3600;
    server.revokeRefreshTokens();

    await Promise.all([client.fetchUnits(), client.fetchUnits()]);

    assert.equal(server.tokenRequests("refresh_token").length, 1);
    assert.equal(server.requestsTo(PAR).length, 2);
  });

  test("a request before any login fails with MelCloudAuthenticationError", async () => {
    const { client } = createTestClient(new FakeMelCloud());

    await assert.rejects(client.fetchUnits(), MelCloudAuthenticationError);
  });
});

describe("API responses", () => {
  test("a redirect is an API error, not success, even with an HTML body", async () => {
    const { server, client } = await signedIn();
    server.override(CONTEXT, () =>
      textResponse(302, "<html>Object moved</html>", {
        Location: "https://melcloudhome.com/login",
        "Content-Type": "text/html",
      }),
    );

    await assert.rejects(client.fetchUnits(), (error: unknown) => {
      assert.ok(error instanceof MelCloudApiError);
      assert.equal(error.statusCode, 302);
      return true;
    });
  });

  test("an HTML page counts as an authentication failure after one recovery", async () => {
    const { server, client } = await signedIn();
    server.override(CONTEXT, () => textResponse(200, "<!DOCTYPE html><html></html>"));

    await assert.rejects(client.fetchUnits(), MelCloudAuthenticationError);
    assert.equal(server.requestsTo(CONTEXT).length, 2);
  });

  test("a 404 is an API error with the server message", async () => {
    const { server, client } = await signedIn();
    server.override(CONTEXT, () => jsonResponse(404, { message: "No such user" }));

    await assert.rejects(client.fetchUnits(), { name: "MelCloudApiError", message: "No such user" });
  });

  test("API requests never carry cookies", async () => {
    const { server, client } = await signedIn();

    await client.fetchUnits();
    await client.getWebSocketHash();

    assert.equal(server.requestsTo(CONTEXT)[0]?.headers.get("cookie"), null);
    assert.equal(server.requestsTo(HASH)[0]?.headers.get("cookie"), null);
  });

  test("fetchUnits maps units and logs skipped entries", async () => {
    const server = new FakeMelCloud();
    server.context = {
      buildings: [{ airToAirUnits: [{ id: "unit-a", givenDisplayName: "Living\nRoom" }, { id: "" }] }],
    };
    const { client, entries } = await signedIn(server);

    const units = await client.fetchUnits();

    assert.deepEqual(
      units.map((unit) => [unit.id, unit.name]),
      [["unit-a", "Living Room"]],
    );
    assert.equal(entries.filter((entry) => entry.level === "warn").length, 1);
  });

  test("a skipped entry that stays skipped is a warning once, then debug", async () => {
    const server = new FakeMelCloud();
    server.context = { buildings: [{ airToAirUnits: [{ id: "unit-a" }, { id: "" }] }] };
    const { client, entries } = await signedIn(server);
    const contextLines = (level: string) =>
      entries.filter((entry) => entry.level === level && entry.message.startsWith("MELCloud Home context"));

    await client.fetchUnits();
    await client.fetchUnits();
    assert.equal(contextLines("warn").length, 1);
    assert.equal(contextLines("debug").length, 1);

    server.context = { buildings: [{ airToAirUnits: [{ id: "unit-a" }] }] };
    await client.fetchUnits();
    server.context = { buildings: [{ airToAirUnits: [{ id: "unit-a" }, { id: "" }] }] };
    await client.fetchUnits();
    assert.equal(contextLines("warn").length, 2, "a problem that comes back is reported again");
  });
});

describe("control writes", () => {
  test("calls for one unit in the same turn become one PUT and all resolve", async () => {
    const { server, client } = await signedIn();

    await Promise.all([
      client.setAtaMode("unit-a", "Cool"),
      client.setAtaTemperature("unit-a", 22.5),
      client.setAtaFanSpeed("unit-a", "Three"),
      client.setAtaTemperature("unit-a", 23),
    ]);

    assert.deepEqual(putBodies(server), [
      {
        power: null,
        operationMode: "Cool",
        setFanSpeed: "Three",
        vaneHorizontalDirection: null,
        vaneVerticalDirection: null,
        setTemperature: 23,
        temperatureIncrementOverride: null,
        inStandbyMode: null,
      },
    ]);
  });

  test("calls for different units are never merged", async () => {
    const { server, client } = await signedIn();

    await Promise.all([client.setAtaMode("unit-a", "Heat"), client.setAtaMode("unit-b", "Heat")]);

    assert.equal(server.requestsTo(ATA_PUT).length, 1);
    assert.equal(server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/ataunit/unit-b").length, 1);
  });

  test("power-on carries the current mode; power-off sends power only", async () => {
    const { server, client } = await signedIn();

    await client.setAtaPower("unit-a", true, "Dry");
    await client.setAtaPower("unit-a", false, "Dry");

    assert.deepEqual(
      putBodies(server).map((body) => {
        const { power, operationMode } = body as { power: unknown; operationMode: unknown };
        return { power, operationMode };
      }),
      [
        { power: true, operationMode: "Dry" },
        { power: false, operationMode: null },
      ],
    );
  });

  test("ATW calls merge into one PUT with all twelve keys", async () => {
    const { server, client } = await signedIn();

    await Promise.all([client.setAtwPower("unit-w", true), client.setAtwTankTemperature("unit-w", 50)]);

    const bodies = putBodies(server, "PUT mobile.bff.melcloudhome.com/monitor/atwunit/unit-w");
    assert.equal(bodies.length, 1);
    const body = bodies[0] as Record<string, unknown>;
    assert.equal(Object.keys(body).length, 12);
    assert.equal(body.power, true);
    assert.equal(body.setTankWaterTemperature, 50);
  });

  test("every merged call rejects with the failure of the shared PUT", async () => {
    const { server, client } = await signedIn();
    server.override(ATA_PUT, () => textResponse(500, ""));

    const results = await Promise.allSettled([
      client.setAtaMode("unit-a", "Cool"),
      client.setAtaTemperature("unit-a", 21),
    ]);

    assert.equal(server.requestsTo(ATA_PUT).length, 1);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      assert.ok(result.reason instanceof MelCloudServiceUnavailableError);
    }
  });

  test("a write that is not dispatched before its deadline rejects and is never sent", async () => {
    const { server, client } = await signedIn(new FakeMelCloud(), { writeDeadlineMs: 0 });

    await assert.rejects(client.setAtaMode("unit-a", "Cool"), MelCloudTimeoutError);
    assert.equal(server.requestsTo(ATA_PUT).length, 0);
  });
});

describe("getWebSocketHash", () => {
  test("returns the hash and sends the bearer token", async () => {
    const { server, client } = await signedIn();

    assert.equal(await client.getWebSocketHash(), "ws-hash");
    assert.equal(server.requestsTo(HASH)[0]?.headers.get("authorization"), "Bearer access-1");
  });

  test("with an expired token it fails without refreshing, logging in, or calling the hash URL", async () => {
    const server = new FakeMelCloud();
    server.expiresIn = 30;
    const { client } = await signedIn(server);
    const requestsBefore = server.requests.length;

    await assert.rejects(client.getWebSocketHash(), MelCloudAuthenticationError);
    assert.equal(server.requests.length, requestsBefore, "no request at all");
  });

  test("after a poll renews the token, the hash request succeeds", async () => {
    const server = new FakeMelCloud();
    server.expiresIn = 30;
    const { client } = await signedIn(server);
    await assert.rejects(client.getWebSocketHash(), MelCloudAuthenticationError);

    server.expiresIn = 3600;
    await client.fetchUnits();

    assert.equal(await client.getWebSocketHash(), "ws-hash");
    assert.equal(server.requestsTo(HASH)[0]?.headers.get("authorization"), "Bearer access-2");
  });

  test("a stalled push credential request does not hold up control writes", { timeout: 2_000 }, async () => {
    const server = new FakeMelCloud();
    const hashHost = new URL(WS_HASH_URL).host;
    const fetch: FetchFunction = (input, init) =>
      new URL(input).host === hashHost ? new Promise<Response>(() => undefined) : server.fetch(input, init);
    const { log } = createTestLog();
    const http = new HttpClient(new RequestPacer(0), MOBILE_APP_USER_AGENT, { fetch });
    const pushHttp = new HttpClient(new RequestPacer(0), MOBILE_APP_USER_AGENT, { fetch });
    const client = new MelCloudClient(log, http, { coalesceWindowMs: 0, pushHttp });
    await client.login(FAKE_EMAIL, FAKE_PASSWORD);

    void client.getWebSocketHash().catch(() => undefined);
    await client.setAtaPower("unit-a", false);

    assert.equal(server.requestsTo("PUT mobile.bff.melcloudhome.com/monitor/ataunit/unit-a").length, 1);
  });

  const failures = [
    { name: "401", respond: () => textResponse(401, ""), error: MelCloudAuthenticationError },
    { name: "403", respond: () => textResponse(403, ""), error: MelCloudAuthenticationError },
    { name: "500", respond: () => textResponse(500, ""), error: MelCloudApiError },
    { name: "a 302", respond: () => redirectResponse("https://example.test/"), error: MelCloudApiError },
    { name: "a missing hash", respond: () => jsonResponse(200, { userId: "u" }), error: MelCloudApiError },
    { name: "an empty hash", respond: () => jsonResponse(200, { hash: "" }), error: MelCloudApiError },
    { name: "invalid JSON", respond: () => textResponse(200, "not json"), error: MelCloudApiError },
  ];

  for (const failure of failures) {
    test(`${failure.name} rejects with ${failure.error.name}`, async () => {
      const { server, client } = await signedIn();
      server.override(HASH, failure.respond);

      await assert.rejects(client.getWebSocketHash(), failure.error);
    });
  }
});
