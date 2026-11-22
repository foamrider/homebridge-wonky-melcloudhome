import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ATA_DEFAULT_CAPABILITIES,
  ATW_DEFAULT_CAPABILITIES,
  normalizeAtaFanSpeed,
  normalizeAtaOperationMode,
  normalizeAtaVaneVertical,
  normalizeAtwZoneMode,
  parseAtaCapabilities,
  parseAtaUnit,
  parseAtwCapabilities,
  parseAtwUnit,
  parseBoolOr,
  parseFloatValue,
  parseUserContext,
  sanitizeUnitName,
} from "./context";
import { MelCloudApiError } from "./errors";

const settings = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({ name, value }));

describe("parseUserContext", () => {
  const rejected: Array<[string, unknown]> = [
    ["null", null],
    ["an array", []],
    ["a string", "context"],
    ["buildings that are not an array", { buildings: {} }],
    ["guestBuildings that are not an array", { buildings: [], guestBuildings: "x" }],
  ];

  for (const [name, body] of rejected) {
    test(`rejects ${name}`, () => {
      assert.throws(() => parseUserContext(body), MelCloudApiError);
    });
  }

  test("accepts a body without buildings", () => {
    assert.deepEqual(parseUserContext({}), { units: [], warnings: [] });
  });

  test("maps owned and guest units and skips unusable ones with a warning", () => {
    const { units, warnings } = parseUserContext({
      buildings: [
        {
          airToAirUnits: [
            { id: "ata-1", givenDisplayName: "Bedroom" },
            "not an object",
            { id: 42 },
            { id: "  " },
            { givenDisplayName: "no id" },
          ],
          airToWaterUnits: [{ id: "atw-1" }],
        },
        "not a building",
        { airToAirUnits: { id: "not a list" } },
      ],
      guestBuildings: [{ airToAirUnits: [{ id: "ata-1", givenDisplayName: "Duplicate" }, { id: "ata-2" }] }],
    });

    assert.deepEqual(
      units.map((unit) => [unit.type, unit.id, unit.name]),
      [
        ["ata", "ata-1", "Bedroom"],
        ["atw", "atw-1", "Air-to-Water"],
        ["ata", "ata-2", "Air-to-Air"],
      ],
    );
    assert.equal(warnings.length, 7);
    assert.ok(warnings.some((warning) => warning.includes("duplicate id ata-1")));
  });
});

describe("unit fields", () => {
  test("ATA settings are parsed into typed values", () => {
    const unit = parseAtaUnit("ata-1", {
      givenDisplayName: "Living room",
      settings: settings({
        Power: "True",
        OperationMode: "Automatic",
        SetTemperature: "21.5",
        RoomTemperature: "NaN",
        SetFanSpeed: "3",
        VaneVerticalDirection: "7",
        InStandbyMode: "false",
      }),
    });

    assert.deepEqual(
      {
        power: unit.power,
        operationMode: unit.operationMode,
        setTemperature: unit.setTemperature,
        roomTemperature: unit.roomTemperature,
        setFanSpeed: unit.setFanSpeed,
        vaneVerticalDirection: unit.vaneVerticalDirection,
        inStandbyMode: unit.inStandbyMode,
      },
      {
        power: true,
        operationMode: "Automatic",
        setTemperature: 21.5,
        roomTemperature: null,
        setFanSpeed: "Three",
        vaneVerticalDirection: "Swing",
        inStandbyMode: false,
      },
    );
  });

  test("ATW settings are parsed into typed values", () => {
    const unit = parseAtwUnit("atw-1", {
      settings: settings({
        Power: "true",
        OperationModeZone1: "HeatCurve",
        OperationMode: "HotWater",
        SetTankWaterTemperature: "50",
        TankWaterTemperature: "Infinity",
        ForcedHotWaterMode: "true",
        HasCoolingMode: "true",
      }),
      capabilities: { hasCoolingMode: false },
    });

    assert.equal(unit.operationModeZone1, "HeatCurve");
    assert.equal(unit.operationStatus, "HotWater");
    assert.equal(unit.setTankWaterTemperature, 50);
    assert.equal(unit.tankWaterTemperature, null);
    assert.equal(unit.forcedHotWaterMode, true);
    assert.equal(unit.capabilities.hasCoolingMode, true);
  });

  test("sanitizeUnitName strips control characters and line breaks", () => {
    const cases: Array<[unknown, string]> = [
      ["Living\nRoom", "Living Room"],
      ["  Office \r\n\t Upstairs  ", "Office Upstairs"],
      ["Bed\u0000room East", "Bed room East"],
      ["\n\t ", "Fallback"],
      [42, "Fallback"],
      [undefined, "Fallback"],
    ];

    for (const [value, expected] of cases) {
      assert.equal(sanitizeUnitName(value, "Fallback"), expected, JSON.stringify(value));
    }
  });

  test("normalizers map known and numeric values and return null otherwise", () => {
    const cases: Array<[(value: string | undefined) => string | null, string | undefined, string | null]> = [
      [normalizeAtaOperationMode, "Heat", "Heat"],
      [normalizeAtaOperationMode, "Auto", null],
      [normalizeAtaOperationMode, undefined, null],
      [normalizeAtaFanSpeed, "Auto", "Auto"],
      [normalizeAtaFanSpeed, "0", "Auto"],
      [normalizeAtaFanSpeed, "5", "Five"],
      [normalizeAtaFanSpeed, "6", null],
      [normalizeAtaVaneVertical, "7", "Swing"],
      [normalizeAtaVaneVertical, "6", null],
      [normalizeAtaVaneVertical, "One", "One"],
      [normalizeAtwZoneMode, "CoolFlowTemperature", "CoolFlowTemperature"],
      [normalizeAtwZoneMode, "Heat", null],
    ];

    for (const [normalize, value, expected] of cases) {
      assert.equal(normalize(value), expected, `${normalize.name}(${String(value)})`);
    }
  });

  test("parseFloatValue accepts only finite numbers", () => {
    const cases: Array<[unknown, number | null]> = [
      [21, 21],
      ["21.5", 21.5],
      [" ", null],
      ["abc", null],
      [Number.NaN, null],
      [Number.POSITIVE_INFINITY, null],
      ["Infinity", null],
      [null, null],
      [true, null],
    ];

    for (const [value, expected] of cases) {
      assert.equal(parseFloatValue(value), expected, String(value));
    }
  });

  test("parseBoolOr reads booleans and boolean strings and otherwise returns the fallback", () => {
    const cases: Array<[unknown, boolean, boolean]> = [
      [true, false, true],
      [false, true, false],
      ["TRUE", false, true],
      ["false", true, false],
      ["yes", true, true],
      [undefined, true, true],
      [1, false, false],
    ];

    for (const [value, fallback, expected] of cases) {
      assert.equal(parseBoolOr(value, fallback), expected, `${String(value)} / ${String(fallback)}`);
    }
  });
});

describe("capabilities", () => {
  test("missing ATA capabilities take the reference defaults", () => {
    assert.deepEqual(parseAtaCapabilities(undefined), ATA_DEFAULT_CAPABILITIES);
    assert.deepEqual(parseAtaCapabilities({}), ATA_DEFAULT_CAPABILITIES);
    assert.equal(ATA_DEFAULT_CAPABILITIES.hasSwing, true);
    assert.equal(ATA_DEFAULT_CAPABILITIES.hasStandby, false);
  });

  test("ATA capabilities from the API override the defaults", () => {
    const capabilities = parseAtaCapabilities({
      minTempHeat: 8,
      maxTempHeat: "30",
      minTempCoolDry: Number.NaN,
      hasSwing: false,
      hasStandby: true,
      hasAirDirection: "false",
      numberOfFanSpeeds: 3,
    });

    assert.equal(capabilities.minTempHeat, 8);
    assert.equal(capabilities.maxTempHeat, 30);
    assert.equal(capabilities.minTempCoolDry, ATA_DEFAULT_CAPABILITIES.minTempCoolDry);
    assert.equal(capabilities.hasSwing, false);
    assert.equal(capabilities.hasStandby, true);
    assert.equal(capabilities.hasAirDirection, false);
    assert.equal(capabilities.numberOfFanSpeeds, 3);
  });

  test("numberOfFanSpeeds must be an integer from 0 to 5", () => {
    const cases: Array<[unknown, number]> = [
      [0, 0],
      [5, 5],
      ["4", 4],
      [6, 5],
      [-1, 5],
      [2.5, 5],
      ["many", 5],
    ];

    for (const [value, expected] of cases) {
      assert.equal(parseAtaCapabilities({ numberOfFanSpeeds: value }).numberOfFanSpeeds, expected, String(value));
    }
  });

  test("missing ATW capabilities take the reference defaults", () => {
    assert.deepEqual(parseAtwCapabilities(undefined, {}), ATW_DEFAULT_CAPABILITIES);
    assert.equal(ATW_DEFAULT_CAPABILITIES.hasHotWater, true);
  });
});
