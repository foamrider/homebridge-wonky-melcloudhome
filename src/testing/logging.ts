import { format } from "node:util";

import type { Logging, LogLevel } from "homebridge";

export type LogEntry = {
  level: string;
  message: string;
};

export type TestLog = {
  log: Logging;
  entries: LogEntry[];
};

/** Creates a Homebridge logger that records formatted messages instead of printing them. */
export const createTestLog = (): TestLog => {
  const entries: LogEntry[] = [];
  const write =
    (level: string) =>
    (message: string, ...parameters: unknown[]): void => {
      entries.push({ level, message: format(message, ...parameters) });
    };

  const log: Logging = Object.assign(write("info"), {
    prefix: "test",
    info: write("info"),
    success: write("success"),
    warn: write("warn"),
    error: write("error"),
    debug: write("debug"),
    log: (level: LogLevel, message: string, ...parameters: unknown[]) => {
      write(level)(message, ...parameters);
    },
  });

  return { log, entries };
};
