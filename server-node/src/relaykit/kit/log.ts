/**
 * `relaykit/relayconvert/kitutil/log.go` — the kit's logging hooks and its
 * `Debug` flag.
 *
 * The kit packages report rare data-shape anomalies (a converter that got a
 * payload it cannot read, an internal conversion failure) through these hooks so
 * `relaykit` stays free of the host's logger. Standalone users get the stderr
 * defaults below, which is what Go prints too; the host replaces them at
 * startup with `setLogging` / `setSystemErrorLogging`.
 *
 * `kitDebug` mirrors `common.DebugEnabled`: the host sets it once, and only
 * `types.ErrOptionWithHideErrMsg` reads it today, to print the error text the
 * hidden message replaced.
 */

export type LogFunc = (message: string) => void

let infoFn: LogFunc | null = null;
let errorFn: LogFunc | null = null;
let systemErrorFn: LogFunc | null = null;

export const kitDebug = { enabled: false };

/** `kitutil.SetLogging`: a nil hook leaves the previous one in place. */
export function setLogging(info: LogFunc | null, error: LogFunc | null): void {
  if (info !== null) infoFn = info;
  if (error !== null) errorFn = error;
}

/** `kitutil.SetSystemErrorLogging`: the hook for internal converter failures. */
export function setSystemErrorLogging(error: LogFunc | null): void {
  if (error !== null) systemErrorFn = error;
}

/** `kitutil.Debug.Store`: install `common.DebugEnabled` when the gateway boots. */
export function setKitDebug(enabled: boolean): void {
  kitDebug.enabled = enabled;
}

export function logInfo(message: string): void {
  if (infoFn !== null) {
    infoFn(message);
    return;
  }
  process.stderr.write(`[relaykit] ${message}\n`);
}

export function logError(message: string): void {
  if (errorFn !== null) {
    errorFn(message);
    return;
  }
  process.stderr.write(`[relaykit] ERROR ${message}\n`);
}

/**
 * `kitutil.LogSystemError`: an internal converter failure, kept distinct from
 * malformed request-data diagnostics.
 */
export function logSystemError(message: string): void {
  if (systemErrorFn !== null) {
    systemErrorFn(message);
    return;
  }
  process.stderr.write(`[relaykit] SYSTEM ERROR ${message}\n`);
}
