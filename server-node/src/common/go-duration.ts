/**
 * The original implementation's `time.Duration.String` for the latency column of the access log, which
 * Gin formats with `%v` and therefore prints exactly this text.
 */

const NS_PER_MS = 1e6;
const NS_PER_US = 1e3;

function trimZeros(digits: string): string {
  return digits.replace(/0+$/, '');
}

/** Format a duration given in nanoseconds, matching the original implementation's unit selection and trimming. */
export function formatGoDuration(nanoseconds: number): string {
  const total = Math.trunc(nanoseconds);
  if (total === 0) return '0s';

  const sign = total < 0 ? '-' : '';
  const abs = Math.abs(total);
  const hours = Math.trunc(abs / 3.6e12);
  const minutes = Math.trunc((abs % 3.6e12) / 6e10);
  const seconds = Math.trunc((abs % 6e10) / 1e9);
  const rest = abs % 1e9;

  let out = sign;
  if (hours > 0) out += `${hours}h`;
  if (hours > 0 || minutes > 0) out += `${minutes}m`;

  if (rest === 0) {
    if (hours > 0 || minutes > 0 || seconds > 0) out += `${seconds}s`;
    return out;
  }
  if (hours > 0 || minutes > 0 || seconds > 0) {
    return `${out}${seconds}.${trimZeros(String(rest).padStart(9, '0'))}s`;
  }
  if (rest >= NS_PER_MS) {
    const frac = rest % NS_PER_MS;
    return `${sign}${Math.trunc(rest / NS_PER_MS)}${frac === 0 ? '' : `.${trimZeros(String(frac).padStart(6, '0'))}`}ms`;
  }
  if (rest >= NS_PER_US) {
    const frac = rest % NS_PER_US;
    return `${sign}${Math.trunc(rest / NS_PER_US)}${frac === 0 ? '' : `.${trimZeros(String(frac).padStart(3, '0'))}`}µs`;
  }
  return `${sign}${rest}ns`;
}
