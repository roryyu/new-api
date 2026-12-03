import { accessDenied, upstreamError } from '../relay/errors';
import { parseRelayRetryPolicy, shouldRetryRelayError } from './relay-retry';

describe('relay retry policy', () => {
  it('loads the default budget and status ranges', () => {
    expect(parseRelayRetryPolicy([])).toEqual({
      times: 0,
      // Mirrors the original implementation: the default option string is re-parsed through the range
      // parser, which sorts and merges touching ranges (409-499 + 500-503).
      statusRanges: [
        { start: 100, end: 199 },
        { start: 300, end: 399 },
        { start: 401, end: 407 },
        { start: 409, end: 503 },
        { start: 505, end: 523 },
        { start: 525, end: 599 },
      ],
    });
  });

  it('parses single codes, ranges, spaces, and Chinese commas', () => {
    expect(parseRelayRetryPolicy([
      { key: 'RetryTimes', value: '+2' },
      { key: 'AutomaticRetryStatusCodes', value: ' 418，500 - 503,429 ' },
    ])).toEqual({
      times: 2,
      statusRanges: [
        { start: 418, end: 418 },
        { start: 429, end: 429 },
        { start: 500, end: 503 },
      ],
    });
  });

  it.each(['', '-1', '1.5', '1e2', ' 2', '9007199254740992'])(
    'rejects invalid RetryTimes %j',
    (value) => {
      expect(() => parseRelayRetryPolicy([{ key: 'RetryTimes', value }])).toThrow('invalid RetryTimes');
    },
  );

  it.each(['99', '600', '500-400', '500-', '1e2', '500.0'])(
    'rejects invalid AutomaticRetryStatusCodes %j',
    (value) => {
      expect(() => parseRelayRetryPolicy([
        { key: 'AutomaticRetryStatusCodes', value },
      ])).toThrow('invalid AutomaticRetryStatusCodes');
    },
  );

  it('retries only upstream errors within the remaining budget', () => {
    const policy = parseRelayRetryPolicy([
      { key: 'RetryTimes', value: '1' },
      { key: 'AutomaticRetryStatusCodes', value: '403,500' },
    ]);
    expect(shouldRetryRelayError(upstreamError(500, 'failed'), policy, 1, false)).toBe(true);
    expect(shouldRetryRelayError(upstreamError(403, 'rejected'), policy, 1, false)).toBe(true);
    expect(shouldRetryRelayError(accessDenied('Insufficient quota', 'insufficient_quota'), policy, 1, false)).toBe(false);
    expect(shouldRetryRelayError(upstreamError(500, 'failed'), policy, 0, false)).toBe(false);
    expect(shouldRetryRelayError(upstreamError(500, 'failed'), policy, 1, true)).toBe(false);
  });

  it('always excludes successful, bad-body, timeout, and explicitly skipped errors', () => {
    const policy = parseRelayRetryPolicy([
      { key: 'AutomaticRetryStatusCodes', value: '200,502,504,524' },
    ]);
    expect(shouldRetryRelayError(upstreamError(200, 'ok'), policy, 1, false)).toBe(false);
    expect(shouldRetryRelayError(upstreamError(502, 'bad body', 'bad_response_body'), policy, 1, false)).toBe(false);
    expect(shouldRetryRelayError(upstreamError(504, 'timeout'), policy, 1, false)).toBe(false);
    expect(shouldRetryRelayError(upstreamError(524, 'timeout'), policy, 1, false)).toBe(false);
    expect(shouldRetryRelayError(upstreamError(500, 'skip', undefined, true), policy, 1, false)).toBe(false);
  });

  it('retries unrecognized upstream statuses', () => {
    const policy = parseRelayRetryPolicy([]);
    expect(shouldRetryRelayError(upstreamError(0, 'unknown'), policy, 1, false)).toBe(true);
    expect(shouldRetryRelayError(upstreamError(600, 'unknown'), policy, 1, false)).toBe(true);
  });
});
