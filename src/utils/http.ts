import {
  MelCloudApiError,
  MelCloudError,
  MelCloudNetworkError,
  MelCloudTimeoutError,
} from "../client/errors";
import type { RequestPacer } from "./pacer";

type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export type FetchFunction = (input: string, init: RequestInit) => Promise<Response>;

export type RequestOptions = {
  method: HttpMethod;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** "include" sends and stores cookies for the request host. Defaults to "omit". */
  credentials?: "include" | "omit";
  /** Epoch ms. A request still queued at this time rejects with MelCloudTimeoutError and is not sent. */
  deadline?: number;
};

export type HttpResponse = {
  status: number;
  headers: Record<string, string>;
  text: string;
  resolvedUrl?: string;
};

export type HttpClientOptions = {
  fetch?: FetchFunction;
  timeoutMs?: number;
  maxBodyBytes?: number;
};

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

type StoredCookie = {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  expiresAt?: number;
};

const domainMatches = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

/** A minimal RFC 6265 cookie store: host-only and Domain cookies, Max-Age and Expires. Paths are ignored. */
export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  clear(): void {
    this.cookies.clear();
  }

  store(setCookieHeaders: readonly string[], responseUrl: string, now = Date.now()): void {
    const host = new URL(responseUrl).hostname.toLowerCase();
    for (const header of setCookieHeaders) {
      this.storeOne(header, host, now);
    }
  }

  headerFor(requestUrl: string, now = Date.now()): string {
    const host = new URL(requestUrl).hostname.toLowerCase();
    const pairs: string[] = [];
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) {
        this.cookies.delete(key);
        continue;
      }

      const matches = cookie.hostOnly ? host === cookie.domain : domainMatches(host, cookie.domain);
      if (matches) {
        pairs.push(`${cookie.name}=${cookie.value}`);
      }
    }

    return pairs.join("; ");
  }

  private storeOne(header: string, host: string, now: number): void {
    const [nameValue = "", ...attributes] = header.split(";");
    const equalsIndex = nameValue.indexOf("=");
    if (equalsIndex <= 0) {
      return;
    }

    const name = nameValue.slice(0, equalsIndex).trim();
    const value = nameValue.slice(equalsIndex + 1).trim();
    let domain = host;
    let hostOnly = true;
    let maxAgeSeconds: number | undefined;
    let expires: number | undefined;

    for (const attribute of attributes) {
      const separator = attribute.indexOf("=");
      const key = (separator === -1 ? attribute : attribute.slice(0, separator)).trim().toLowerCase();
      const attributeValue = separator === -1 ? "" : attribute.slice(separator + 1).trim();

      if (key === "domain" && attributeValue !== "") {
        const requested = attributeValue.replace(/^\./, "").toLowerCase();
        // Reject cookies for unrelated hosts and bare top-level domains.
        if (!requested.includes(".") || !domainMatches(host, requested)) {
          return;
        }
        domain = requested;
        hostOnly = false;
      } else if (key === "max-age" && /^-?\d+$/.test(attributeValue)) {
        maxAgeSeconds = Number(attributeValue);
      } else if (key === "expires") {
        const parsed = Date.parse(attributeValue);
        if (Number.isFinite(parsed)) {
          expires = parsed;
        }
      }
    }

    // Max-Age wins over Expires (RFC 6265 section 5.3).
    const expiresAt = maxAgeSeconds !== undefined ? now + maxAgeSeconds * 1000 : expires;
    const key = `${hostOnly ? "host" : "domain"}|${domain}|${name}`;
    if (expiresAt !== undefined && expiresAt <= now) {
      this.cookies.delete(key);
      return;
    }

    this.cookies.set(key, { name, value, domain, hostOnly, expiresAt });
  }
}

const isTimeout = (error: unknown): boolean =>
  error instanceof Error && error.name === "TimeoutError";

const transportError = (error: unknown, url: string): Error => {
  if (error instanceof MelCloudError) {
    return error;
  }

  const host = new URL(url).host;
  if (isTimeout(error)) {
    return new MelCloudTimeoutError(`MELCloud Home request to ${host} timed out.`, { cause: error });
  }

  return new MelCloudNetworkError(`MELCloud Home request to ${host} failed.`, { cause: error });
};

const bodyTooLarge = (maxBytes: number): MelCloudApiError =>
  new MelCloudApiError(`MELCloud Home response exceeded ${maxBytes} bytes.`);

// Read the body chunk by chunk so an oversized response fails before it is buffered in full.
const readBodyText = async (response: Response, maxBytes: number): Promise<string> => {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw bodyTooLarge(maxBytes);
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) {
      break;
    }

    const value: unknown = result.value;
    if (!(value instanceof Uint8Array)) {
      throw new MelCloudNetworkError("MELCloud Home response body is not a byte stream.");
    }

    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw bodyTooLarge(maxBytes);
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks, total).toString("utf8");
};

export class HttpClient {
  private readonly pacer: RequestPacer;
  private readonly userAgent: string;
  private readonly fetch: FetchFunction;
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly cookieJar = new CookieJar();

  constructor(pacer: RequestPacer, userAgent: string, options: HttpClientOptions = {}) {
    this.pacer = pacer;
    this.userAgent = userAgent;
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  }

  clearCookies(): void {
    this.cookieJar.clear();
  }

  request(options: RequestOptions): Promise<HttpResponse> {
    return this.pacer.run(() => this.send(options), { deadline: options.deadline });
  }

  async followRedirects(options: RequestOptions, maxRedirects = 10): Promise<HttpResponse> {
    let currentUrl = options.url;
    let currentMethod = options.method;

    for (let i = 0; i < maxRedirects; i++) {
      const response = await this.request({
        ...options,
        method: currentMethod,
        url: currentUrl,
        body: currentMethod === "GET" ? undefined : options.body,
      });

      if (response.status >= 300 && response.status < 400 && response.headers.location) {
        const nextUrl = new URL(response.headers.location, currentUrl);
        if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
          response.resolvedUrl = currentUrl;
          return response;
        }

        currentUrl = nextUrl.toString();
        currentMethod = "GET";
        continue;
      }

      response.resolvedUrl = currentUrl;
      return response;
    }

    throw new MelCloudApiError(`Too many redirects (max ${maxRedirects}).`);
  }

  private async send(options: RequestOptions): Promise<HttpResponse> {
    const includeCookies = options.credentials === "include";
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      ...options.headers,
    };

    if (includeCookies) {
      const cookieHeader = this.cookieJar.headerFor(options.url);
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }
    }

    try {
      const response = await this.fetch(options.url, {
        method: options.method,
        headers,
        body: options.body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (includeCookies) {
        this.cookieJar.store(response.headers.getSetCookie(), options.url);
      }

      const text = await readBodyText(response, this.maxBodyBytes);
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });

      return { status: response.status, headers: responseHeaders, text };
    } catch (error) {
      throw transportError(error, options.url);
    }
  }
}
