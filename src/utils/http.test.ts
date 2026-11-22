import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CookieJar, DEFAULT_MAX_BODY_BYTES, DEFAULT_TIMEOUT_MS, HttpClient, type FetchFunction } from "./http";
import { RequestPacer } from "./pacer";
import { MelCloudApiError, MelCloudNetworkError, MelCloudTimeoutError } from "../client/errors";
import { createFakeFetch, redirectResponse, textResponse } from "../testing/fake-fetch";

const AUTH = "https://auth.melcloudhome.com/connect/par";
const NOW = Date.UTC(2026, 10, 22, 12, 0, 0);

const createClient = (fetch: FetchFunction, maxBodyBytes?: number): HttpClient =>
  new HttpClient(new RequestPacer(0), "test-agent", { fetch, maxBodyBytes });

describe("CookieJar", () => {
  const cases = [
    {
      name: "a host-only cookie goes back to the same host only",
      setCookie: ["a=1; Path=/"],
      from: "https://auth.melcloudhome.com/x",
      expected: {
        "https://auth.melcloudhome.com/y": "a=1",
        "https://mobile.bff.melcloudhome.com/": "",
        "https://sub.auth.melcloudhome.com/": "",
      },
    },
    {
      name: "a Domain cookie for a parent domain matches its subdomains",
      setCookie: ["b=2; Domain=.melcloudhome.com"],
      from: "https://auth.melcloudhome.com/",
      expected: {
        "https://auth.melcloudhome.com/": "b=2",
        "https://melcloudhome.com/": "b=2",
        "https://other.melcloudhome.com/": "b=2",
        "https://evilmelcloudhome.com/": "",
      },
    },
    {
      name: "a Domain cookie for an unrelated host is ignored",
      setCookie: ["c=3; Domain=example.com"],
      from: "https://auth.melcloudhome.com/",
      expected: { "https://example.com/": "", "https://auth.melcloudhome.com/": "" },
    },
    {
      name: "a Domain cookie for a bare top-level domain is ignored",
      setCookie: ["d=4; Domain=com"],
      from: "https://auth.melcloudhome.com/",
      expected: { "https://auth.melcloudhome.com/": "" },
    },
    {
      name: "Max-Age=0 deletes a stored cookie",
      setCookie: ["e=5", "e=; Max-Age=0"],
      from: "https://auth.melcloudhome.com/",
      expected: { "https://auth.melcloudhome.com/": "" },
    },
    {
      name: "an Expires date in the past deletes a stored cookie",
      setCookie: ["f=6", "f=; Expires=Thu, 01 Jan 1970 00:00:00 GMT"],
      from: "https://auth.melcloudhome.com/",
      expected: { "https://auth.melcloudhome.com/": "" },
    },
    {
      name: "Max-Age wins over Expires",
      setCookie: ["g=7; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT"],
      from: "https://auth.melcloudhome.com/",
      expected: { "https://auth.melcloudhome.com/": "g=7" },
    },
    {
      name: "a later cookie with the same name replaces the earlier one",
      setCookie: ["h=old", "h=new", "i=other"],
      from: "https://auth.melcloudhome.com/",
      expected: { "https://auth.melcloudhome.com/": "h=new; i=other" },
    },
  ];

  for (const testCase of cases) {
    test(testCase.name, () => {
      const jar = new CookieJar();
      jar.store(testCase.setCookie, testCase.from, NOW);

      for (const [url, header] of Object.entries(testCase.expected)) {
        assert.equal(jar.headerFor(url, NOW), header, url);
      }
    });
  }

  test("a cookie is not sent after its Max-Age has passed", () => {
    const jar = new CookieJar();
    jar.store(["a=1; Max-Age=10"], AUTH, NOW);

    assert.equal(jar.headerFor(AUTH, NOW + 9_999), "a=1");
    assert.equal(jar.headerFor(AUTH, NOW + 10_000), "");
  });
});

describe("HttpClient", () => {
  test("credentials: include stores and sends cookies; the default omits them", async () => {
    const fake = createFakeFetch(() =>
      textResponse(200, "", { "Set-Cookie": "session=abc; Domain=melcloudhome.com" }),
    );
    const client = createClient(fake.fetch);

    await client.request({ method: "GET", url: AUTH, credentials: "include" });
    await client.request({ method: "GET", url: AUTH, credentials: "include" });
    await client.request({ method: "GET", url: "https://mobile.bff.melcloudhome.com/context" });
    client.clearCookies();
    await client.request({ method: "GET", url: AUTH, credentials: "include" });

    assert.deepEqual(
      fake.requests.map((request) => request.headers.get("cookie")),
      [null, "session=abc", null, null],
    );
  });

  test("cookies from a response sent without credentials are not stored", async () => {
    const fake = createFakeFetch(() => textResponse(200, "", { "Set-Cookie": "leak=1" }));
    const client = createClient(fake.fetch);

    await client.request({ method: "GET", url: AUTH });
    await client.request({ method: "GET", url: AUTH, credentials: "include" });

    assert.equal(fake.requests[1]?.headers.get("cookie"), null);
  });

  test("every request carries a 15 s timeout signal and does not follow redirects itself", async () => {
    let init: RequestInit | undefined;
    const client = createClient((_input, requestInit) => {
      init = requestInit;
      return Promise.resolve(textResponse(200, "ok"));
    });

    const response = await client.request({ method: "GET", url: AUTH });

    assert.equal(response.text, "ok");
    assert.equal(DEFAULT_TIMEOUT_MS, 15_000);
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(init?.redirect, "manual");
  });

  test("a timeout surfaces as MelCloudTimeoutError", async () => {
    const client = createClient(() =>
      Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    );

    await assert.rejects(client.request({ method: "GET", url: AUTH }), MelCloudTimeoutError);
  });

  test("a transport failure surfaces as MelCloudNetworkError", async () => {
    const client = createClient(() => Promise.reject(new TypeError("fetch failed")));

    await assert.rejects(client.request({ method: "GET", url: AUTH }), MelCloudNetworkError);
  });

  test("a body larger than the cap fails while streaming and is never returned truncated", async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 10) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = createClient(() => Promise.resolve(new Response(stream)), 4096);

    await assert.rejects(client.request({ method: "GET", url: AUTH }), MelCloudApiError);
    assert.ok(pulled <= 6, `read ${pulled} chunks`);
    assert.equal(cancelled, true);
    assert.equal(DEFAULT_MAX_BODY_BYTES, 2 * 1024 * 1024);
  });

  test("a declared Content-Length over the cap fails before reading", async () => {
    const client = createClient(
      () => Promise.resolve(textResponse(200, "x".repeat(10), { "Content-Length": "10" })),
      9,
    );

    await assert.rejects(client.request({ method: "GET", url: AUTH }), MelCloudApiError);
  });

  test("a body exactly at the cap is returned in full", async () => {
    const client = createClient(() => Promise.resolve(textResponse(200, "x".repeat(16))), 16);

    assert.equal((await client.request({ method: "GET", url: AUTH })).text, "x".repeat(16));
  });

  test("followRedirects follows http(s) redirects as GET and stops at an app redirect", async () => {
    const fake = createFakeFetch((request) =>
      request.url.pathname === "/start"
        ? redirectResponse("/next")
        : redirectResponse("melcloudhome://?code=c&state=s"),
    );
    const client = createClient(fake.fetch);

    const response = await client.followRedirects({
      method: "POST",
      url: "https://auth.melcloudhome.com/start",
      body: "x=1",
    });

    assert.deepEqual(
      fake.requests.map((request) => `${request.method} ${request.url.pathname} ${request.body}`),
      ["POST /start x=1", "GET /next "],
    );
    assert.equal(response.headers.location, "melcloudhome://?code=c&state=s");
    assert.equal(response.resolvedUrl, "https://auth.melcloudhome.com/next");
  });
});
