/**
 * `pkg/ionet` — the io.net CaaS client the model-deployment console
 * talks through — together with the `model_deployment.ionet.*` option keys the
 * The original implementation controller reads out of `common.OptionMap`.
 *
 * The request/response shapes, endpoint paths, error-wrap prefixes and the
 * 30-second timeout are the original implementation's, because the shipped console is written against
 * them. Two porting notes:
 *
 * - the original implementation's client re-marshals decoded structs, so the JSON a request carries
 *   depends on each field's `omitempty` tag and on nil-versus-empty
 *   slices/maps. The request builders below reproduce that field presence.
 * - Upstream timestamps that omit a timezone are normalised to UTC by
 * for the detail/containers endpoints, while the
 *   deployments list endpoint uses the strict decoder and fails on them; both
 *   behaviours are kept.
 */

import { Injectable } from '@nestjs/common';

import { marshal, unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { globalConfig, formatGoFloat, type ConfigSchema } from '../setting/config/config-manager';
import { protectedFetch, type OutboundRequest, type OutboundResponse } from './outbound-http';

export const modelDeploymentEnabledOptionKey = 'model_deployment.ionet.enabled';
export const modelDeploymentApiKeyOptionKey = 'model_deployment.ionet.api_key';

/** The live settings the option rows write; the original implementation reads the same keys from OptionMap. */
export interface ModelDeploymentSettings {
  ionetEnabled: boolean;
  ionetApiKey: string;
}

const modelDeploymentSettings: ModelDeploymentSettings = {
  ionetEnabled: false,
  ionetApiKey: '',
};

const modelDeploymentSchema = {
  ionetEnabled: { key: 'ionet.enabled', kind: 'bool' },
  ionetApiKey: { key: 'ionet.api_key', kind: 'string' },
} as const satisfies ConfigSchema<ModelDeploymentSettings>;

globalConfig.register('model_deployment', modelDeploymentSettings, modelDeploymentSchema);

/** `ionet.DefaultEnterpriseBaseURL`. */
const ENTERPRISE_BASE_URL = 'https://api.io.solutions/enterprise/v1/io-cloud/caas';
/** `ionet.DefaultBaseURL` — the locations and container-logs endpoints. */
const PUBLIC_BASE_URL = 'https://api.io.solutions/v1/io-cloud/caas';
/** `ionet.DefaultTimeout`. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** What the original implementation's zero `time.Time` answers to `.Unix`. */
export const GO_ZERO_TIME_UNIX = -62135596800;

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

function wrapped(prefix: string, error: unknown): Error {
  return new Error(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
}

function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function asArrayOrNull(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asFloat(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function asInt(value: unknown): number {
  return Math.trunc(asFloat(value));
}

function asStringSlice(value: unknown): string[] | null {
  const items = asArrayOrNull(value);
  return items === null ? null : items.map(asString);
}

function asIntSlice(value: unknown): number[] | null {
  const items = asArrayOrNull(value);
  return items === null ? null : items.map(asInt);
}

function asStringMap(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item;
  }
  return out;
}

function asRawMap(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function decodeBody(text: string): unknown {
  try {
    return unmarshal(text);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/** A body that the original implementation unmarshals directly into a struct; `null` decodes to zero. */
function decodeDirect(text: string): Record<string, unknown> {
  const parsed = decodeBody(text);
  if (parsed === null) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('unexpected response shape');
  return parsed as Record<string, unknown>;
}

/** `decodeData` — the `{"data": …}` wrapper; a missing or null data is the original implementation's zero value. */
function decodeDataBody(text: string): { data: unknown } {
  const parsed = decodeBody(text);
  if (parsed === null) return { data: undefined };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('unexpected response shape');
  return { data: (parsed as Record<string, unknown>)['data'] };
}

const RFC3339_WITH_ZONE = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2}:\d{2})(\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})$/;
const RFC3339_NO_ZONE = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2}:\d{2})(\.\d{1,9})?$/;

/**
 * An upstream timestamp as Unix seconds. `flexible` reproduces
 * `normalizeTimeString`: a timezone-less timestamp counts as UTC, which only
 * the detail and container decoders accept. Missing JSON decodes to the original implementation's zero
 * time, signalled as `null`.
 */
export function parseUpstreamTime(value: unknown, flexible: boolean): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('timestamp is not a string');
  const trimmed = value.trim();
  if (trimmed === '') throw new Error('timestamp is empty');
  const zoned = RFC3339_WITH_ZONE.exec(trimmed);
  if (zoned) {
    const milliseconds = Date.parse(`${zoned[1]}T${zoned[2]}${zoned[3] ?? ''}${zoned[4].toUpperCase()}`);
    if (Number.isNaN(milliseconds)) throw new Error(`cannot parse timestamp ${trimmed}`);
    return Math.floor(milliseconds / 1000);
  }
  if (flexible) {
    const zoneless = RFC3339_NO_ZONE.exec(trimmed);
    if (zoneless) {
      const milliseconds = Date.parse(`${zoneless[1]}T${zoneless[2]}${zoneless[3] ?? ''}Z`);
      if (!Number.isNaN(milliseconds)) return Math.floor(milliseconds / 1000);
    }
  }
  throw new Error(`cannot parse timestamp ${trimmed}`);
}

function formatRFC3339(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * `goQueryEscape` — `url.QueryEscape`: unreserved ASCII passes through, a
 * space becomes `+`, everything else percent-escaped uppercase over UTF-8.
 */
function goQueryEscape(text: string): string {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    const character = String.fromCharCode(byte);
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x2d ||
      byte === 0x5f ||
      byte === 0x2e ||
      byte === 0x7e
    ) {
      out += character;
    } else if (byte === 0x20) {
      out += '+';
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

/** `buildQueryParams` — `url.Values.Encode` over the original implementation's typed switch. */
function buildQueryParams(params: Record<string, unknown>): string {
  const values: Array<[string, string]> = [];
  for (const key of Object.keys(params)) {
    const value = params[key];
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') {
      if (value !== '') values.push([key, value]);
      continue;
    }
    if (typeof value === 'number') {
      if (value !== 0) values.push([key, formatGoFloat(value)]);
      continue;
    }
    if (typeof value === 'boolean') {
      values.push([key, value ? 'true' : 'false']);
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length > 0) values.push([key, marshal(value)]);
      continue;
    }
    values.push([key, String(value)]);
  }
  if (values.length === 0) return '';
  values.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return '?' + values.map(([key, value]) => `${goQueryEscape(key)}=${goQueryEscape(value)}`).join('&');
}

/** The decoded `ionet.Deployment` list item, with the original implementation's zero values for missing fields. */
export interface IonetDeployment {
  id: string;
  status: string;
  name: string;
  completedPercent: number;
  hardwareQuantity: number;
  brandName: string;
  hardwareName: string;
  computeMinutesServed: number;
  computeMinutesRemaining: number;
  /** Unix seconds, or `null` for the original implementation's zero `CreatedAt`. */
  createdAtUnix: number | null;
}

export interface IonetDeploymentLocation {
  id: number;
  iso2: string;
  name: string;
}

export interface IonetDeploymentDetail {
  id: string;
  status: string;
  createdAtUnix: number | null;
  amountPaid: number;
  completedPercent: number;
  totalGpus: number;
  gpusPerContainer: number;
  totalContainers: number;
  hardwareName: string;
  hardwareId: number;
  locations: IonetDeploymentLocation[] | null;
  brandName: string;
  computeMinutesServed: number;
  computeMinutesRemaining: number;
  containerConfig: {
    entrypoint: string[] | null;
    envVariables: Record<string, unknown> | null;
    trafficPort: number;
    imageUrl: string;
  };
}

export interface IonetContainerEvent {
  timeUnix: number | null;
  message: string;
}

export interface IonetContainer {
  deviceId: string;
  containerId: string;
  hardware: string;
  brandName: string;
  createdAtUnix: number | null;
  uptimePercent: number;
  gpusPerContainer: number;
  status: string;
  containerEvents: IonetContainerEvent[] | null;
  publicUrl: string;
}

export interface IonetHardwareType {
  id: number;
  name: string;
  maxGpus: number;
  available: boolean;
  brandName: string;
  availableCount: number;
}

export interface IonetLocation {
  id: number;
  name: string;
  iso2: string;
  region: string;
  country: string;
  latitude: number;
  longitude: number;
  available: number;
  description: string;
}

export interface IonetAvailableReplica {
  locationId: number;
  locationName: string;
  hardwareId: number;
  hardwareName: string;
  availableCount: number;
  maxGpus: number;
}

export interface IonetMaxGPUsResponse {
  hardware: Array<{
    maxGpusPerContainer: number;
    available: number;
    hardwareId: number;
    hardwareName: string;
    brandName: string;
  }>;
  total: number;
}

export interface IonetPriceEstimation {
  estimatedCost: number;
  currency: string;
  estimationValid: boolean;
  priceBreakdown: {
    computeCost: number;
    totalCost: number;
    hourlyRate: number;
  };
}

/** `ionet.DeploymentRequest` as the console binds it. */
export interface IonetDeploymentRequestBody {
  resourcePrivateName: string;
  durationHours: number;
  gpusPerContainer: number;
  hardwareId: number;
  locationIds: number[] | null;
  containerConfig: {
    replicaCount: number;
    envVariables: Record<string, string> | null;
    secretEnvVariables: Record<string, string> | null;
    entrypoint: string[] | null;
    trafficPort: number;
    args: string[] | null;
  };
  registryConfig: {
    imageUrl: string;
    registryUsername: string;
    registrySecret: string;
  };
}

/** `ionet.UpdateDeploymentRequest`; `trafficPort: null` is the original implementation's nil `*int`. */
export interface IonetUpdateDeploymentRequestBody {
  envVariables: Record<string, string> | null;
  secretEnvVariables: Record<string, string> | null;
  entrypoint: string[] | null;
  trafficPort: number | null;
  imageUrl: string;
  registryUsername: string;
  registrySecret: string;
  args: string[] | null;
  command: string;
}

/** `ionet.PriceEstimationRequest`. */
export interface IonetPriceEstimationRequestBody {
  locationIds: number[] | null;
  hardwareId: number;
  gpusPerContainer: number;
  durationHours: number;
  replicaCount: number;
  currency: string;
  durationType: string;
  durationQty: number;
  hardwareQty: number;
}

export function parseDeploymentRequestBody(body: unknown): IonetDeploymentRequestBody {
  const obj = asObject(body);
  const containerConfig = asObject(obj['container_config']);
  const registryConfig = asObject(obj['registry_config']);
  return {
    resourcePrivateName: asString(obj['resource_private_name']),
    durationHours: asInt(obj['duration_hours']),
    gpusPerContainer: asInt(obj['gpus_per_container']),
    hardwareId: asInt(obj['hardware_id']),
    locationIds: asIntSlice(obj['location_ids']),
    containerConfig: {
      replicaCount: asInt(containerConfig['replica_count']),
      envVariables: asStringMap(containerConfig['env_variables']),
      secretEnvVariables: asStringMap(containerConfig['secret_env_variables']),
      entrypoint: asStringSlice(containerConfig['entrypoint']),
      trafficPort: asInt(containerConfig['traffic_port']),
      args: asStringSlice(containerConfig['args']),
    },
    registryConfig: {
      imageUrl: asString(registryConfig['image_url']),
      registryUsername: asString(registryConfig['registry_username']),
      registrySecret: asString(registryConfig['registry_secret']),
    },
  };
}

export function parseUpdateDeploymentRequestBody(body: unknown): IonetUpdateDeploymentRequestBody {
  const obj = asObject(body);
  let trafficPort: number | null = null;
  if (obj['traffic_port'] !== undefined && obj['traffic_port'] !== null) {
    trafficPort = asInt(obj['traffic_port']);
  }
  return {
    envVariables: asStringMap(obj['env_variables']),
    secretEnvVariables: asStringMap(obj['secret_env_variables']),
    entrypoint: asStringSlice(obj['entrypoint']),
    trafficPort,
    imageUrl: asString(obj['image_url']),
    registryUsername: asString(obj['registry_username']),
    registrySecret: asString(obj['registry_secret']),
    args: asStringSlice(obj['args']),
    command: asString(obj['command']),
  };
}

export function parsePriceEstimationRequestBody(body: unknown): IonetPriceEstimationRequestBody {
  const obj = asObject(body);
  return {
    locationIds: asIntSlice(obj['location_ids']),
    hardwareId: asInt(obj['hardware_id']),
    gpusPerContainer: asInt(obj['gpus_per_container']),
    durationHours: asInt(obj['duration_hours']),
    replicaCount: asInt(obj['replica_count']),
    currency: asString(obj['currency']),
    durationType: asString(obj['duration_type']),
    durationQty: asInt(obj['duration_qty']),
    hardwareQty: asInt(obj['hardware_qty']),
  };
}

/** `ionet.ExtendDurationRequest` — only `duration_hours` survives the bind. */
export function parseExtendDurationRequestBody(body: unknown): number {
  const obj = asObject(body);
  return asInt(obj['duration_hours']);
}

function parseDeployment(value: unknown): IonetDeployment {
  const obj = asObject(value);
  return {
    id: asString(obj['id']),
    status: asString(obj['status']),
    name: asString(obj['name']),
    completedPercent: asFloat(obj['completed_percent']),
    hardwareQuantity: asInt(obj['hardware_quantity']),
    brandName: asString(obj['brand_name']),
    hardwareName: asString(obj['hardware_name']),
    computeMinutesServed: asInt(obj['compute_minutes_served']),
    computeMinutesRemaining: asInt(obj['compute_minutes_remaining']),
    createdAtUnix: parseUpstreamTime(obj['created_at'], false),
  };
}

function parseDeploymentDetail(value: unknown): IonetDeploymentDetail {
  const obj = asObject(value);
  const containerConfig = asObject(obj['container_config']);
  const rawLocations = asArrayOrNull(obj['locations']);
  return {
    id: asString(obj['id']),
    status: asString(obj['status']),
    createdAtUnix: parseUpstreamTime(obj['created_at'], true),
    amountPaid: asFloat(obj['amount_paid']),
    completedPercent: asFloat(obj['completed_percent']),
    totalGpus: asInt(obj['total_gpus']),
    gpusPerContainer: asInt(obj['gpus_per_container']),
    totalContainers: asInt(obj['total_containers']),
    hardwareName: asString(obj['hardware_name']),
    hardwareId: asInt(obj['hardware_id']),
    locations:
      rawLocations === null
        ? null
        : rawLocations.map((item) => {
            const location = asObject(item);
            return { id: asInt(location['id']), iso2: asString(location['iso2']), name: asString(location['name']) };
          }),
    brandName: asString(obj['brand_name']),
    computeMinutesServed: asInt(obj['compute_minutes_served']),
    computeMinutesRemaining: asInt(obj['compute_minutes_remaining']),
    containerConfig: {
      entrypoint: asStringSlice(containerConfig['entrypoint']),
      envVariables: asRawMap(containerConfig['env_variables']),
      trafficPort: asInt(containerConfig['traffic_port']),
      imageUrl: asString(containerConfig['image_url']),
    },
  };
}

function parseContainer(value: unknown): IonetContainer {
  const obj = asObject(value);
  const rawEvents = asArrayOrNull(obj['container_events']);
  return {
    deviceId: asString(obj['device_id']),
    containerId: asString(obj['container_id']),
    hardware: asString(obj['hardware']),
    brandName: asString(obj['brand_name']),
    createdAtUnix: parseUpstreamTime(obj['created_at'], true),
    uptimePercent: asInt(obj['uptime_percent']),
    gpusPerContainer: asInt(obj['gpus_per_container']),
    status: asString(obj['status']),
    containerEvents:
      rawEvents === null
        ? null
        : rawEvents.map((item) => {
            const event = asObject(item);
            return { timeUnix: parseUpstreamTime(event['time'], true), message: asString(event['message']) };
          }),
    publicUrl: asString(obj['public_url']),
  };
}

/** `ionet.GetLogsOptions` with the timestamps already normalised to Unix seconds. */
export interface IonetLogsOptions {
  level: string;
  stream: string;
  limit: number;
  cursor: string;
  follow: boolean;
  startTime: number | null;
  endTime: number | null;
}

async function ionetRequest(
  apiKey: string,
  baseUrl: string,
  method: HttpMethod,
  endpoint: string,
  body?: unknown,
): Promise<string> {
  let response: OutboundResponse;
  try {
    response = await protectedFetch({
      // The outbound layer's method union only names GET and POST, but its
      // node:http transport forwards every verb; the io.net client needs
      // PATCH, PUT and DELETE.
      method: method as OutboundRequest['method'],
      url: baseUrl + endpoint,
      headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : Buffer.from(marshal(body), 'utf8'),
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  } catch (error) {
    throw wrapped('request failed', error);
  }
  if (response.status >= 400) {
    const bodyText = response.body.toString('utf8');
    const fallback = `API request failed with status ${response.status}`;
    if (bodyText !== '') {
      // The original implementation first tries the `{"detail": "message"}` error format and falls back
      // to using the raw body as the details.
      let detail = '';
      try {
        const parsed = decodeBody(bodyText);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rawDetail = (parsed as Record<string, unknown>)['detail'];
          if (typeof rawDetail === 'string') detail = rawDetail;
        }
      } catch {
        // fall through to the raw-body details
      }
      if (detail !== '') throw new Error(detail);
      throw new Error(`${fallback}: ${bodyText}`);
    }
    throw new Error(fallback);
  }
  return response.body.toString('utf8');
}

@Injectable()
export class DeploymentService {
  constructor(private readonly database: DatabaseService) {}

  /**
   * The two `model_deployment.ionet.*` option rows, applied to the registered
   * settings. The original implementation reads them out of OptionMap, which survives a database fault,
   * so a failed read keeps the last known values instead of failing the request.
   */
  async getSettings(): Promise<ModelDeploymentSettings> {
    try {
      const rows = await this.database.main.option.findMany({
        where: { key: { in: [modelDeploymentEnabledOptionKey, modelDeploymentApiKeyOptionKey] } },
        select: { key: true, value: true },
      });
      globalConfig.loadFromDb(Object.fromEntries(rows.map((row) => [row.key, row.value])));
    } catch {
      // keep the previously loaded values
    }
    return modelDeploymentSettings;
  }

  async getMaxGPUsPerContainer(apiKey: string): Promise<IonetMaxGPUsResponse> {
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'GET', '/hardware/max-gpus-per-container');
    } catch (error) {
      throw wrapped('failed to get max GPUs per container', error);
    }
    try {
      const { data } = decodeDataBody(text);
      const obj = asObject(data);
      const rawHardware = asArrayOrNull(obj['hardware']);
      return {
        hardware:
          rawHardware === null
            ? []
            : rawHardware.map((item) => {
                const hw = asObject(item);
                return {
                  maxGpusPerContainer: asInt(hw['max_gpus_per_container']),
                  available: asInt(hw['available']),
                  hardwareId: asInt(hw['hardware_id']),
                  hardwareName: asString(hw['hardware_name']),
                  brandName: asString(hw['brand_name']),
                };
              }),
        total: asInt(obj['total']),
      };
    } catch (error) {
      throw wrapped('failed to parse max GPU response', error);
    }
  }

  /** `ListHardwareTypes` — the max-GPUs endpoint re-labelled as hardware types. */
  async listHardwareTypes(apiKey: string): Promise<{ hardwareTypes: IonetHardwareType[]; totalAvailable: number }> {
    let maxGPUResponse: IonetMaxGPUsResponse;
    try {
      maxGPUResponse = await this.getMaxGPUsPerContainer(apiKey);
    } catch (error) {
      throw wrapped('failed to list hardware types', error);
    }
    const hardwareTypes = maxGPUResponse.hardware.map((hw) => {
      let name = hw.hardwareName.trim();
      if (name === '') name = `Hardware ${hw.hardwareId}`;
      return {
        id: hw.hardwareId,
        name,
        maxGpus: hw.maxGpusPerContainer,
        available: hw.available > 0,
        brandName: hw.brandName.trim(),
        availableCount: hw.available,
      };
    });
    let totalAvailable = maxGPUResponse.total;
    if (totalAvailable === 0) {
      totalAvailable = maxGPUResponse.hardware.reduce((sum, hw) => sum + hw.available, 0);
    }
    return { hardwareTypes, totalAvailable };
  }

  async listLocations(apiKey: string): Promise<{ locations: IonetLocation[]; total: number }> {
    let text: string;
    try {
      text = await ionetRequest(apiKey, PUBLIC_BASE_URL, 'GET', '/locations');
    } catch (error) {
      throw wrapped('failed to list locations', error);
    }
    try {
      const { data } = decodeDataBody(text);
      const obj = asObject(data);
      const rawLocations = asArrayOrNull(obj['locations']);
      const locations = (rawLocations ?? []).map((item) => {
        const location = asObject(item);
        return {
          id: asInt(location['id']),
          name: asString(location['name']),
          iso2: asString(location['iso2']).trim().toUpperCase(),
          region: asString(location['region']),
          country: asString(location['country']),
          latitude: asFloat(location['latitude']),
          longitude: asFloat(location['longitude']),
          available: asInt(location['available']),
          description: asString(location['description']),
        };
      });
      let total = asInt(obj['total']);
      if (total === 0) total = locations.reduce((sum, location) => sum + location.available, 0);
      return { locations, total };
    } catch (error) {
      throw wrapped('failed to parse locations response', error);
    }
  }

  async listDeployments(
    apiKey: string,
    opts: { status: string; page: number; pageSize: number },
  ): Promise<{ deployments: IonetDeployment[]; total: number }> {
    const endpoint =
      '/deployments' +
      buildQueryParams({
        status: opts.status,
        location_id: 0,
        page: opts.page,
        page_size: opts.pageSize,
        sort_by: 'created_at',
        sort_order: 'desc',
      });
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'GET', endpoint);
    } catch (error) {
      throw wrapped('failed to list deployments', error);
    }
    try {
      const { data } = decodeDataBody(text);
      const obj = asObject(data);
      const rawDeployments = asArrayOrNull(obj['deployments']);
      return {
        deployments: rawDeployments === null ? [] : rawDeployments.map(parseDeployment),
        total: asInt(obj['total']),
      };
    } catch (error) {
      throw wrapped('failed to parse deployments list', error);
    }
  }

  async getDeployment(apiKey: string, deploymentId: string): Promise<IonetDeploymentDetail> {
    if (deploymentId === '') throw new Error('deployment ID cannot be empty');
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'GET', `/deployment/${deploymentId}`);
    } catch (error) {
      throw wrapped('failed to get deployment details', error);
    }
    try {
      const { data } = decodeDataBody(text);
      return parseDeploymentDetail(data);
    } catch (error) {
      throw wrapped('failed to parse deployment details', error);
    }
  }

  async deployContainer(
    apiKey: string,
    req: IonetDeploymentRequestBody,
  ): Promise<{ deploymentId: string; status: string }> {
    if (req.resourcePrivateName === '') throw new Error('resource_private_name is required');
    if (req.locationIds === null || req.locationIds.length === 0) throw new Error('location_ids is required');
    if (req.hardwareId <= 0) throw new Error('hardware_id is required');
    if (req.registryConfig.imageUrl === '') throw new Error('registry_config.image_url is required');
    if (req.gpusPerContainer < 1) throw new Error('gpus_per_container must be at least 1');
    if (req.durationHours < 1) throw new Error('duration_hours must be at least 1');
    if (req.containerConfig.replicaCount < 1) throw new Error('container_config.replica_count must be at least 1');

    const containerConfig: Record<string, unknown> = { replica_count: req.containerConfig.replicaCount };
    if (req.containerConfig.envVariables !== null && Object.keys(req.containerConfig.envVariables).length > 0) {
      containerConfig.env_variables = req.containerConfig.envVariables;
    }
    if (
      req.containerConfig.secretEnvVariables !== null &&
      Object.keys(req.containerConfig.secretEnvVariables).length > 0
    ) {
      containerConfig.secret_env_variables = req.containerConfig.secretEnvVariables;
    }
    if (req.containerConfig.entrypoint !== null && req.containerConfig.entrypoint.length > 0) {
      containerConfig.entrypoint = req.containerConfig.entrypoint;
    }
    if (req.containerConfig.trafficPort !== 0) containerConfig.traffic_port = req.containerConfig.trafficPort;
    if (req.containerConfig.args !== null && req.containerConfig.args.length > 0) {
      containerConfig.args = req.containerConfig.args;
    }

    const registryConfig: Record<string, unknown> = { image_url: req.registryConfig.imageUrl };
    if (req.registryConfig.registryUsername !== '') {
      registryConfig.registry_username = req.registryConfig.registryUsername;
    }
    if (req.registryConfig.registrySecret !== '') {
      registryConfig.registry_secret = req.registryConfig.registrySecret;
    }

    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'POST', '/deploy', {
        resource_private_name: req.resourcePrivateName,
        duration_hours: req.durationHours,
        gpus_per_container: req.gpusPerContainer,
        hardware_id: req.hardwareId,
        location_ids: req.locationIds,
        container_config: containerConfig,
        registry_config: registryConfig,
      });
    } catch (error) {
      throw wrapped('failed to deploy container', error);
    }
    try {
      const obj = decodeDirect(text);
      return { deploymentId: asString(obj['deployment_id']), status: asString(obj['status']) };
    } catch (error) {
      throw wrapped('failed to parse deployment response', error);
    }
  }

  async updateDeployment(
    apiKey: string,
    deploymentId: string,
    req: IonetUpdateDeploymentRequestBody,
  ): Promise<{ status: string; deploymentId: string }> {
    if (deploymentId === '') throw new Error('deployment ID cannot be empty');
    // Every field is `omitempty`: an empty map or slice, an empty string and a
    // nil `traffic_port` pointer are all left out of the PATCH body.
    const body: Record<string, unknown> = {};
    if (req.envVariables !== null && Object.keys(req.envVariables).length > 0) {
      body.env_variables = req.envVariables;
    }
    if (req.secretEnvVariables !== null && Object.keys(req.secretEnvVariables).length > 0) {
      body.secret_env_variables = req.secretEnvVariables;
    }
    if (req.entrypoint !== null && req.entrypoint.length > 0) body.entrypoint = req.entrypoint;
    if (req.trafficPort !== null) body.traffic_port = req.trafficPort;
    if (req.imageUrl !== '') body.image_url = req.imageUrl;
    if (req.registryUsername !== '') body.registry_username = req.registryUsername;
    if (req.registrySecret !== '') body.registry_secret = req.registrySecret;
    if (req.args !== null && req.args.length > 0) body.args = req.args;
    if (req.command !== '') body.command = req.command;

    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'PATCH', `/deployment/${deploymentId}`, body);
    } catch (error) {
      throw wrapped('failed to update deployment', error);
    }
    try {
      const obj = decodeDirect(text);
      return { status: asString(obj['status']), deploymentId: asString(obj['deployment_id']) };
    } catch (error) {
      throw wrapped('failed to parse update deployment response', error);
    }
  }

  async extendDeployment(
    apiKey: string,
    deploymentId: string,
    durationHours: number,
  ): Promise<IonetDeploymentDetail> {
    if (deploymentId === '') throw new Error('deployment ID cannot be empty');
    if (durationHours < 1) throw new Error('duration_hours must be at least 1');
    let text: string;
    try {
      text = await ionetRequest(
        apiKey,
        ENTERPRISE_BASE_URL,
        'POST',
        `/deployment/${deploymentId}/extend`,
        { duration_hours: durationHours },
      );
    } catch (error) {
      throw wrapped('failed to extend deployment', error);
    }
    try {
      const { data } = decodeDataBody(text);
      return parseDeploymentDetail(data);
    } catch (error) {
      throw wrapped('failed to parse extended deployment details', error);
    }
  }

  async deleteDeployment(apiKey: string, deploymentId: string): Promise<{ status: string; deploymentId: string }> {
    if (deploymentId === '') throw new Error('deployment ID cannot be empty');
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'DELETE', `/deployment/${deploymentId}`);
    } catch (error) {
      throw wrapped('failed to delete deployment', error);
    }
    try {
      const obj = decodeDirect(text);
      return { status: asString(obj['status']), deploymentId: asString(obj['deployment_id']) };
    } catch (error) {
      throw wrapped('failed to parse delete deployment response', error);
    }
  }

  async getAvailableReplicas(
    apiKey: string,
    hardwareId: number,
    gpuCount: number,
  ): Promise<{ replicas: IonetAvailableReplica[] }> {
    if (hardwareId <= 0) throw new Error('hardware_id must be greater than 0');
    if (gpuCount < 1) throw new Error('gpu_count must be at least 1');
    const endpoint =
      '/available-replicas' + buildQueryParams({ hardware_id: hardwareId, hardware_qty: gpuCount });
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'GET', endpoint);
    } catch (error) {
      throw wrapped('failed to get available replicas', error);
    }
    try {
      const { data } = decodeDataBody(text);
      let items: unknown[];
      if (data === undefined || data === null) items = [];
      else if (Array.isArray(data)) items = data;
      else throw new Error('unexpected response shape');
      return {
        replicas: items.map((item) => {
          const obj = asObject(item);
          return {
            locationId: asInt(obj['id']),
            locationName: asString(obj['name']),
            hardwareId,
            hardwareName: '',
            availableCount: asInt(obj['available_replicas']),
            maxGpus: gpuCount,
          };
        }),
      };
    } catch (error) {
      throw wrapped('failed to parse available replicas response', error);
    }
  }

  async getPriceEstimation(apiKey: string, req: IonetPriceEstimationRequestBody): Promise<IonetPriceEstimation> {
    if (req.locationIds === null || req.locationIds.length === 0) throw new Error('location_ids is required');
    if (req.hardwareId === 0) throw new Error('hardware_id is required');
    if (req.replicaCount < 1) throw new Error('replica_count must be at least 1');

    const currency = req.currency.trim() === '' ? 'usdc' : req.currency.trim();
    const durationType = (req.durationType.trim() === '' ? 'hour' : req.durationType.trim()).toLowerCase();

    let durationQty = req.durationQty;
    if (durationQty < 1) durationQty = req.durationHours;
    if (durationQty < 1) throw new Error('duration_qty must be at least 1');
    let hardwareQty = req.hardwareQty;
    if (hardwareQty < 1) hardwareQty = req.gpusPerContainer;
    if (hardwareQty < 1) throw new Error('hardware_qty must be at least 1');

    let durationHoursForRate = req.durationHours;
    if (durationHoursForRate < 1) durationHoursForRate = durationQty;
    let apiDurationType = '';
    switch (durationType) {
      case 'hour':
      case 'hours':
      case 'hourly':
        durationHoursForRate = durationQty;
        apiDurationType = 'hourly';
        break;
      case 'day':
      case 'days':
      case 'daily':
        durationHoursForRate = durationQty * 24;
        apiDurationType = 'daily';
        break;
      case 'week':
      case 'weeks':
      case 'weekly':
        durationHoursForRate = durationQty * 24 * 7;
        apiDurationType = 'weekly';
        break;
      case 'month':
      case 'months':
      case 'monthly':
        durationHoursForRate = durationQty * 24 * 30;
        apiDurationType = 'monthly';
        break;
    }
    if (durationHoursForRate < 1) durationHoursForRate = 1;
    if (apiDurationType === '') apiDurationType = 'hourly';

    const endpoint =
      '/price' +
      buildQueryParams({
        location_ids: req.locationIds,
        hardware_id: req.hardwareId,
        hardware_qty: hardwareQty,
        gpus_per_container: req.gpusPerContainer,
        duration_type: apiDurationType,
        duration_qty: durationQty,
        duration_hours: req.durationHours,
        replica_count: req.replicaCount,
        currency,
      });
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'GET', endpoint);
    } catch (error) {
      throw wrapped('failed to get price estimation', error);
    }
    try {
      const { data } = decodeDataBody(text);
      const obj = asObject(data);
      const totalCostUsdc = asFloat(obj['total_cost_usdc']);
      const ionetFee = asFloat(obj['ionet_fee']);
      const currencyConversionFee = asFloat(obj['currency_conversion_fee']);
      let durationHoursFloat = durationHoursForRate;
      if (durationHoursFloat <= 0) durationHoursFloat = 1;
      return {
        estimatedCost: totalCostUsdc,
        currency: currency.toUpperCase(),
        estimationValid: true,
        priceBreakdown: {
          computeCost: totalCostUsdc - ionetFee - currencyConversionFee,
          totalCost: totalCostUsdc,
          hourlyRate: totalCostUsdc / durationHoursFloat,
        },
      };
    } catch (error) {
      throw wrapped('failed to parse price estimation response', error);
    }
  }

  async checkClusterNameAvailability(apiKey: string, clusterName: string): Promise<boolean> {
    if (clusterName === '') throw new Error('cluster name cannot be empty');
    const endpoint =
      '/clusters/check_cluster_name_availability' + buildQueryParams({ cluster_name: clusterName });
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'GET', endpoint);
    } catch (error) {
      throw wrapped('failed to check cluster name availability', error);
    }
    let parsed: unknown;
    try {
      parsed = decodeBody(text);
    } catch (error) {
      throw wrapped('failed to parse cluster name availability response', error);
    }
    if (typeof parsed !== 'boolean') {
      throw new Error('failed to parse cluster name availability response: unexpected response shape');
    }
    return parsed;
  }

  async updateClusterName(
    apiKey: string,
    clusterId: string,
    name: string,
  ): Promise<{ status: string; message: string }> {
    if (clusterId === '') throw new Error('cluster ID cannot be empty');
    if (name === '') throw new Error('cluster name cannot be empty');
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'PUT', `/clusters/${clusterId}/update-name`, {
        cluster_name: name,
      });
    } catch (error) {
      throw wrapped('failed to update cluster name', error);
    }
    try {
      const obj = decodeDirect(text);
      return { status: asString(obj['status']), message: asString(obj['message']) };
    } catch (error) {
      throw wrapped('failed to parse update cluster name response', error);
    }
  }

  /** `GetContainerLogsRaw` — the body is text and goes back to the console as-is. */
  async getContainerLogsRaw(
    apiKey: string,
    deploymentId: string,
    containerId: string,
    opts: IonetLogsOptions,
  ): Promise<string> {
    if (deploymentId === '') throw new Error('deployment ID cannot be empty');
    if (containerId === '') throw new Error('container ID cannot be empty');
    const params: Record<string, unknown> = {};
    if (opts.level !== '') params.level = opts.level;
    if (opts.stream !== '') params.stream = opts.stream;
    if (opts.limit > 0) params.limit = opts.limit;
    if (opts.cursor !== '') params.cursor = opts.cursor;
    if (opts.follow) params.follow = true;
    if (opts.startTime !== null && opts.startTime !== GO_ZERO_TIME_UNIX) {
      params.start_time = formatRFC3339(opts.startTime);
    }
    if (opts.endTime !== null && opts.endTime !== GO_ZERO_TIME_UNIX) {
      params.end_time = formatRFC3339(opts.endTime);
    }
    const endpoint = `/deployment/${deploymentId}/log/${containerId}` + buildQueryParams(params);
    let text: string;
    try {
      text = await ionetRequest(apiKey, PUBLIC_BASE_URL, 'GET', endpoint);
    } catch (error) {
      throw wrapped('failed to get container logs', error);
    }
    return text;
  }

  async listContainers(
    apiKey: string,
    deploymentId: string,
  ): Promise<{ total: number; workers: IonetContainer[] }> {
    if (deploymentId === '') throw new Error('deployment ID cannot be empty');
    let text: string;
    try {
      text = await ionetRequest(apiKey, ENTERPRISE_BASE_URL, 'GET', `/deployment/${deploymentId}/containers`);
    } catch (error) {
      throw wrapped('failed to list containers', error);
    }
    try {
      const { data } = decodeDataBody(text);
      const obj = asObject(data);
      const rawWorkers = asArrayOrNull(obj['workers']);
      return {
        total: asInt(obj['total']),
        workers: rawWorkers === null ? [] : rawWorkers.map(parseContainer),
      };
    } catch (error) {
      throw wrapped('failed to parse containers list', error);
    }
  }

  async getContainerDetails(apiKey: string, deploymentId: string, containerId: string): Promise<IonetContainer> {
    if (deploymentId === '') throw new Error('deployment ID cannot be empty');
    if (containerId === '') throw new Error('container ID cannot be empty');
    let text: string;
    try {
      text = await ionetRequest(
        apiKey,
        ENTERPRISE_BASE_URL,
        'GET',
        `/deployment/${deploymentId}/container/${containerId}`,
      );
    } catch (error) {
      throw wrapped('failed to get container details', error);
    }
    try {
      return parseContainer(decodeDirect(text));
    } catch (error) {
      throw wrapped('failed to parse container details', error);
    }
  }
}
