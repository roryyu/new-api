/**
 * Port of `common/env.go` and the environment part of `common/init.go`.
 *
 * Go treats an empty string as unset, and a value it cannot parse falls back to
 * the default with a `[SYS]` error line naming the variable. Both behaviors are
 * reproduced because operators set these through `.env`, Docker, and Kubernetes
 * alike, and a silently ignored typo is worse than a loud default.
 */

import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';

/** `strconv.Atoi` on a single field: base 10, optional sign, no spaces. */
function parseGoInt(raw: string): number {
  if (!/^[+-]?\d+$/.test(raw)) {
    throw new SyntaxError(`strconv.Atoi: parsing "${raw}": invalid syntax`);
  }
  return Number.parseInt(raw, 10);
}

/** `strconv.ParseBool` accepts exactly these spellings. */
function parseGoBool(raw: string): boolean {
  switch (raw) {
    case '1':
    case 't':
    case 'T':
    case 'TRUE':
    case 'true':
    case 'True':
      return true;
    case '0':
    case 'f':
    case 'F':
    case 'FALSE':
    case 'false':
    case 'False':
      return false;
    default:
      throw new SyntaxError(`strconv.ParseBool: parsing "${raw}": invalid syntax`);
  }
}

/** `common.GetEnvOrDefault`. */
export function envInt(name: string, defaultValue: number): number {
  if (name === '' || process.env[name] === '' || process.env[name] === undefined) return defaultValue;
  try {
    return parseGoInt(process.env[name] as string);
  } catch (err) {
    sysError(logText('failed to parse %s: %s, using default value: %d', name, (err as Error).message, defaultValue));
    return defaultValue;
  }
}

/** `strconv.Atoi` without the exception, for a validator that reports its own text. */
export function tryParseGoInt(raw: string): number | null {
  try {
    return parseGoInt(raw);
  } catch {
    return null;
  }
}

/** `common.GetEnvOrDefaultString`. */
export function envString(name: string, defaultValue: string): string {
  const value = process.env[name];
  if (name === '' || value === '' || value === undefined) return defaultValue;
  return value;
}

/** `common.GetEnvOrDefaultBool`. */
export function envBool(name: string, defaultValue: boolean): boolean {
  const value = process.env[name];
  if (name === '' || value === '' || value === undefined) return defaultValue;
  try {
    return parseGoBool(value);
  } catch (err) {
    sysError(logText('failed to parse %s: %s, using default value: %t', name, (err as Error).message, defaultValue));
    return defaultValue;
  }
}

/** `strconv.ParseBool` without the exception, for a caller that keeps its own value. */
export function tryParseGoBool(raw: string): boolean | null {
  try {
    return parseGoBool(raw);
  } catch {
    return null;
  }
}

/** A comma-separated list, trimmed of the spaces people write. */
export function envList(name: string, defaultValue: string[] = []): string[] {
  const value = process.env[name];
  if (value === undefined || value === '') return defaultValue;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** `os.LookupEnv` semantics: distinguish "set to false" from "not set at all". */
export function envIsSet(name: string): boolean {
  return process.env[name] !== undefined;
}
