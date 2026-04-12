export class MelCloudError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MelCloudError";
  }
}

export class MelCloudAuthenticationError extends MelCloudError {
  constructor(message: string) {
    super(message);
    this.name = "MelCloudAuthenticationError";
  }
}

export class MelCloudApiError extends MelCloudError {
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "MelCloudApiError";
    this.statusCode = statusCode;
  }
}

export class MelCloudRateLimitError extends MelCloudApiError {
  constructor() {
    super("MELCloud Home rate limit exceeded.", 429);
    this.name = "MelCloudRateLimitError";
  }
}

export class MelCloudServiceUnavailableError extends MelCloudApiError {
  constructor(statusCode: number) {
    super(`MELCloud Home service unavailable (HTTP ${statusCode}).`, statusCode);
    this.name = "MelCloudServiceUnavailableError";
  }
}
