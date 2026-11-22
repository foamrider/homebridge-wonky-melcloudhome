/** Lets a test decide when a pending call settles. */
export type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

export const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

/** Lets pending promise callbacks run; uses setImmediate, which mock timers leave real. */
export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
