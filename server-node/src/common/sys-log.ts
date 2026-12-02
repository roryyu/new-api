/**
 * Port of `common/sys_log.go`.
 *
 * The `[SYS] 2026-11-23 - 15:04:05 | text ` line is what operators tail and
 * paste into issues, so it is reproduced rather than replaced by a structured
 * logger. Callers pass text already through `logText`, which is how
 * `DEFAULT_LANGUAGE` selects the line's language.
 */

import { formatGoValue } from '../relaykit/kit/go-format';
import { formatLogTime } from './go-time';
import { errorLogWriter, logWriter } from './log-writer';

/** `common.SysLog` — one string, to the current log writer. */
export function sysLog(message: string): void {
  logWriter.write(`[SYS] ${formatLogTime()} | ${message} \n`);
}

/** `common.SysError` — the same line on the error writer. */
export function sysError(message: string): void {
  errorLogWriter.write(`[SYS] ${formatLogTime()} | ${message} \n`);
}

/**
 * `common.FatalLog` prints its operands as the `[]any` slice they are, which is
 * why the message appears inside brackets, then exits the process.
 */
export function fatalLog(...values: unknown[]): never {
  const rendered = `[${values.map((value) => formatGoValue(value)).join(' ')}]`;
  errorLogWriter.write(`[FATAL] ${formatLogTime()} | ${rendered} \n`);
  process.exit(1);
}
