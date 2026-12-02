import { RelayError } from '../relay/errors';

export interface RelayRetryPolicy {
  times: number;
  statusRanges: Array<{ start: number; end: number }>;
}

const defaultStatusRanges: Array<{ start: number; end: number }> = [
  { start: 100, end: 199 },
  { start: 300, end: 399 },
  { start: 401, end: 407 },
  { start: 409, end: 499 },
  { start: 500, end: 503 },
  { start: 505, end: 523 },
  { start: 525, end: 599 },
];

export function parseRelayRetryPolicy(rows: Array<{ key: string; value: string }>): RelayRetryPolicy {
  const options = new Map(rows.map((row) => [row.key, row.value]));
  const rawTimes = options.get('RetryTimes') ?? '0';
  const times = Number(rawTimes);
  if (!/^[+-]?[0-9]+$/.test(rawTimes) || !Number.isSafeInteger(times) || times < 0) {
    throw new Error('invalid RetryTimes');
  }
  return {
    times,
    statusRanges: parseStatusRanges(
      options.get('AutomaticRetryStatusCodes') ?? defaultStatusRangesText(),
      'AutomaticRetryStatusCodes',
    ),
  };
}

export function shouldRetryRelayError(
  error: unknown,
  policy: RelayRetryPolicy,
  remaining: number,
  pinned: boolean,
): error is RelayError {
  if (!(error instanceof RelayError) || pinned || remaining <= 0) return false;
  if (error.code.startsWith('channel:')) return true;
  if ((!error.upstream && !error.retryable) || error.skipRetry) return false;
  if (error.code === 'bad_response_body' || error.status === 504 || error.status === 524) return false;
  if (error.status >= 200 && error.status < 300) return false;
  if (error.status < 100 || error.status > 599) return true;
  return policy.statusRanges.some((range) => error.status >= range.start && error.status <= range.end);
}

function defaultStatusRangesText(): string {
  return defaultStatusRanges.map((range) =>
    range.start === range.end ? String(range.start) : `${range.start}-${range.end}`,
  ).join(',');
}

export function parseStatusRanges(
  value: string,
  optionName: string,
): Array<{ start: number; end: number }> {
  if (value.trim() === '') return [];
  const ranges: Array<{ start: number; end: number }> = [];
  const invalid = () => new Error(`invalid ${optionName}`);
  for (const segment of value.replaceAll('，', ',').split(',')) {
    const token = segment.trim().replaceAll(' ', '');
    if (token === '') continue;
    const parts = token.split('-');
    if (parts.length > 2 || parts[0] === '' || parts[1] === '') throw invalid();
    const start = Number(parts[0]);
    const end = parts.length === 1 ? start : Number(parts[1]);
    if (
      !/^[+-]?[0-9]+$/.test(parts[0]) ||
      (parts.length === 2 && !/^[+-]?[0-9]+$/.test(parts[1]))
    ) {
      throw invalid();
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 100 || end > 599 || start > end) {
      throw invalid();
    }
    ranges.push({ start, end });
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}
