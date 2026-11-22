import assert from "node:assert/strict";
import { test } from "node:test";

import { hapStatusOf, readCharacteristic, writeCharacteristic } from "./hap";
import { createTestHomebridge } from "./homebridge";
import { createTestLog } from "./logging";

test("the test API uses real HAP services and records registry calls", () => {
  const { api, calls } = createTestHomebridge();
  const accessory = new api.platformAccessory("Living Room", api.hap.uuid.generate("unit-1"));
  const service = accessory.addService(api.hap.Service.HeaterCooler);
  const threshold = service
    .getCharacteristic(api.hap.Characteristic.HeatingThresholdTemperature)
    .setProps({ minValue: 10, maxValue: 31, minStep: 0.5 });

  api.registerPlatformAccessories("homebridge-test", "Test", [accessory]);
  api.updatePlatformAccessories([accessory]);
  api.unregisterPlatformAccessories("homebridge-test", "Test", [accessory]);

  assert.equal(threshold.props.maxValue, 31);
  assert.deepEqual(calls.registered, [accessory]);
  assert.deepEqual(calls.updated, [accessory]);
  assert.deepEqual(calls.unregistered, [accessory]);
});

test("HomeKit reads and writes go through the onGet and onSet handlers", async () => {
  const { api } = createTestHomebridge();
  const service = new api.hap.Service.Switch("Standby", "standby");
  const written: unknown[] = [];
  const on = service
    .getCharacteristic(api.hap.Characteristic.On)
    .onGet(() => true)
    .onSet((value) => {
      written.push(value);
    });

  await writeCharacteristic(on, true);

  assert.deepEqual(written, [true]);
  assert.equal(await readCharacteristic(on), true);
});

test("a handler failure reaches HomeKit as its HAP status", async () => {
  const { api } = createTestHomebridge();
  const service = new api.hap.Service.Switch("Standby", "standby");
  const on = service.getCharacteristic(api.hap.Characteristic.On).onSet(() => {
    throw new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });

  assert.equal(
    await hapStatusOf(writeCharacteristic(on, true)),
    api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
  );
});

test("lifecycle events fire when Homebridge signals them", () => {
  const { api } = createTestHomebridge();
  const events: string[] = [];
  api.on("didFinishLaunching", () => events.push("launched"));
  api.on("shutdown", () => events.push("shutdown"));

  api.signalFinished();
  api.signalShutdown();

  assert.deepEqual(events, ["launched", "shutdown"]);
});

test("the test log records formatted messages by level", () => {
  const { log, entries } = createTestLog();

  log.warn("Polling failed %d times.", 2);
  log("plain %s", "message");

  assert.deepEqual(entries, [
    { level: "warn", message: "Polling failed 2 times." },
    { level: "info", message: "plain message" },
  ]);
});
