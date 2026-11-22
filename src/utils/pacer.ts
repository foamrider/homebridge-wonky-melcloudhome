import { MelCloudTimeoutError } from "../client/errors";

export type PacerTaskOptions = {
  /** Epoch ms. A task that has not started by then rejects with MelCloudTimeoutError and never runs. */
  deadline?: number;
};

type QueuedTask = {
  start: () => Promise<void>;
  expire: () => void;
  deadline?: number;
  timer?: NodeJS.Timeout;
};

const deadlineError = (): MelCloudTimeoutError =>
  new MelCloudTimeoutError("MELCloud Home request was not sent before its deadline.");

/** Runs tasks one at a time, starting each at least `minIntervalMs` after the previous start. */
export class RequestPacer {
  private readonly minIntervalMs: number;
  private readonly queue: QueuedTask[] = [];
  private lastStartTime = Number.NEGATIVE_INFINITY;
  private draining = false;

  constructor(minIntervalMs = 500) {
    this.minIntervalMs = minIntervalMs;
  }

  run<T>(fn: () => Promise<T>, options: PacerTaskOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask = {
        start: () => Promise.resolve().then(fn).then(resolve, reject),
        expire: () => reject(deadlineError()),
        deadline: options.deadline,
      };

      if (task.deadline !== undefined) {
        // Reject a waiting task as soon as its deadline passes, not only when its turn comes.
        task.timer = setTimeout(() => {
          const index = this.queue.indexOf(task);
          if (index !== -1) {
            this.queue.splice(index, 1);
            task.expire();
          }
        }, Math.max(0, task.deadline - Date.now()));
      }

      this.queue.push(task);
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }

    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const wait = this.lastStartTime + this.minIntervalMs - Date.now();
        if (wait > 0) {
          await new Promise((resolve) => setTimeout(resolve, wait));
        }

        // The head may have expired and left the queue while we waited.
        const task = this.queue.shift();
        if (!task) {
          continue;
        }

        clearTimeout(task.timer);
        if (task.deadline !== undefined && Date.now() >= task.deadline) {
          task.expire();
          continue;
        }

        this.lastStartTime = Date.now();
        await task.start();
      }
    } finally {
      this.draining = false;
    }
  }
}

/** Rejects with MelCloudTimeoutError when `promise` has not settled by `deadline` (epoch ms). */
export const beforeDeadline = <T>(promise: Promise<T>, deadline: number | undefined): Promise<T> => {
  if (deadline === undefined) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(deadlineError()), Math.max(0, deadline - Date.now()));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
};
