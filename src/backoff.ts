import { MelCloudCredentialsError, MelCloudRateLimitError } from "./client/errors";

/** Rejected credentials wait longer than other failures so the account is not locked. */
export type FailureKind = "credentials" | "transient";

type BackoffPolicy = {
  initialMs: number;
  maxMs: number;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const POLICIES: Record<FailureKind, BackoffPolicy> = {
  transient: { initialMs: 30_000, maxMs: 15 * MINUTE_MS },
  credentials: { initialMs: 15 * MINUTE_MS, maxMs: 6 * HOUR_MS },
};

const JITTER_RATIO = 0.2;
const MAX_RETRY_AFTER_MS = HOUR_MS;

export const classifyFailure = (error: unknown): FailureKind =>
  error instanceof MelCloudCredentialsError ? "credentials" : "transient";

export type BackoffStep = {
  kind: FailureKind;
  /** Consecutive failures of this kind, starting at 1. */
  attempt: number;
  delayMs: number;
};

/**
 * Computes retry delays for consecutive failures: the delay doubles up to the policy maximum,
 * varies by +/-20 %, and is never shorter than a server Retry-After (capped at 1 h).
 * The attempt count restarts when the kind of failure changes, and after reset().
 */
export class Backoff {
  private kind?: FailureKind;
  private attempt = 0;

  constructor(private readonly random: () => number = Math.random) {}

  next(error: unknown): BackoffStep {
    const kind = classifyFailure(error);
    this.attempt = kind === this.kind ? this.attempt + 1 : 1;
    this.kind = kind;

    const policy = POLICIES[kind];
    const baseMs = Math.min(policy.maxMs, policy.initialMs * 2 ** (this.attempt - 1));
    const jitteredMs = baseMs * (1 + JITTER_RATIO * (2 * this.random() - 1));
    const retryAfterMs =
      error instanceof MelCloudRateLimitError && error.retryAfterMs !== undefined
        ? Math.min(error.retryAfterMs, MAX_RETRY_AFTER_MS)
        : 0;

    return { kind, attempt: this.attempt, delayMs: Math.round(Math.max(jitteredMs, retryAfterMs)) };
  }

  reset(): void {
    this.kind = undefined;
    this.attempt = 0;
  }
}

export const formatDuration = (ms: number): string => {
  if (ms < MINUTE_MS) {
    return `${Math.round(ms / 1000)} s`;
  }

  if (ms < HOUR_MS) {
    return `${Math.round(ms / MINUTE_MS)} min`;
  }

  return `${(ms / HOUR_MS).toFixed(1)} h`;
};
