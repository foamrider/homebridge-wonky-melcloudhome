export class MelCloudError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MelCloudError";
  }
}

export class MelCloudAuthenticationError extends MelCloudError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MelCloudAuthenticationError";
  }
}

/** MELCloud Home rejected the configured email or password. */
export class MelCloudCredentialsError extends MelCloudAuthenticationError {
  constructor(message = "MELCloud Home rejected the email or password.", options?: ErrorOptions) {
    super(message, options);
    this.name = "MelCloudCredentialsError";
  }
}

export class MelCloudApiError extends MelCloudError {
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "MelCloudApiError";
    this.statusCode = statusCode;
  }
}

export class MelCloudRateLimitError extends MelCloudApiError {
  /** Server-requested wait from a Retry-After header, when present. */
  readonly retryAfterMs?: number;

  constructor(retryAfterMs?: number, options?: ErrorOptions) {
    super("MELCloud Home rate limit exceeded.", 429, options);
    this.name = "MelCloudRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class MelCloudServiceUnavailableError extends MelCloudApiError {
  constructor(statusCode: number, options?: ErrorOptions) {
    super(`MELCloud Home service unavailable (HTTP ${statusCode}).`, statusCode, options);
    this.name = "MelCloudServiceUnavailableError";
  }
}

/** The request did not reach MELCloud Home or got no complete answer (DNS, TLS, reset). */
export class MelCloudNetworkError extends MelCloudError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MelCloudNetworkError";
  }
}

/** The request timed out, or waited in the queue past its deadline and was not sent. */
export class MelCloudTimeoutError extends MelCloudError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MelCloudTimeoutError";
  }
}

/** The refresh token is missing, or /connect/token rejected it (HTTP 400 or 401): a full login is needed. */
export class MelCloudTokenRejectedError extends MelCloudAuthenticationError {
  constructor(message = "The MELCloud Home refresh token was rejected.", options?: ErrorOptions) {
    super(message, options);
    this.name = "MelCloudTokenRejectedError";
  }
}
