import type { RefreshRequester } from "./types";

export type RefreshSchedulerOptions = {
  intervalMs: number;
  debounceMs: number;
  /** One refresh attempt; a rejection counts as a failure. */
  refresh: () => Promise<void>;
  /** Called after a successful refresh with the number of failures before it. */
  onSuccess: (previousFailures: number) => void;
  /** Called after a failed refresh; returns how long to wait before the next attempt. */
  onFailure: (error: unknown, consecutiveFailures: number) => number;
};

/**
 * Runs refreshes one at a time: periodically after each success, after a backoff delay after
 * each failure, and soon after requestRefresh(). Requests do not shorten an active backoff.
 */
export class RefreshScheduler implements RefreshRequester {
  private started = false;
  private stoppedState = false;
  private running = false;
  private rerunRequested = false;
  private backingOff = false;
  private consecutiveFailures = 0;
  private nextRunTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;

  constructor(private readonly options: RefreshSchedulerOptions) {}

  get stopped(): boolean {
    return this.stoppedState;
  }

  /** Runs the first refresh at once. */
  start(): void {
    if (this.started || this.stoppedState) {
      return;
    }

    this.started = true;
    void this.run();
  }

  // Requests inside one debounce window collapse into one trigger; later requests are not
  // allowed to push the trigger back, so a steady stream of requests cannot starve it.
  requestRefresh(): void {
    if (!this.started || this.stoppedState || this.debounceTimer) {
      return;
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.trigger();
    }, this.options.debounceMs);
  }

  stop(): void {
    this.stoppedState = true;
    clearTimeout(this.nextRunTimer);
    clearTimeout(this.debounceTimer);
    this.nextRunTimer = undefined;
    this.debounceTimer = undefined;
  }

  private trigger(): void {
    if (this.stoppedState || this.backingOff) {
      return;
    }

    if (this.running) {
      this.rerunRequested = true;
      return;
    }

    void this.run();
  }

  private async run(): Promise<void> {
    clearTimeout(this.nextRunTimer);
    this.nextRunTimer = undefined;
    // A refresh that starts after a request answers it, so a pending request is dropped.
    clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
    this.backingOff = false;
    this.rerunRequested = false;
    this.running = true;

    let failure: { error: unknown } | undefined;
    try {
      await this.options.refresh();
    } catch (error) {
      failure = { error };
    }

    this.running = false;
    if (this.stoppedState) {
      return;
    }

    if (failure) {
      this.consecutiveFailures += 1;
      this.backingOff = true;
      this.schedule(this.options.onFailure(failure.error, this.consecutiveFailures));
      return;
    }

    const previousFailures = this.consecutiveFailures;
    this.consecutiveFailures = 0;
    this.options.onSuccess(previousFailures);

    if (this.rerunRequested) {
      void this.run();
      return;
    }

    this.schedule(this.options.intervalMs);
  }

  private schedule(delayMs: number): void {
    this.nextRunTimer = setTimeout(() => {
      this.nextRunTimer = undefined;
      void this.run();
    }, delayMs);
  }
}
