/**
 * `relaykit/dto/ratio_sync.go` — the JSON the upstream-ratio console exchanges.
 *
 * The tag differences are what an operator sees, so each case pins a rule that
 * changes the wire:
 *
 * - `UpstreamDTO.id` is an `int` with `omitempty` (go:4), so a channel-derived
 *   entry and a hand-typed one differ only when an id really exists; a preset
 *   entry with no id sends no `id` key rather than `"id": 0`.
 * - `TestResult.error` has `omitempty` (go:20): `controller/ratio_sync.go:586-593`
 *   writes it only on the failure branch.
 * - `DifferenceItem`'s three fields carry no `omitempty` (go:27-31), so a model
 *   the gateway has no local price for still reports `"current": null`, which is
 *   how the console tells "unset locally" apart from "set to zero".
 * - `UpstreamRequest.channel_ids`/`upstreams` are slices without `omitempty`
 *   (go:11-12), so an absent list marshals as `null` instead of vanishing.
 */

import {
  marshalDifferenceItem,
  marshalSyncableChannel,
  marshalTestResult,
  marshalUpstreamDto,
  marshalUpstreamRequest,
  type DifferenceItem,
  type SyncableChannel,
  type UpstreamDto,
  type UpstreamRequest,
  type UpstreamTestResult,
} from './ratio-sync';

describe('an upstream entry the console posts', () => {
  // controller/ratio_sync.go:251-256 builds these from a channel row; :1144-1160
  // appends the two presets, whose entries have no channel id.
  it.each([
    {
      name: 'a channel upstream keeps its id',
      upstream: { id: 7, name: 'Expressions', baseUrl: 'https://u.example', endpoint: '/ratio_config' } satisfies UpstreamDto,
      expected: { id: 7, name: 'Expressions', base_url: 'https://u.example', endpoint: '/ratio_config' },
    },
    {
      name: 'a preset upstream omits a zero id',
      upstream: { id: 0, name: '官方倍率预设', baseUrl: 'https://basellm.github.io', endpoint: '' } satisfies UpstreamDto,
      expected: { name: '官方倍率预设', base_url: 'https://basellm.github.io', endpoint: '' },
    },
    {
      name: 'an upstream built from a channel row sends an empty endpoint',
      upstream: { name: 'Legacy', baseUrl: 'https://u.example', endpoint: '' } satisfies UpstreamDto,
      expected: { name: 'Legacy', base_url: 'https://u.example', endpoint: '' },
    },
  ])('$name', ({ upstream, expected }) => {
    expect(marshalUpstreamDto(upstream)).toEqual(expected);
  });
});

describe('the fetch-upstream-ratios request body', () => {
  it('writes both slice keys even when the console sent neither list', () => {
    const request = { timeout: 10 } as UpstreamRequest;
    expect(marshalUpstreamRequest(request)).toEqual({
      channel_ids: null,
      upstreams: null,
      timeout: 10,
    });
  });

  it('marshals each nested upstream with its own tags', () => {
    const request: UpstreamRequest = {
      channelIds: [1, 2],
      upstreams: [{ id: 1, name: 'A', baseUrl: 'https://a.example', endpoint: '' }],
      timeout: 0,
    };
    expect(marshalUpstreamRequest(request)).toEqual({
      channel_ids: [1, 2],
      upstreams: [{ id: 1, name: 'A', base_url: 'https://a.example', endpoint: '' }],
      timeout: 0,
    });
  });
});

describe('an upstream connectivity test result', () => {
  it.each([
    {
      name: 'a passing channel reports no error key',
      result: { name: 'Expressions(1)', status: 'success' } satisfies UpstreamTestResult,
      expected: { name: 'Expressions(1)', status: 'success' },
    },
    {
      name: 'a failing channel reports why',
      result: { name: 'Legacy(2)', status: 'error', error: 'context deadline exceeded' } satisfies UpstreamTestResult,
      expected: { name: 'Legacy(2)', status: 'error', error: 'context deadline exceeded' },
    },
  ])('$name', ({ result, expected }) => {
    expect(marshalTestResult(result)).toEqual(expected);
  });
});

describe('a price difference between the gateway and its upstreams', () => {
  // controller/ratio_sync.go:791-795: Current is the local value, which may be nil
  // when the gateway has no price for the model at all.
  it('keeps current as null for a model the gateway has not priced', () => {
    const item: DifferenceItem = {
      current: null,
      upstreams: { 'Expressions(1)': 2.5 },
      confidence: { 'Expressions(1)': true },
    };
    expect(marshalDifferenceItem(item)).toEqual({
      current: null,
      upstreams: { 'Expressions(1)': 2.5 },
      confidence: { 'Expressions(1)': true },
    });
  });

  it('reports an agreeing channel as the string same', () => {
    const item: DifferenceItem = {
      current: 1,
      upstreams: { 'Expressions(1)': 'same', 'Legacy(2)': 4 },
      confidence: { 'Expressions(1)': true, 'Legacy(2)': false },
    };
    expect(marshalDifferenceItem(item)).toEqual({
      current: 1,
      upstreams: { 'Expressions(1)': 'same', 'Legacy(2)': 4 },
      confidence: { 'Expressions(1)': true, 'Legacy(2)': false },
    });
  });
});

describe('a channel the operator can sync prices to', () => {
  it('writes every field, including a zero status and type', () => {
    const channel: SyncableChannel = { id: 3, name: 'New API', baseUrl: 'https://n.example', status: 0, type: 1 };
    expect(marshalSyncableChannel(channel)).toEqual({
      id: 3,
      name: 'New API',
      base_url: 'https://n.example',
      status: 0,
      type: 1,
    });
  });
});
