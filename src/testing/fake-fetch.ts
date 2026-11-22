import type { FetchFunction } from "../utils/http";

export type RecordedRequest = {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  signal: AbortSignal | null;
};

export type FakeHandler = (request: RecordedRequest) => Response | Promise<Response>;

export type FakeFetch = {
  fetch: FetchFunction;
  requests: RecordedRequest[];
};

/** A fetch replacement that records every request and answers through `handler`. Never touches the network. */
export const createFakeFetch = (handler: FakeHandler): FakeFetch => {
  const requests: RecordedRequest[] = [];
  const fetch: FetchFunction = async (input, init) => {
    const request: RecordedRequest = {
      method: init.method ?? "GET",
      url: new URL(input),
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : "",
      signal: init.signal ?? null,
    };
    requests.push(request);
    return handler(request);
  };

  return { fetch, requests };
};

export const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...headers },
  });

export const textResponse = (status: number, text: string, headers: Record<string, string> = {}): Response =>
  new Response(text, { status, headers });

export const redirectResponse = (location: string, headers: Record<string, string> = {}): Response =>
  new Response(null, { status: 302, headers: { Location: location, ...headers } });

/** A promise with its resolve function, for holding a fake response until a test releases it. */
export const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};
