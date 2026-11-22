import type { Characteristic, CharacteristicValue, HAPStatus } from "homebridge";

/** Runs a HomeKit write through the characteristic's onSet handler, as HAP does for a controller. */
export const writeCharacteristic = async (
  characteristic: Characteristic,
  value: CharacteristicValue,
): Promise<void> => {
  await characteristic.handleSetRequest(value);
};

/** Runs a HomeKit read through the characteristic's onGet handler, as HAP does for a controller. */
export const readCharacteristic = (
  characteristic: Characteristic,
): Promise<CharacteristicValue | null> => characteristic.handleGetRequest();

/**
 * Returns the HAP status that a handler request failed with, or null when it succeeded.
 * HAP rejects these requests with the numeric status, not with an Error.
 */
export const hapStatusOf = async (request: Promise<unknown>): Promise<HAPStatus | null> => {
  try {
    await request;
    return null;
  } catch (status: unknown) {
    if (typeof status !== "number") {
      throw status;
    }

    return status;
  }
};
