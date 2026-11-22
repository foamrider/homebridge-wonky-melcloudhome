import {
  MelCloudRateLimitError,
  MelCloudServiceUnavailableError,
  type MelCloudApiError,
} from "./errors";
import type { HttpResponse } from "../utils/http";

export const isSuccessStatus = (status: number): boolean => status >= 200 && status < 300;

/** Parses Retry-After as delay seconds or an HTTP date; returns ms to wait, or undefined. */
export const parseRetryAfterMs = (value: string | undefined, now = Date.now()): number | undefined => {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }

  // An HTTP date always names its weekday and month; this also stops Date.parse reading "-5" as a year.
  const date = /[a-z]/i.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
};

/** Maps a throttle or server failure (408, 429, 5xx) to its transient error; other statuses return null. */
export const transientStatusError = (response: HttpResponse): MelCloudApiError | null => {
  if (response.status === 429) {
    return new MelCloudRateLimitError(parseRetryAfterMs(response.headers["retry-after"]));
  }

  if (response.status === 408 || response.status >= 500) {
    return new MelCloudServiceUnavailableError(response.status);
  }

  return null;
};

/** Detects HTML login or document pages, which never count as API data. */
export const isHtmlResponse = (response: HttpResponse): boolean => {
  const contentType = response.headers["content-type"]?.toLowerCase() ?? "";
  if (contentType.includes("text/html")) {
    return true;
  }

  const body = response.text.trimStart().toLowerCase();
  return body.startsWith("<!doctype") || body.startsWith("<html");
};

export const parseJsonText = (text: string): unknown => JSON.parse(text) as unknown;

/** Hides OAuth and WebSocket secrets in a URL before it reaches a log or error message. */
export const redactUrl = (url: string): string =>
  url.replace(/([?&#](?:code|state|hash|request_uri)=)[^&#]*/gi, "$1***");
