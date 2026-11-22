import type { Logging } from "homebridge";

import { MelCloudAuth } from "./auth";
import { WriteCoalescer } from "./coalescer";
import {
  API_BASE_URL,
  ATA_UNIT_PATH,
  ATW_UNIT_PATH,
  MOBILE_APP_USER_AGENT,
  USER_CONTEXT_PATH,
  WS_HASH_URL,
} from "./constants";
import { parseUserContext } from "./context";
import { MelCloudApiError, MelCloudAuthenticationError } from "./errors";
import { isHtmlResponse, isSuccessStatus, parseJsonText, transientStatusError } from "./responses";
import { HttpClient, type HttpResponse } from "../utils/http";
import { beforeDeadline, RequestPacer } from "../utils/pacer";
import type {
  AtaFanSpeed,
  AtaOperationMode,
  AtaVaneVertical,
  AtwZoneMode,
  MelCloudSession,
  MelCloudUnit,
  UnitControl,
} from "../types";

type AtaUpdatePayload = {
  power: boolean | null;
  operationMode: AtaOperationMode | null;
  setFanSpeed: AtaFanSpeed | null;
  vaneHorizontalDirection: string | null;
  vaneVerticalDirection: AtaVaneVertical | null;
  setTemperature: number | null;
  temperatureIncrementOverride: number | null;
  inStandbyMode: boolean | null;
};

type AtwUpdatePayload = {
  power: boolean | null;
  setTankWaterTemperature: number | null;
  forcedHotWaterMode: boolean | null;
  setTemperatureZone1: number | null;
  setTemperatureZone2: number | null;
  operationModeZone1: AtwZoneMode | null;
  operationModeZone2: AtwZoneMode | null;
  inStandbyMode: boolean | null;
  setHeatFlowTemperatureZone1: number | null;
  setCoolFlowTemperatureZone1: number | null;
  setHeatFlowTemperatureZone2: number | null;
  setCoolFlowTemperatureZone2: number | null;
};

const EMPTY_ATA_PAYLOAD: AtaUpdatePayload = {
  power: null,
  operationMode: null,
  setFanSpeed: null,
  vaneHorizontalDirection: null,
  vaneVerticalDirection: null,
  setTemperature: null,
  temperatureIncrementOverride: null,
  inStandbyMode: null,
};

const EMPTY_ATW_PAYLOAD: AtwUpdatePayload = {
  power: null,
  setTankWaterTemperature: null,
  forcedHotWaterMode: null,
  setTemperatureZone1: null,
  setTemperatureZone2: null,
  operationModeZone1: null,
  operationModeZone2: null,
  inStandbyMode: null,
  setHeatFlowTemperatureZone1: null,
  setCoolFlowTemperatureZone1: null,
  setHeatFlowTemperatureZone2: null,
  setCoolFlowTemperatureZone2: null,
};

type ApiRequestOptions = {
  method: "GET" | "PUT";
  url: string;
  payload?: Record<string, unknown>;
  /** Epoch ms. The request is not sent after this time. */
  deadline?: number;
};

export type MelCloudClientOptions = {
  /** Merge window for control writes to one unit. */
  coalesceWindowMs?: number;
  /** Time a control write may wait before it is sent. */
  writeDeadlineMs?: number;
  /** HTTP client for the push credential request. Defaults to the API client. */
  pushHttp?: HttpClient;
};

/** The push credential comes from a separate, optional service, so it must fail fast. */
const PUSH_HASH_TIMEOUT_MS = 5_000;

const parseApiJson = (response: HttpResponse, context: string): unknown => {
  try {
    return parseJsonText(response.text);
  } catch (error) {
    throw new MelCloudApiError(`${context} returned invalid JSON.`, response.status, { cause: error });
  }
};

const apiErrorMessage = (response: HttpResponse): string => {
  const fallback = `MELCloud Home API request failed (HTTP ${response.status}).`;
  try {
    const body = parseJsonText(response.text);
    if (typeof body === "object" && body !== null && "message" in body) {
      const { message } = body;
      return typeof message === "string" && message.length > 0 ? message : fallback;
    }
  } catch {
    // A non-JSON error body keeps the generic message.
  }
  return fallback;
};

const assertApiResponse = (response: HttpResponse): void => {
  if (response.status === 401 || response.status === 403) {
    throw new MelCloudAuthenticationError(
      `MELCloud Home authentication failed (HTTP ${response.status}).`,
    );
  }

  const transient = transientStatusError(response);
  if (transient) {
    throw transient;
  }

  if (response.status >= 300 && response.status < 400) {
    throw new MelCloudApiError(
      `MELCloud Home API answered with a redirect (HTTP ${response.status}).`,
      response.status,
    );
  }

  if (isHtmlResponse(response)) {
    throw new MelCloudAuthenticationError("MELCloud Home returned HTML instead of API data.");
  }

  if (!isSuccessStatus(response.status)) {
    throw new MelCloudApiError(apiErrorMessage(response), response.status);
  }
};

export class MelCloudClient implements UnitControl, MelCloudSession {
  private readonly log: Logging;
  private readonly http: HttpClient;
  private readonly pushHttp: HttpClient;
  private readonly auth: MelCloudAuth;
  private readonly ataWrites: WriteCoalescer<AtaUpdatePayload>;
  private readonly atwWrites: WriteCoalescer<AtwUpdatePayload>;
  private previousContextWarnings: ReadonlySet<string> = new Set();

  constructor(log: Logging, http: HttpClient, options: MelCloudClientOptions = {}) {
    this.log = log;
    this.http = http;
    this.pushHttp = options.pushHttp ?? http;
    this.auth = new MelCloudAuth(log, http);
    const coalescerOptions = { windowMs: options.coalesceWindowMs, deadlineMs: options.writeDeadlineMs };
    this.ataWrites = new WriteCoalescer<AtaUpdatePayload>(
      (unitId, fields, deadline) =>
        this.sendUpdate(`${ATA_UNIT_PATH}/${unitId}`, { ...EMPTY_ATA_PAYLOAD, ...fields }, deadline),
      // Both vane axes in one request on a unit without horizontal vanes: neither is applied.
      { ...coalescerOptions, neverTogether: ["vaneVerticalDirection", "vaneHorizontalDirection"] },
    );
    this.atwWrites = new WriteCoalescer<AtwUpdatePayload>(
      (unitId, fields, deadline) =>
        this.sendUpdate(`${ATW_UNIT_PATH}/${unitId}`, { ...EMPTY_ATW_PAYLOAD, ...fields }, deadline),
      coalescerOptions,
    );
  }

  login(email: string, password: string): Promise<void> {
    return this.auth.login(email, password);
  }

  setAtaPower(unitId: string, power: boolean, operationMode?: AtaOperationMode): Promise<void> {
    return this.ataWrites.submit(unitId, power && operationMode ? { power, operationMode } : { power });
  }

  setAtaMode(unitId: string, mode: AtaOperationMode): Promise<void> {
    return this.ataWrites.submit(unitId, { operationMode: mode });
  }

  setAtaTemperature(unitId: string, temperature: number): Promise<void> {
    return this.ataWrites.submit(unitId, { setTemperature: temperature });
  }

  setAtaFanSpeed(unitId: string, fanSpeed: AtaFanSpeed): Promise<void> {
    return this.ataWrites.submit(unitId, { setFanSpeed: fanSpeed });
  }

  setAtaVaneVertical(unitId: string, direction: AtaVaneVertical): Promise<void> {
    return this.ataWrites.submit(unitId, { vaneVerticalDirection: direction });
  }

  setAtaStandby(unitId: string, standby: boolean): Promise<void> {
    return this.ataWrites.submit(unitId, { inStandbyMode: standby });
  }

  setAtwPower(unitId: string, power: boolean): Promise<void> {
    return this.atwWrites.submit(unitId, { power });
  }

  setAtwMode(unitId: string, mode: AtwZoneMode): Promise<void> {
    return this.atwWrites.submit(unitId, { operationModeZone1: mode });
  }

  setAtwZoneTemperature(unitId: string, temperature: number): Promise<void> {
    return this.atwWrites.submit(unitId, { setTemperatureZone1: temperature });
  }

  setAtwTankTemperature(unitId: string, temperature: number): Promise<void> {
    return this.atwWrites.submit(unitId, { setTankWaterTemperature: temperature });
  }

  setAtwForcedHotWater(unitId: string, enabled: boolean): Promise<void> {
    return this.atwWrites.submit(unitId, { forcedHotWaterMode: enabled });
  }

  setAtwStandby(unitId: string, standby: boolean): Promise<void> {
    return this.atwWrites.submit(unitId, { inStandbyMode: standby });
  }

  async fetchUnits(): Promise<MelCloudUnit[]> {
    const response = await this.requestWithAuthRetry({
      method: "GET",
      url: `${API_BASE_URL}${USER_CONTEXT_PATH}`,
    });

    const { units, warnings } = parseUserContext(parseApiJson(response, "MELCloud Home context"));
    // A malformed entry usually stays malformed, so only a problem the previous poll did not
    // have is a warning; repeats go to debug instead of filling the log every poll.
    for (const warning of warnings) {
      const level = this.previousContextWarnings.has(warning) ? "debug" : "warn";
      this.log[level]("MELCloud Home context: %s", warning);
    }
    this.previousContextWarnings = new Set(warnings);

    return units;
  }

  // The push listener retries on its own short schedule, so this never refreshes the token or
  // logs in: polling renews the token under the platform's backoff, and the push connects after it.
  async getWebSocketHash(): Promise<string> {
    const accessToken = this.auth.currentAccessToken();
    if (!accessToken) {
      throw new MelCloudAuthenticationError(
        "No valid MELCloud Home access token for the push connection yet.",
      );
    }

    const response = await this.pushHttp.request({
      method: "GET",
      url: WS_HASH_URL,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (response.status === 401 || response.status === 403) {
      throw new MelCloudAuthenticationError(
        `MELCloud Home WebSocket hash request was rejected (HTTP ${response.status}).`,
      );
    }

    if (!isSuccessStatus(response.status)) {
      throw new MelCloudApiError(
        `MELCloud Home WebSocket hash request failed (HTTP ${response.status}).`,
        response.status,
      );
    }

    const body = parseApiJson(response, "MELCloud Home WebSocket hash");
    const hash = typeof body === "object" && body !== null && "hash" in body ? body.hash : undefined;
    if (typeof hash !== "string" || hash.length === 0) {
      throw new MelCloudApiError("MELCloud Home WebSocket hash response did not include a hash.");
    }

    return hash;
  }

  private async sendUpdate(path: string, payload: Record<string, unknown>, deadline: number): Promise<void> {
    await this.requestWithAuthRetry({ method: "PUT", url: `${API_BASE_URL}${path}`, payload, deadline });
  }

  // One recovery and one retry after the API rejects the bearer token.
  private async requestWithAuthRetry(options: ApiRequestOptions): Promise<HttpResponse> {
    const accessToken = await beforeDeadline(this.auth.getAccessToken(), options.deadline);
    try {
      return await this.apiRequest(options, accessToken);
    } catch (error) {
      if (!(error instanceof MelCloudAuthenticationError)) {
        throw error;
      }

      this.log.warn("MELCloud Home session expired; recovering authentication.");
      await beforeDeadline(this.auth.handleRejectedToken(accessToken), options.deadline);
      const retryToken = await beforeDeadline(this.auth.getAccessToken(), options.deadline);
      return this.apiRequest(options, retryToken);
    }
  }

  private async apiRequest(options: ApiRequestOptions, accessToken: string): Promise<HttpResponse> {
    const response = await this.http.request({
      method: options.method,
      url: options.url,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        ...(options.payload ? { "Content-Type": "application/json" } : {}),
      },
      body: options.payload ? JSON.stringify(options.payload) : undefined,
      deadline: options.deadline,
    });

    assertApiResponse(response);
    return response;
  }
}

// The push credential request has its own queue, so a stalled push service never holds up the
// control writes behind it in the API queue.
export const createMelCloudClient = (log: Logging): MelCloudClient =>
  new MelCloudClient(log, new HttpClient(new RequestPacer(500), MOBILE_APP_USER_AGENT), {
    pushHttp: new HttpClient(new RequestPacer(0), MOBILE_APP_USER_AGENT, {
      timeoutMs: PUSH_HASH_TIMEOUT_MS,
    }),
  });
