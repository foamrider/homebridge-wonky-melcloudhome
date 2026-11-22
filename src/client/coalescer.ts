export const DEFAULT_COALESCE_WINDOW_MS = 10;
// HAP gives a HomeKit write 9 s (3 s, then 6 s more). An accessory may hold a write up to 1.5 s
// before the client gets it, so a write still unsent after 6.5 s fails; that leaves about 1 s for
// the request itself, and nothing is sent after HomeKit has already reported the write as failed.
export const DEFAULT_WRITE_DEADLINE_MS = 6_500;

/** Sends one unit's merged fields as one request; `deadline` (epoch ms) bounds its time in the queue. */
export type SendFields<TFields> = (unitId: string, fields: Partial<TFields>, deadline: number) => Promise<void>;

export type WriteCoalescerOptions<TFields> = {
  windowMs?: number;
  deadlineMs?: number;
  /** Fields of which at most one may be in any request. */
  neverTogether?: readonly (keyof TFields)[];
};

type PendingWrite<TFields> = {
  fields: Partial<TFields>;
  deadline: number;
  promise: Promise<void>;
};

/**
 * Merges control writes to one unit that start within a short window into a single request.
 * A second command sent to a unit shortly after the first can be accepted by the cloud and then
 * ignored by the device, so writes that arrive together must travel together.
 */
export class WriteCoalescer<TFields extends object> {
  private readonly send: SendFields<TFields>;
  private readonly windowMs: number;
  private readonly deadlineMs: number;
  private readonly neverTogether: ReadonlySet<string>;
  private readonly pending = new Map<string, PendingWrite<TFields>>();

  constructor(send: SendFields<TFields>, options: WriteCoalescerOptions<TFields> = {}) {
    this.send = send;
    this.windowMs = options.windowMs ?? DEFAULT_COALESCE_WINDOW_MS;
    this.deadlineMs = options.deadlineMs ?? DEFAULT_WRITE_DEADLINE_MS;
    this.neverTogether = new Set((options.neverTogether ?? []).map(String));
  }

  /** Resolves or rejects with the result of the request that carries these fields. */
  submit(unitId: string, fields: Partial<TFields>): Promise<void> {
    let entry = this.pending.get(unitId);
    if (!entry || !this.mayMerge(entry.fields, fields)) {
      entry = this.start(unitId);
    }

    // Later writes to the same field win.
    Object.assign(entry.fields, fields);
    return entry.promise;
  }

  private start(unitId: string): PendingWrite<TFields> {
    const fields: Partial<TFields> = {};
    const deadline = Date.now() + this.deadlineMs;
    const entry: PendingWrite<TFields> = {
      fields,
      deadline,
      promise: new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          // Leave the map before sending, so a write that arrives during the round trip starts
          // a new request instead of joining one that is already on its way.
          if (this.pending.get(unitId) === entry) {
            this.pending.delete(unitId);
          }
          this.send(unitId, { ...fields }, deadline).then(resolve, reject);
        }, this.windowMs);
      }),
    };

    // A write that cannot merge replaces the entry; the replaced one still sends on its timer.
    this.pending.set(unitId, entry);
    return entry;
  }

  private mayMerge(pending: Partial<TFields>, incoming: Partial<TFields>): boolean {
    const keys = new Set([...Object.keys(pending), ...Object.keys(incoming)]);
    let exclusive = 0;
    for (const key of keys) {
      if (this.neverTogether.has(key)) {
        exclusive += 1;
      }
    }
    return exclusive < 2;
  }
}
