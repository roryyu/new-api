/**
 * The two `time.Format` layouts the gateway's log lines use.
 *
 * Both run in the server's local zone, because an operator reads these stamps
 * against their own clock: `2006-01-02 - 15:04:05` prefixes every log line, and
 * `20060102150405` names the rotated file so the files sort in the order they
 * were written.
 */

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** `t.Format("2006-01-02 - 15:04:05")`. */
export function formatLogTime(now = new Date()): string {
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1, 2)}-${pad(now.getDate(), 2)}`;
  return `${date} - ${pad(now.getHours(), 2)}:${pad(now.getMinutes(), 2)}:${pad(now.getSeconds(), 2)}`;
}

/** `t.Format("20060102150405")`, the stamp of a rotated log file name. */
export function formatLogFileStamp(now = new Date()): string {
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1, 2)}${pad(now.getDate(), 2)}` +
    `${pad(now.getHours(), 2)}${pad(now.getMinutes(), 2)}${pad(now.getSeconds(), 2)}`
  );
}
