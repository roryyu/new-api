/**
 * The gateway's own `[LEVEL]` log lines and their rotation.
 *
 * These lines are what an operator sees in a container log and pastes into an
 * issue, so the exact shape `[%s] %s | %s | %s \n` is kept: `INFO` goes to the
 * standard log writer and every other level to the error writer, the third field
 * is the request id or `SYSTEM`, and the message has already passed through
 * `logText`, which is what `DEFAULT_LANGUAGE` translates.
 *
 * Rotation mirrors the original implementation: after a million lines the current file is closed and a new
 * one named `oneapi-<timestamp>.log` is opened, and both console writers are
 * re-teed onto it rather than stacked, so a long-lived process does not grow one
 * file without bound.
 *
 * Two documented divergences from the original implementation:
 *
 * - the original implementation guards the writers with `common.LogWriterMu` and rotates from a background task.
 *   A Node process runs this module on one thread and every file call here is
 *   synchronous, so the locks have no interleaving to protect; the same flags are
 *   kept because the rotation is queued off the request path.
 * - the original implementation's `log.Println`/`log.Fatal` (the standard library logger) prefix
 *   `2006-01-02 15:04:05` and write to stderr. `stdLog` below is that shape.
 */

import { closeSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { logText } from '../common/log-text';
import { debugEnabled, logDir, quotaPerUnit } from '../common/constants';
import { formatLogFileStamp, formatLogTime } from '../common/go-time';
import { errorLogWriter, logWriter, setLogWriters, type GoWriter } from '../common/log-writer';
import { REQUEST_ID_KEY } from '../common/request-id';
import { sprintf } from '../relaykit/kit/go-format';
import { getQuotaDisplayType, QuotaDisplayType, getGeneralSetting } from '../setting/operation-setting/general-setting';
import { paymentSettingOld } from '../setting/operation-setting/payment-setting-old';

/** The level strings the original implementation writes inside the square brackets. */
const LEVEL_INFO = 'INFO';
const LEVEL_WARN = 'WARN';
const LEVEL_ERROR = 'ERR';
const LEVEL_DEBUG = 'DEBUG';

/** `maxLogCount` — lines written before the log file rotates. */
const MAX_LOG_COUNT = 1_000_000;

let logCount = 0;
let setupLogWorking = false;
let setupLogRunning = false;
let currentLogPath = '';
let currentLogFile: number | null = null;

/**
 * What the original implementation passes as a `context.Context`. The port keeps per-request values in
 * `res.locals` (`src/http/global.middleware.ts`), so either that map or an object
 * carrying it is enough to find the request id.
 */
export type LogContext = Record<string, unknown> | { locals?: Record<string, unknown> } | null;

/** `logger.GetCurrentLogPath` — the file the rotation last opened. */
export function getCurrentLogPath(): string {
  return currentLogPath;
}

/**
 * Sets the line counter `logHelper` owns.
 *
 * In the original implementation an in-package test can write `logCount` directly; `maxLogCount` is a
 * million lines, which no test suite should produce to reach the rotation, so the
 * counter needs one visible door here. Nothing outside a test should call it.
 */
export function setLogCountForTest(value: number): void {
  logCount = value;
}

/** `logger.SetupLogger` — open a new log file and tee the writers onto it. */
export function setupLogger(): void {
  // The original implementation runs `defer func { setupLogWorking = false }` for every call, even the
  // one that returns because `LogDir` is empty, and separately unlocks `setupLogLock`.
  try {
    if (setupLogRunning) {
      stdLogPrintln(logText('setup log is already working'));
      return;
    }
    setupLogRunning = true;
    try {
      // The original implementation leaves the console writers untouched when --log-dir is empty.
      if (logDir.value === '') return;

      const path = join(logDir.value, `oneapi-${formatLogFileStamp()}.log`);
      let file: number;
      try {
        file = openSync(path, 'a', 0o644);
      } catch {
        stdLogFatal(logText('failed to open log file'));
        // Only reached when a test has mocked `process.exit`; the original implementation's `os.Exit`
        // inside `log.Fatal` never returns.
        return;
      }

      const oldFile = currentLogFile;
      currentLogPath = path;
      currentLogFile = file;
      setLogWriters(teeTo(process.stdout, file), teeTo(process.stderr, file));
      if (oldFile !== null) closeOldFile(oldFile);
    } finally {
      setupLogRunning = false;
    }
  } finally {
    setupLogWorking = false;
  }
}

/** `logger.LogInfo` — no argument formatting, unlike the two below. */
export function logInfo(ctx: LogContext, msg: string): void {
  logHelper(ctx, LEVEL_INFO, msg);
}

/** `logger.LogWarn` — `msg` is a format whenever arguments follow it. */
export function logWarn(ctx: LogContext, msg: string, ...args: unknown[]): void {
  logHelper(ctx, LEVEL_WARN, args.length > 0 ? sprintf(msg, ...args) : msg);
}

/** `logger.LogError`. */
export function logError(ctx: LogContext, msg: string): void {
  logHelper(ctx, LEVEL_ERROR, msg);
}

/**
 * `logger.LogDebug` — the arguments are passed so the format is only translated
 * when debug logging is on, which is why callers hand the format rather than the
 * finished text.
 */
export function logDebug(ctx: LogContext, msg: string, ...args: unknown[]): void {
  if (debugEnabled.value) logHelper(ctx, LEVEL_DEBUG, logText(msg, ...args));
}

/** `logger.logHelper` — one line, the current writers, then the rotation check. */
function logHelper(ctx: LogContext, level: string, msg: string): void {
  const line = `[${level}] ${formatLogTime()} | ${requestIdOf(ctx)} | ${msg} \n`;
  if (level === LEVEL_INFO) logWriter.write(line);
  else errorLogWriter.write(line);

  logCount += 1; // The original implementation counts without a lock because the total need not be exact.
  if (logCount > MAX_LOG_COUNT && !setupLogWorking) {
    logCount = 0;
    setupLogWorking = true;
    setImmediate(setupLogger);
  }
}

/**
 * `logger.LogQuota` — the quota of a log line, in the display type the site
 * chose, and in the language the reader of the log stated.
 */
export function logQuota(quota: number): string {
  const usd = quota / quotaPerUnit.value;
  switch (getQuotaDisplayType()) {
    case QuotaDisplayType.CNY:
      return logText('¥%.6f quota', usd * paymentSettingOld.usdExchangeRate);
    case QuotaDisplayType.CUSTOM: {
      const { customCurrencyExchangeRate, customCurrencySymbol } = getGeneralSetting();
      const symbol = customCurrencySymbol === '' ? '¤' : customCurrencySymbol;
      const rate = customCurrencyExchangeRate <= 0 ? 1 : customCurrencyExchangeRate;
      return logText('%s%.6f quota', symbol, usd * rate);
    }
    case QuotaDisplayType.TOKENS:
      return logText('%d quota points', quota);
    default:
      return logText('＄%.6f quota', usd);
  }
}

/**
 * `logger.FormatQuota` — the same value for a machine-facing string, with the
 * full-width dollar sign the original implementation uses for USD and no translation of the text.
 */
export function formatQuota(quota: number): string {
  const usd = quota / quotaPerUnit.value;
  switch (getQuotaDisplayType()) {
    case QuotaDisplayType.CNY:
      return sprintf('¥%.6f', usd * paymentSettingOld.usdExchangeRate);
    case QuotaDisplayType.CUSTOM: {
      const { customCurrencyExchangeRate, customCurrencySymbol } = getGeneralSetting();
      const symbol = customCurrencySymbol === '' ? '¤' : customCurrencySymbol;
      const rate = customCurrencyExchangeRate <= 0 ? 1 : customCurrencyExchangeRate;
      return sprintf('%s%.6f', symbol, usd * rate);
    }
    case QuotaDisplayType.TOKENS:
      return sprintf('%d', quota);
    default:
      return sprintf('＄%.6f', usd);
  }
}

/** `logger.LogJson` — a debug-only dump, which is why it costs nothing when off. */
export function logJson(ctx: LogContext, msg: string, obj: unknown): void {
  if (!debugEnabled.value) return;
  let encoded: string;
  try {
    encoded = JSON.stringify(obj);
  } catch (error) {
    logError(ctx, logText('json marshal failed: %s', error instanceof Error ? error.message : String(error)));
    return;
  }
  logDebug(ctx, '%s | %s', msg, encoded);
}

function requestIdOf(ctx: LogContext): string {
  if (ctx === null || ctx === undefined) return 'SYSTEM';
  const locals = (ctx as { locals?: Record<string, unknown> }).locals;
  const id = locals?.[REQUEST_ID_KEY] ?? (ctx as Record<string, unknown>)[REQUEST_ID_KEY];
  return typeof id === 'string' && id !== '' ? id : 'SYSTEM';
}

/** `io.MultiWriter(os.Stdout, fd)` — a failed file write must not lose the console line. */
function teeTo(stream: NodeJS.WritableStream, file: number): GoWriter {
  return {
    write: (text) => {
      stream.write(text);
      try {
        writeSync(file, text);
      } catch {
        // The original implementation ignores the write error here too: a full disk cannot stop serving.
      }
    },
  };
}

function closeOldFile(file: number): void {
  try {
    closeSync(file);
  } catch {
    // The original implementation ignores this error as well (`_ = oldFile.Close`).
  }
}

/** The standard library logger's `LstdFlags` line, which the original implementation uses for two messages here. */
function stdLogLine(text: string): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${text}\n`
  );
}

function stdLogPrintln(text: string): void {
  process.stderr.write(stdLogLine(text));
}

function stdLogFatal(text: string): never {
  process.stderr.write(stdLogLine(text));
  process.exit(1);
}
