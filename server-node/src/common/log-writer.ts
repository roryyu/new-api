/**
 * Port of the writer half of `common/sys_log.go`.
 *
 * `LogWriter` and `ErrorLogWriter` are indirections that read
 * `gin.DefaultWriter` / `gin.DefaultErrorWriter` at write time, because log
 * rotation swaps those writers and closes the previous file. Anything that
 * keeps a writer from startup — the access logger and panic recovery — must
 * write through here for the same reason.
 */

export interface GoWriter {
  write(text: string): void;
}

let stdoutWriter: GoWriter = { write: (text) => process.stdout.write(text) };
let stderrWriter: GoWriter = { write: (text) => process.stderr.write(text) };

/** `common.LogWriter` — the current log file, or stdout before rotation. */
export const logWriter: GoWriter = {
  write: (text) => stdoutWriter.write(text),
};

/** `common.ErrorLogWriter` — the current error log file, or stderr. */
export const errorLogWriter: GoWriter = {
  write: (text) => stderrWriter.write(text),
};

/** Called by log rotation (task #6) to install file writers. */
export function setLogWriters(stdout: GoWriter, stderr: GoWriter): void {
  stdoutWriter = stdout;
  stderrWriter = stderr;
}
