/**
 * `relaykit/dto/ratio_sync.go` — the upstream-ratio synchronisation console.
 *
 * A difference item compares the local value against each channel's value, and
 * `upstreams` holds a concrete value, the string `"same"`, or nothing at all,
 * which is why it is `unknown` rather than a number.
 *
 * The tables below reproduce each struct's tags for `marshalDto`, because these
 * are what the console POSTs and reads back: an `id` of 0 must not be sent as
 * though it identified a channel (`go:4`), and an empty `error` must not appear
 * on a passing test (`go:20`).
 */

import { marshalDto, type DtoField } from './marshal';

/** `dto.UpstreamDTO` — Go requires `name` and `base_url` on input. */
export interface UpstreamDto {
  id?: number;
  name: string;
  baseUrl: string;
  endpoint: string;
}

const UPSTREAM_DTO_FIELDS: readonly DtoField[] = [
  // `int` with omitempty (go:4): a zero id is indistinguishable from no id.
  { key: 'id', field: 'id', omit: 'zero' },
  { key: 'name', field: 'name', omit: 'value' },
  { key: 'base_url', field: 'baseUrl', omit: 'value' },
  { key: 'endpoint', field: 'endpoint', omit: 'value' },
];

/** `dto.UpstreamRequest`. */
export interface UpstreamRequest {
  channelIds: number[];
  upstreams: UpstreamDto[];
  timeout: number;
}

const UPSTREAM_REQUEST_FIELDS: readonly DtoField[] = [
  // `[]int64` with no omitempty (go:11): absent marshals as null, never dropped.
  { key: 'channel_ids', field: 'channelIds', omit: 'list' },
  { key: 'upstreams', field: 'upstreams', omit: 'list', dto: UPSTREAM_DTO_FIELDS },
  { key: 'timeout', field: 'timeout', omit: 'value' },
];

/** `dto.TestResult`. */
export interface UpstreamTestResult {
  name: string;
  status: string;
  error?: string;
}

const TEST_RESULT_FIELDS: readonly DtoField[] = [
  { key: 'name', field: 'name', omit: 'value' },
  { key: 'status', field: 'status', omit: 'value' },
  // `string` with omitempty (go:20): a successful test reports no error key at all.
  { key: 'error', field: 'error', omit: 'zero' },
];

/** `dto.DifferenceItem`. */
export interface DifferenceItem {
  /** The local value, which may be absent. */
  current: unknown;
  /** A concrete value, the string `'same'`, or absent, per channel. */
  upstreams: Record<string, unknown>;
  confidence: Record<string, boolean>;
}

// All three are `any`/map without omitempty (go:27-31), so each key is always
// written: a model the gateway has no price for still appears with `current: null`.
const DIFFERENCE_ITEM_FIELDS: readonly DtoField[] = [
  { key: 'current', field: 'current', omit: 'required' },
  { key: 'upstreams', field: 'upstreams', omit: 'required' },
  { key: 'confidence', field: 'confidence', omit: 'required' },
];

/** `dto.SyncableChannel`. */
export interface SyncableChannel {
  id: number;
  name: string;
  baseUrl: string;
  status: number;
  type: number;
}

const SYNCABLE_CHANNEL_FIELDS: readonly DtoField[] = [
  { key: 'id', field: 'id', omit: 'value' },
  { key: 'name', field: 'name', omit: 'value' },
  { key: 'base_url', field: 'baseUrl', omit: 'value' },
  { key: 'status', field: 'status', omit: 'value' },
  { key: 'type', field: 'type', omit: 'value' },
];

/** The one entry of the POSTed upstream list (`controller/ratio_sync.go:251-256`). */
export function marshalUpstreamDto(upstream: UpstreamDto): Record<string, unknown> {
  return marshalDto(UPSTREAM_DTO_FIELDS, upstream as unknown as Record<string, unknown>);
}

/** The body the console sends to fetch upstream ratios (`controller/ratio_sync.go:213`). */
export function marshalUpstreamRequest(request: UpstreamRequest): Record<string, unknown> {
  return marshalDto(UPSTREAM_REQUEST_FIELDS, request as unknown as Record<string, unknown>);
}

/** One row of the connectivity report (`controller/ratio_sync.go:586-593`). */
export function marshalTestResult(result: UpstreamTestResult): Record<string, unknown> {
  return marshalDto(TEST_RESULT_FIELDS, result as unknown as Record<string, unknown>);
}

/** One model-and-ratio pair where an upstream disagrees with the local price (`controller/ratio_sync.go:791-795`). */
export function marshalDifferenceItem(item: DifferenceItem): Record<string, unknown> {
  return marshalDto(DIFFERENCE_ITEM_FIELDS, item as unknown as Record<string, unknown>);
}

/** One channel the operator may sync prices to (`controller/ratio_sync.go:1144-1160`). */
export function marshalSyncableChannel(channel: SyncableChannel): Record<string, unknown> {
  return marshalDto(SYNCABLE_CHANNEL_FIELDS, channel as unknown as Record<string, unknown>);
}
