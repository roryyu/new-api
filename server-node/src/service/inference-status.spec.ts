import { describe, expect, it } from '@jest/globals';

import { parseInferenceMetrics } from './inference-status';

describe('parseInferenceMetrics', () => {
  const VLLM_METRICS = [
    '# HELP vllm:num_requests_running Number of requests running',
    '# TYPE vllm:num_requests_running gauge',
    'vllm:num_requests_running 3',
    '# HELP vllm:e2e_request_latency_seconds histogram',
    '# TYPE vllm:e2e_request_latency_seconds histogram',
    'vllm:e2e_request_latency_seconds_bucket{le="0.1"} 1',
    'vllm:e2e_request_latency_seconds_sum 0.42',
    'vllm:e2e_request_latency_seconds_count 2',
    '# TYPE process_start_time_seconds gauge',
    'process_start_time_seconds 1700000000',
    '# TYPE other_family_total counter',
    'other_family_total 99',
    '',
  ].join('\n');

  it('keeps prefixed families and process_start_time_seconds, drops the rest', () => {
    expect(parseInferenceMetrics(VLLM_METRICS, 'vllm:')).toEqual([
      { name: 'vllm:num_requests_running', labels: {}, value: 3 },
      { name: 'vllm:e2e_request_latency_seconds_sum', labels: {}, value: 0.42 },
      { name: 'vllm:e2e_request_latency_seconds_count', labels: {}, value: 2 },
      { name: 'process_start_time_seconds', labels: {}, value: 1700000000 },
    ]);
  });

  it('matches the sglang prefix only', () => {
    expect(parseInferenceMetrics(VLLM_METRICS, 'sglang:')).toEqual([
      { name: 'process_start_time_seconds', labels: {}, value: 1700000000 },
    ]);
  });

  it('drops non-finite and negative samples', () => {
    const raw = [
      'vllm:bad_nan NaN',
      'vllm:bad_pinf +Inf',
      'vllm:bad_ninf -Inf',
      'vllm:bad_negative -1.5',
      'vllm:good 1.5e2',
    ].join('\n');
    expect(parseInferenceMetrics(raw, 'vllm:')).toEqual([{ name: 'vllm:good', labels: {}, value: 150 }]);
  });

  it('parses labels with escapes', () => {
    const raw = 'vllm:cached_tokens{model="qwen",block="\\\"quoted\\\""} 7';
    expect(parseInferenceMetrics(raw, 'vllm:')).toEqual([
      { name: 'vllm:cached_tokens', labels: { model: 'qwen', block: '"quoted"' }, value: 7 },
    ]);
  });

  it('parses newline escapes in label values', () => {
    const raw = 'vllm:multi{note="a\\nb\\\\c"} 1';
    expect(parseInferenceMetrics(raw, 'vllm:')).toEqual([
      { name: 'vllm:multi', labels: { note: 'a\nb\\c' }, value: 1 },
    ]);
  });

  it('tolerates a trailing timestamp field', () => {
    expect(parseInferenceMetrics('vllm:stamped 5 1700000000123', 'vllm:')).toEqual([
      { name: 'vllm:stamped', labels: {}, value: 5 },
    ]);
  });

  it('rejects malformed exposition', () => {
    for (const raw of [
      '# COMMENT not a directive',
      'vllm:broken{le="0.1" 1',
      'vllm:broken{1="x"} 1',
      'vllm:broken{m="x} 1',
      'vllm:broken',
      'vllm:broken abc',
      'vllm:broken 0x10',
      '1bad_name 1',
    ]) {
      expect(() => parseInferenceMetrics(raw, 'vllm:')).toThrow();
    }
  });

  it('returns an empty list for exposition without matches', () => {
    expect(parseInferenceMetrics('# TYPE foo gauge\nfoo 1', 'vllm:')).toEqual([]);
  });
});
