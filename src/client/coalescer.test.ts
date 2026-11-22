import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

import { WriteCoalescer } from "./coalescer";

type Fields = {
  power: boolean;
  setTemperature: number;
  vaneVerticalDirection: string;
  vaneHorizontalDirection: string;
};

type Sent = { unitId: string; fields: Partial<Fields>; deadline: number };

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const createCoalescer = (result: () => Promise<void> = () => Promise.resolve()) => {
  const sent: Sent[] = [];
  const coalescer = new WriteCoalescer<Fields>(
    (unitId, fields, deadline) => {
      sent.push({ unitId, fields, deadline });
      return result();
    },
    { neverTogether: ["vaneVerticalDirection", "vaneHorizontalDirection"] },
  );
  return { coalescer, sent };
};

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 50_000 });
});

afterEach(() => {
  mock.timers.reset();
});

test("writes that start within 10 ms are sent as one request with a 6.5 s deadline", async () => {
  const { coalescer, sent } = createCoalescer();

  const first = coalescer.submit("unit-1", { power: true });
  mock.timers.tick(9);
  const second = coalescer.submit("unit-1", { setTemperature: 21 });
  mock.timers.tick(1);
  await Promise.all([first, second]);

  assert.deepEqual(sent, [{ unitId: "unit-1", fields: { power: true, setTemperature: 21 }, deadline: 56_500 }]);
});

test("a write after the window starts a new request", async () => {
  const { coalescer, sent } = createCoalescer();

  const first = coalescer.submit("unit-1", { power: true });
  mock.timers.tick(10);
  await flush();
  const second = coalescer.submit("unit-1", { setTemperature: 21 });
  mock.timers.tick(10);
  await Promise.all([first, second]);

  assert.deepEqual(
    sent.map((request) => request.fields),
    [{ power: true }, { setTemperature: 21 }],
  );
});

test("the later value for a field wins", async () => {
  const { coalescer, sent } = createCoalescer();

  const writes = [
    coalescer.submit("unit-1", { setTemperature: 20 }),
    coalescer.submit("unit-1", { setTemperature: 22 }),
  ];
  mock.timers.tick(10);
  await Promise.all(writes);

  assert.deepEqual(sent.map((request) => request.fields), [{ setTemperature: 22 }]);
});

test("the two vane axes never share a request", async () => {
  const { coalescer, sent } = createCoalescer();

  const writes = [
    coalescer.submit("unit-1", { vaneVerticalDirection: "Swing" }),
    coalescer.submit("unit-1", { vaneHorizontalDirection: "Centre" }),
    coalescer.submit("unit-1", { power: true }),
  ];
  mock.timers.tick(10);
  await Promise.all(writes);

  assert.deepEqual(
    sent.map((request) => request.fields),
    [{ vaneVerticalDirection: "Swing" }, { vaneHorizontalDirection: "Centre", power: true }],
  );
});

test("writes to different units are never merged", async () => {
  const { coalescer, sent } = createCoalescer();

  const writes = [coalescer.submit("unit-1", { power: true }), coalescer.submit("unit-2", { power: true })];
  mock.timers.tick(10);
  await Promise.all(writes);

  assert.deepEqual(
    sent.map((request) => request.unitId),
    ["unit-1", "unit-2"],
  );
});

test("every merged caller rejects with the request's error", async () => {
  const { coalescer, sent } = createCoalescer(() => Promise.reject(new Error("rejected by cloud")));

  const results = Promise.allSettled([
    coalescer.submit("unit-1", { power: true }),
    coalescer.submit("unit-1", { setTemperature: 21 }),
  ]);
  mock.timers.tick(10);

  assert.equal(sent.length, 1);
  for (const result of await results) {
    assert.equal(result.status, "rejected");
    assert.match(String(result.reason), /rejected by cloud/);
  }
});
