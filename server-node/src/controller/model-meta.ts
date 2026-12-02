/**
 * Port of `controller/model_meta.go`, `controller/model_sync.go` and
 * `controller/missing_models.go`, together with the parts of the model layer
 * they drive (`model/model_meta.go`, `model/model_metadata_sync.go`,
 * `model/missing_models.go` and the metadata-mutation plumbing of
 * `model/vendor_management.go` / `model/model_pricing_config.go`).
 *
 * Every JSON body the Go handlers emit is reproduced field by field, including
 * the `omitempty` shapes of the Go structs, because the shipped web console and
 * the record-version hashes are written against them.
 */

import { Body, Controller, Delete, Get, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Channel, Prisma } from '../../generated/sqlite';

import { apiError, apiErrorMsg, apiErrorT, apiSuccess } from '../common/api-response';
import { CHANNEL_STATUS_ENABLED, ROLE_ROOT_USER } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import type { DatabaseEngine } from '../db/dsn';
import { getAuthIdentity } from '../middleware/dashboard-auth';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { updateAbilities } from '../model/ability';
import { endpointTypesForChannel } from '../model/relay-model-metadata';
import { lockForUpdate, quoteIdentifier } from '../model/sql-lock';
import { loadPricingSettings, resolvePricing, type PricingSettings } from '../setting/ratio-setting/pricing';
import { AuditLogService } from '../service/audit-log';
import { NodeSyncService, SYNC_TOPIC_CHANNELS, SYNC_TOPIC_MODELS, SYNC_TOPIC_OPTIONS } from '../service/node-sync';

type Db = Prisma.TransactionClient;

const ITEMS_PER_PAGE = 10;
const NAME_RULE_EXACT = 0;
const NAME_RULE_PREFIX = 1;
const NAME_RULE_SUFFIX = 2;
const NAME_RULE_CONTAINS = 3;
const SYNC_TOPIC_MODELS_VALUE = SYNC_TOPIC_MODELS;
const METADATA_LOCK_KEY = 'metadata_sync_lock';

/** `model/model_pricing_config.go:modelPricingOptionKeys`. */
const MODEL_PRICING_OPTION_KEYS = [
  'AudioCompletionRatio', 'AudioRatio', 'CacheRatio', 'CompletionRatio',
  'CreateCacheRatio', 'ImageRatio', 'ModelPrice', 'ModelRatio',
  'billing_setting.billing_expr', 'billing_setting.billing_mode', 'billing_setting.plugin_billing_expr',
];

/** `model/model_metadata_sync.go:MetadataSyncFields`. */
const METADATA_SYNC_FIELDS = ['description', 'icon', 'tags', 'vendor', 'endpoints', 'name_rule', 'status'];

const MODEL_SQUARE_STATES = ['', 'visible', 'unavailable', 'hidden', 'partial'];

interface ModelMetaRow {
  id: number;
  model_name: string;
  description: string;
  icon: string;
  tags: string;
  vendor_id: number;
  endpoints: string;
  status: number;
  sync_official: number;
  created_time: bigint | number;
  updated_time: bigint | number;
  name_rule: number;
  supported_endpoints?: string[];
  bound_channels?: BoundChannel[];
  enable_groups?: string[];
  quota_types?: number[];
  matched_models?: string[];
  matched_count?: number;
  has_metadata: boolean;
  configured_channel_count: number;
  square_state: string;
}

interface BoundChannel { name: string; type: number }

interface VendorValue {
  id: number;
  name: string;
  description: string;
  icon: string;
  status: number;
  created_time: bigint | number;
  updated_time: bigint | number;
}

interface MetadataValues {
  description: string;
  icon: string;
  tags: string;
  vendor: string;
  endpoints: string;
  name_rule: number;
  status: number;
}

interface ModelConnection {
  model: string;
  group: string;
  channel_id: number;
  channel_type: number;
  channel_name: string;
  channel_settings: string;
}

interface MetadataSyncSelection {
  model_name: string;
  record_version: string;
  create: boolean;
  fields: string[] | null;
}

interface MetadataSyncUpdate {
  selection: MetadataSyncSelection;
  values: MetadataValues;
}

interface MetadataSyncResult {
  created_models: string[];
  updated_models: MetadataSyncSelection[];
  created_vendors: string[];
}

class MetadataSyncConflictError extends Error {
  constructor(message = 'metadata changed; preview again before applying') {
    super(message);
  }
}

// `model/model_meta.go` serialises metadata mutations through
// `metadataMutationMu`; a promise queue is the same exclusion here.
let metadataQueue: Promise<unknown> = Promise.resolve();
function withMetadataMutex<T>(action: () => Promise<T>): Promise<T> {
  const run = metadataQueue.then(action, action);
  metadataQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** `strconv.Atoi` — a strict optional-sign integer, `null` on any other text. */
function atoi(text: string | undefined): number | null {
  if (text === undefined || text === null || !/^-?\d+$/.test(text)) return null;
  return Number(text);
}

function queryValue(req: Request, name: string): string {
  const value = req.query[name];
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : '';
  return typeof value === 'string' ? value : '';
}

interface PageInfo {
  page: number;
  page_size: number;
}

/** `common.GetPageQuery` — `p`, `page_size`, then the `ps`/`size` fallbacks. */
function getPageQuery(query: Record<string, unknown>): PageInfo {
  const get = (name: string): string => {
    const value = query[name];
    return typeof value === 'string' ? value : '';
  };
  let page = atoi(get('p')) ?? 0;
  let pageSize = atoi(get('page_size')) ?? 0;
  if (page < 1) {
    const parsed = atoi(get('p')) ?? 0;
    page = parsed !== 0 ? parsed : 1;
  }
  if (pageSize === 0) {
    const ps = atoi(get('ps')) ?? 0;
    if (ps !== 0) pageSize = ps;
    if (pageSize === 0) {
      const size = atoi(get('size')) ?? 0;
      if (size !== 0) pageSize = size;
    }
    if (pageSize === 0) pageSize = ITEMS_PER_PAGE;
  }
  if (pageSize > 100) pageSize = 100;
  return { page, page_size: pageSize };
}

/** `strconv.ParseBool`. */
function parseBool(text: string): boolean {
  switch (text) {
    case '1': case 't': case 'T': case 'true': case 'TRUE': case 'True': return true;
    case '0': case 'f': case 'F': case 'false': case 'FALSE': case 'False': return false;
    default: throw new Error(`strconv.ParseBool: parsing "${text}": invalid syntax`);
  }
}

/**
 * The JSON shape of Go's `model.Model` struct, transient fields included at
 * their zero values. The same builder serves the record-version hashes, where
 * the row has just left the database and every transient is zero.
 */
function modelRecordJson(m: ModelMetaRow): Record<string, unknown> {
  const out: Record<string, unknown> = { id: m.id, model_name: m.model_name };
  if (m.description !== '') out['description'] = m.description;
  if (m.icon !== '') out['icon'] = m.icon;
  if (m.tags !== '') out['tags'] = m.tags;
  if (m.vendor_id !== 0) out['vendor_id'] = m.vendor_id;
  if (m.endpoints !== '') out['endpoints'] = m.endpoints;
  if (m.supported_endpoints !== undefined && m.supported_endpoints.length > 0) {
    out['supported_endpoints'] = m.supported_endpoints;
  }
  out['status'] = m.status;
  out['sync_official'] = m.sync_official;
  out['created_time'] = Number(m.created_time);
  out['updated_time'] = Number(m.updated_time);
  if (m.bound_channels !== undefined && m.bound_channels.length > 0) out['bound_channels'] = m.bound_channels;
  if (m.enable_groups !== undefined && m.enable_groups.length > 0) out['enable_groups'] = m.enable_groups;
  if (m.quota_types !== undefined && m.quota_types.length > 0) out['quota_types'] = m.quota_types;
  out['name_rule'] = m.name_rule;
  if (m.matched_models !== undefined && m.matched_models.length > 0) out['matched_models'] = m.matched_models;
  if (m.matched_count !== undefined && m.matched_count !== 0) out['matched_count'] = m.matched_count;
  out['has_metadata'] = m.has_metadata;
  out['configured_channel_count'] = m.configured_channel_count;
  out['square_state'] = m.square_state;
  return out;
}

/**
 * The JSON shape of Go's `model.Vendor` struct. `model_count` carries no
 * `omitempty`, so the zero is always written; `version` is omitted when empty.
 */
function vendorValueJson(v: VendorValue): Record<string, unknown> {
  const out: Record<string, unknown> = { model_count: 0, id: v.id, name: v.name };
  if (v.description !== '') out['description'] = v.description;
  if (v.icon !== '') out['icon'] = v.icon;
  out['status'] = v.status;
  out['created_time'] = Number(v.created_time);
  out['updated_time'] = Number(v.updated_time);
  return out;
}

/** `model.VendorRecordVersion` — scalars, in struct order. */
function vendorRecordVersion(v: VendorValue): string {
  return sha256Hex(marshal([
    v.id, v.name, v.description, v.icon, v.status, Number(v.created_time), Number(v.updated_time),
  ]));
}

/** `model.MetadataRecordVersion` — `[local, localVendor, upstreamVendor]`. */
function metadataRecordVersion(
  local: ModelMetaRow | null,
  localVendor: VendorValue | null,
  upstreamVendor: VendorValue | null,
): string {
  return sha256Hex(marshal([
    local === null ? null : modelRecordJson(local),
    localVendor === null ? null : vendorValueJson(localVendor),
    upstreamVendor === null ? null : vendorValueJson(upstreamVendor),
  ]));
}

function metadataValuesJson(values: MetadataValues): Record<string, unknown> {
  return {
    description: values.description,
    icon: values.icon,
    tags: values.tags,
    vendor: values.vendor,
    endpoints: values.endpoints,
    name_rule: values.name_rule,
    status: values.status,
  };
}

function rowToModelMeta(row: {
  id: number; model_name: string; description: string; icon: string; tags: string; vendor_id: number;
  endpoints: string; status: number; sync_official: number; created_time: bigint; updated_time: bigint; name_rule: number;
}): ModelMetaRow {
  return {
    id: row.id,
    model_name: row.model_name,
    description: row.description,
    icon: row.icon,
    tags: row.tags,
    vendor_id: row.vendor_id,
    endpoints: row.endpoints,
    status: row.status,
    sync_official: row.sync_official,
    created_time: row.created_time,
    updated_time: row.updated_time,
    name_rule: row.name_rule,
    has_metadata: false,
    configured_channel_count: 0,
    square_state: '',
  };
}

/** `model.Model.MatchesName`. */
function matchesName(metadata: Pick<ModelMetaRow, 'name_rule' | 'model_name'>, name: string): boolean {
  switch (metadata.name_rule) {
    case NAME_RULE_PREFIX: return name.startsWith(metadata.model_name);
    case NAME_RULE_SUFFIX: return name.endsWith(metadata.model_name);
    case NAME_RULE_CONTAINS: return name.includes(metadata.model_name);
    default: return name === metadata.model_name;
  }
}

/** `model.parseModelStatusFilter` — `ok=false` applies no filter. */
function parseModelStatusFilter(status: string): { value: number; ok: boolean } {
  const text = status.trim().toLowerCase();
  if (text === '' || text === 'all') return { value: 0, ok: false };
  if (text === 'enabled' || text === '1') return { value: 1, ok: true };
  if (text === 'disabled' || text === '0') return { value: 0, ok: true };
  const parsed = atoi(status);
  if (parsed === null) return { value: 0, ok: false };
  return { value: parsed, ok: true };
}

/** `model.parseModelSyncFilter`. */
function parseModelSyncFilter(syncOfficial: string): { value: number; ok: boolean } {
  const text = syncOfficial.trim().toLowerCase();
  if (text === '' || text === 'all') return { value: 0, ok: false };
  if (text === 'yes' || text === '1') return { value: 1, ok: true };
  if (text === 'no' || text === '0') return { value: 0, ok: true };
  const parsed = atoi(syncOfficial);
  if (parsed === null) return { value: 0, ok: false };
  return { value: parsed, ok: true };
}

/** `model.SearchModels`. */
async function searchModels(
  db: Db,
  keyword: string,
  vendor: string,
  status: string,
  syncOfficial: string,
  offset: number,
  limit: number,
): Promise<{ rows: ModelMetaRow[]; total: number }> {
  const where: Record<string, unknown> = { deleted_at: null };
  if (keyword !== '') {
    where['OR'] = [
      { model_name: { contains: keyword } },
      { description: { contains: keyword } },
      { tags: { contains: keyword } },
    ];
  }
  if (vendor !== '') {
    const vendorId = atoi(vendor);
    if (vendorId !== null) {
      where['vendor_id'] = vendorId;
    } else {
      const matched = await db.vendor.findMany({
        where: { name: { contains: vendor }, deleted_at: null },
        select: { id: true },
      });
      where['vendor_id'] = { in: matched.map((row) => row.id) };
    }
  }
  const statusFilter = parseModelStatusFilter(status);
  if (statusFilter.ok) where['status'] = statusFilter.value;
  const syncFilter = parseModelSyncFilter(syncOfficial);
  if (syncFilter.ok) where['sync_official'] = syncFilter.value;
  const total = await db.model.count({ where });
  const rows = await db.model.findMany({
    where,
    orderBy: { id: 'desc' },
    skip: offset > 0 ? offset : undefined,
    take: limit >= 0 ? limit : undefined,
  });
  return { rows: rows.map(rowToModelMeta), total };
}

/** `model.GetConfiguredModelChannels` — includes disabled channels. */
async function getConfiguredModelChannels(db: Db): Promise<Map<string, number[]>> {
  const channels = await db.channel.findMany({ select: { id: true, models: true } });
  const configured = new Map<string, number[]>();
  for (const channel of channels) {
    const seen = new Set<string>();
    for (const raw of channel.models.split(',')) {
      const name = raw.trim();
      if (name === '' || seen.has(name)) continue;
      seen.add(name);
      const ids = configured.get(name) ?? [];
      ids.push(channel.id);
      configured.set(name, ids);
    }
  }
  return configured;
}

/** `model.GetModelConnections` — enabled routes with their channel identity. */
async function getModelConnections(db: Db, engine: DatabaseEngine): Promise<ModelConnection[]> {
  const group = quoteIdentifier(engine, 'group');
  const sql = [
    'SELECT a.model AS model,',
    `       a.${group} AS grp,`,
    '       a.channel_id AS channel_id,',
    '       c.type AS channel_type,',
    '       c.name AS channel_name,',
    '       c.settings AS channel_settings',
    `FROM ${quoteIdentifier(engine, 'abilities')} a`,
    `JOIN ${quoteIdentifier(engine, 'channels')} c ON a.channel_id = c.id`,
    'WHERE a.enabled = ? AND c.status = ?',
    'ORDER BY a.model, a.channel_id',
  ].join(' ');
  const bound = engine === 'postgres'
    ? (() => { let index = 0; return sql.replace(/\?/g, () => `$${++index}`); })()
    : sql;
  const rows = await db.$queryRawUnsafe<{
    model: string; grp: string; channel_id: number; channel_type: number;
    channel_name: string; channel_settings: string;
  }[]>(bound, true, CHANNEL_STATUS_ENABLED);
  return rows.map((row) => ({
    model: row.model,
    group: row.grp,
    channel_id: Number(row.channel_id),
    channel_type: Number(row.channel_type),
    channel_name: row.channel_name,
    channel_settings: row.channel_settings ?? '',
  }));
}

/** `model.resolveModelMetadata` — exact, then prefix, suffix, contains. */
function resolveModelMetadata(
  records: ModelMetaRow[],
  names: string[],
): Map<string, ModelMetaRow> {
  const resolved = new Map<string, ModelMetaRow>();
  for (const record of records) {
    if (record.name_rule === NAME_RULE_EXACT) resolved.set(record.model_name, record);
  }
  for (const rule of [NAME_RULE_PREFIX, NAME_RULE_SUFFIX, NAME_RULE_CONTAINS]) {
    for (const record of records) {
      if (record.name_rule !== rule) continue;
      for (const name of names) {
        if (!resolved.has(name) && matchesName(record, name)) resolved.set(name, record);
      }
    }
  }
  return resolved;
}

/** `model.FillModelSquareStates`. */
async function fillModelSquareStates(
  db: Db,
  rows: ModelMetaRow[],
  configured: Map<string, number[]>,
  connections: ModelConnection[],
): Promise<void> {
  const metadata = await db.model.findMany({ where: { deleted_at: null }, orderBy: { id: 'asc' } });
  const records = metadata.map(rowToModelMeta);
  const nameSet = new Set<string>(configured.keys());
  for (const row of rows) {
    if (row.name_rule === NAME_RULE_EXACT) nameSet.add(row.model_name);
  }
  const names = [...nameSet];
  const resolved = resolveModelMetadata(records, names);
  const available = new Set(connections.map((connection) => connection.model));
  const states = new Map<string, string>();
  for (const name of names) {
    let state = 'unavailable';
    const policy = resolved.get(name);
    if (policy !== undefined && policy.status !== 1) state = 'hidden';
    else if (available.has(name)) state = 'visible';
    states.set(name, state);
  }
  for (const row of rows) {
    if (row.name_rule === NAME_RULE_EXACT) {
      row.square_state = states.get(row.model_name) ?? 'unavailable';
      continue;
    }
    let total = 0;
    let visible = 0;
    let hidden = 0;
    for (const name of configured.keys()) {
      if (!matchesName(row, name)) continue;
      total += 1;
      const state = states.get(name);
      if (state === 'visible') visible += 1;
      else if (state === 'hidden') hidden += 1;
    }
    row.square_state = 'unavailable';
    if (total === 0) {
      if (row.status !== 1) row.square_state = 'hidden';
    } else if (hidden === total) {
      row.square_state = 'hidden';
    } else if (visible === total) {
      row.square_state = 'visible';
    } else if (visible > 0) {
      row.square_state = 'partial';
    }
  }
}

/** `model.GetVendorModelCounts`. */
async function getVendorModelCounts(db: Db): Promise<Map<number, number>> {
  const stats = await db.model.groupBy({
    by: ['vendor_id'],
    _count: { _all: true },
    where: { deleted_at: null },
  });
  const counts = new Map<number, number>();
  for (const stat of stats) counts.set(stat.vendor_id, stat._count._all);
  return counts;
}

/** `model.GetEnabledModels` + `model.GetMissingModels`. */
async function getMissingModels(db: Db): Promise<string[]> {
  let models: string[];
  try {
    const abilities = await db.ability.findMany({
      where: { enabled: true },
      select: { model: true },
      distinct: ['model'],
    });
    models = abilities.map((ability) => ability.model);
  } catch {
    // Go ignores the pluck error and answers an empty list.
    return [];
  }
  if (models.length === 0) return [];
  const existing = await db.model.findMany({
    where: { model_name: { in: models }, deleted_at: null },
    select: { model_name: true },
  });
  const existingSet = new Set(existing.map((row) => row.model_name));
  return models.filter((name) => !existingSet.has(name));
}

/** `model.ValidateModelEndpoints`. */
function validateModelEndpoints(raw: string): void {
  if (raw.trim() === '') return;
  let value: unknown;
  try {
    value = unmarshal(raw);
  } catch (error) {
    throw new Error(`invalid endpoints: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (Array.isArray(value)) {
    for (const endpoint of value) {
      if (typeof endpoint !== 'string' || endpoint.trim() === '') {
        throw new Error('endpoint types must be non-empty strings');
      }
    }
    return;
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, endpoint] of Object.entries(value as Record<string, unknown>)) {
      if (key.trim() === '') throw new Error('endpoint type is required');
      if (typeof endpoint === 'string') {
        if (!endpoint.startsWith('/')) throw new Error('endpoint paths must start with /');
      } else if (endpoint !== null && typeof endpoint === 'object' && !Array.isArray(endpoint)) {
        const details = endpoint as Record<string, unknown>;
        const path = typeof details['path'] === 'string' ? details['path'] : '';
        if (!path.startsWith('/')) throw new Error('endpoint paths must start with /');
        if (Object.hasOwn(details, 'method')) {
          if (typeof details['method'] !== 'string' || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(details['method'])) {
            throw new Error('invalid endpoint HTTP method');
          }
        }
      } else {
        throw new Error('endpoint configuration must be a path or object');
      }
    }
    return;
  }
  throw new Error('endpoints must be a JSON object or array');
}

/** `model.ValidateMetadataValues`. */
function validateMetadataValues(values: Pick<MetadataValues, 'name_rule' | 'status' | 'endpoints'>): void {
  if (values.name_rule < NAME_RULE_EXACT || values.name_rule > NAME_RULE_SUFFIX) {
    throw new Error('invalid metadata matching rule');
  }
  if (values.status !== 0 && values.status !== 1) throw new Error('invalid catalog visibility');
  validateModelEndpoints(values.endpoints);
}

/** `model.validateModelVendor`. */
async function validateModelVendor(db: Db, id: number): Promise<void> {
  if (id === 0) return;
  if (id < 0) throw new Error('select a saved vendor');
  const count = await db.vendor.count({ where: { id, deleted_at: null } });
  if (count === 0) throw new Error('vendor does not exist');
}

/** `model.IsModelNameDuplicated`. */
async function isModelNameDuplicated(db: Db, id: number, name: string): Promise<boolean> {
  if (name === '') return false;
  const count = await db.model.count({ where: { model_name: name, id: { not: id }, deleted_at: null } });
  return count > 0;
}

/** `model.FindMetadataVendor` — case-insensitive, trimmed. */
function findMetadataVendor(vendors: Map<string, VendorValue>, name: string): VendorValue | undefined {
  const target = name.trim().toLowerCase();
  for (const vendor of vendors.values()) {
    if (vendor.name.trim().toLowerCase() === target) return vendor;
  }
  return undefined;
}

/**
 * `model.metadataTransaction` — serialise, lock the `metadata_sync_lock`
 * option anchor, run the change, then bump the models sync topic.
 */
async function metadataTransaction<T>(
  database: DatabaseService,
  nodeSync: NodeSyncService,
  change: (tx: Db) => Promise<T>,
): Promise<T> {
  const engine = database.mainSource.engine as DatabaseEngine;
  return withMetadataMutex(async () => {
    const result = await database.main.$transaction(async (tx) => {
      try {
        await tx.option.create({ data: { key: METADATA_LOCK_KEY, value: '' } });
      } catch (error) {
        // `clause.OnConflict{DoNothing: true}`: only the duplicate anchor is inert.
        if ((error as { code?: string }).code !== 'P2002') throw error;
      }
      await lockForUpdate(tx, engine, 'options', `${quoteIdentifier(engine, 'key')} = ?`, [METADATA_LOCK_KEY]);
      return change(tx);
    });
    await nodeSync.bump(SYNC_TOPIC_MODELS_VALUE);
    return result;
  });
}

/** `model.GetMetadataSyncState`. */
async function getMetadataSyncState(
  db: Db,
): Promise<{ locals: Map<string, ModelMetaRow>; vendors: Map<string, VendorValue> }> {
  const models = await db.model.findMany({ where: { deleted_at: null }, orderBy: { id: 'asc' } });
  const vendors = await db.vendor.findMany({ where: { deleted_at: null }, orderBy: { id: 'asc' } });
  const locals = new Map<string, ModelMetaRow>();
  for (const row of models) locals.set(row.model_name, rowToModelMeta(row));
  const vendorMap = new Map<string, VendorValue>();
  for (const row of vendors) vendorMap.set(row.name, row);
  return { locals, vendors: vendorMap };
}

/** `model.ApplyMetadataSync` — verify everything, then write. */
async function applyMetadataSync(
  database: DatabaseService,
  nodeSync: NodeSyncService,
  updates: MetadataSyncUpdate[],
  upstreamVendors: Map<string, VendorValue>,
): Promise<MetadataSyncResult> {
  if (updates.length === 0) throw new Error('select metadata changes before applying');
  const seen = new Set<string>();
  for (const update of updates) {
    if (seen.has(update.selection.model_name) || update.selection.model_name.trim() === '') {
      throw new Error('invalid or duplicate model selection');
    }
    seen.add(update.selection.model_name);
    if (update.selection.record_version === '') throw new MetadataSyncConflictError();
    validateMetadataValues(update.values);
    if (!update.selection.create && (update.selection.fields === null || update.selection.fields.length === 0)) {
      throw new Error('select fields to update');
    }
    const allowed = new Set(METADATA_SYNC_FIELDS);
    for (const field of update.selection.fields ?? []) {
      if (!allowed.has(field)) throw new Error(`unsupported metadata field: ${field}`);
    }
  }
  const result: MetadataSyncResult = { created_models: [], updated_models: [], created_vendors: [] };
  const engine = database.mainSource.engine as DatabaseEngine;
  await metadataTransaction(database, nodeSync, async (tx) => {
    await lockForUpdate(tx, engine, 'models', '1 = 1');
    await lockForUpdate(tx, engine, 'vendors', '1 = 1');
    const { locals, vendors } = await getMetadataSyncState(tx);
    const vendorByID = new Map<number, VendorValue>();
    for (const vendor of vendors.values()) vendorByID.set(vendor.id, vendor);
    for (const update of updates) {
      const local = locals.get(update.selection.model_name) ?? null;
      if (local !== null && local.sync_official === 0) {
        throw new Error(`metadata sync is disabled for ${update.selection.model_name}`);
      }
      const localVendor = local !== null ? vendorByID.get(local.vendor_id) ?? null : null;
      const recordVersion = metadataRecordVersion(
        local,
        localVendor,
        findMetadataVendor(vendors, update.values.vendor) ?? null,
      );
      if (recordVersion !== update.selection.record_version) {
        throw new MetadataSyncConflictError(
          `metadata changed; preview again before applying: ${update.selection.model_name}`,
        );
      }
      if ((update.selection.create && local !== null) || (!update.selection.create && local === null)) {
        throw new MetadataSyncConflictError();
      }
    }
    for (const update of updates) {
      const fields: Record<string, unknown> = {};
      const selected = update.selection.create ? METADATA_SYNC_FIELDS : update.selection.fields ?? [];
      for (const field of selected) {
        switch (field) {
          case 'description': fields['description'] = update.values.description; break;
          case 'icon': fields['icon'] = update.values.icon; break;
          case 'tags': fields['tags'] = update.values.tags; break;
          case 'endpoints': fields['endpoints'] = update.values.endpoints; break;
          case 'name_rule': fields['name_rule'] = update.values.name_rule; break;
          case 'status': fields['status'] = update.values.status; break;
          case 'vendor': {
            let vendorId = 0;
            const name = update.values.vendor;
            if (name !== '') {
              let vendor = findMetadataVendor(vendors, name);
              if (vendor === undefined) {
                const up = upstreamVendors.get(name);
                if (up === undefined) throw new Error(`upstream vendor not found: ${name}`);
                const created: VendorValue = {
                  id: 0,
                  name,
                  description: up.description,
                  icon: up.icon,
                  status: 1,
                  created_time: nowSeconds(),
                  updated_time: nowSeconds(),
                };
                await validateVendorMetadataRow(tx, created);
                const inserted = await tx.vendor.create({ data: {
                  name: created.name,
                  description: created.description,
                  icon: created.icon,
                  status: created.status,
                  created_time: created.created_time,
                  updated_time: created.updated_time,
                } });
                created.id = inserted.id;
                vendors.set(name, created);
                vendorByID.set(created.id, created);
                result.created_vendors.push(name);
                vendor = created;
              }
              vendorId = vendor.id;
            }
            fields['vendor_id'] = vendorId;
            break;
          }
        }
      }
      fields['updated_time'] = nowSeconds();
      if (update.selection.create) {
        fields['model_name'] = update.selection.model_name;
        fields['sync_official'] = 1;
        fields['created_time'] = nowSeconds();
        await tx.model.create({ data: fields as Prisma.ModelUncheckedCreateInput });
        result.created_models.push(update.selection.model_name);
      } else {
        const local = locals.get(update.selection.model_name)!;
        await tx.model.updateMany({ where: { id: local.id }, data: fields });
        result.updated_models.push(update.selection);
      }
    }
  });
  return result;
}

/** `model.validateVendorMetadata` — shared with `vendor-meta.ts` via export. */
async function validateVendorMetadataRow(db: Db, vendor: VendorValue): Promise<void> {
  vendor.name = vendor.name.trim();
  vendor.icon = vendor.icon.trim();
  if (vendor.name === '') throw new Error('vendor name is required');
  if ([...vendor.name].length > 128 || [...vendor.icon].length > 128) {
    throw new Error('vendor name and icon must not exceed 128 characters');
  }
  const others = await db.vendor.findMany({
    where: { id: { not: vendor.id }, deleted_at: null },
    select: { id: true, name: true },
  });
  for (const other of others) {
    if (other.name.trim().toLowerCase() === vendor.name.toLowerCase()) {
      throw new Error('vendor name already exists');
    }
  }
}

// ---------------------------------------------------------------------------
// Upstream metadata catalog (`controller/model_sync.go`)
// ---------------------------------------------------------------------------

const etagCache = new Map<string, string>();
const bodyCache = new Map<string, Buffer>();

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface UpstreamEnvelope {
  success: boolean;
  message: string;
  data: unknown[];
}

/** Decode an envelope, or a bare array, the way `fetchJSON` does. */
function parseEnvelope(text: string): UpstreamEnvelope {
  const parsed: unknown = JSON.parse(text);
  if (Array.isArray(parsed)) return { success: true, message: '', data: parsed };
  if (parsed === null) return { success: true, message: '', data: [] };
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('cannot unmarshal upstream metadata');
  }
  const object = parsed as Record<string, unknown>;
  const envelope: UpstreamEnvelope = {
    success: object['success'] === true,
    message: typeof object['message'] === 'string' ? object['message'] : '',
    data: Array.isArray(object['data']) ? object['data'] : [],
  };
  if (!envelope.success && envelope.data.length === 0 && envelope.message === '') envelope.success = true;
  return envelope;
}

/** `fetchJSON` — ETag reuse, bounded body, retry with backoff and jitter. */
async function fetchUpstreamJSON(url: string, signal: AbortSignal): Promise<UpstreamEnvelope> {
  const attempts = Math.max(parseIntEnv('SYNC_HTTP_RETRY', 3), 1);
  const maxBytes = parseIntEnv('SYNC_HTTP_MAX_MB', 10) << 20;
  let lastError: unknown = new Error('upstream metadata fetch failed');
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const backoff = 200 * 2 ** attempt + Math.floor(Math.random() * 150);
    const headers: Record<string, string> = {};
    const etag = etagCache.get(url);
    if (etag !== undefined) headers['If-None-Match'] = etag;
    let response: globalThis.Response;
    try {
      response = await fetch(url, { headers, signal });
    } catch (error) {
      lastError = error;
      await sleep(backoff);
      continue;
    }
    try {
      if (response.status === 200) {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > maxBytes) throw new Error('upstream metadata exceeds size limit');
        const etagHeader = response.headers.get('ETag');
        if (etagHeader !== null) etagCache.set(url, etagHeader);
        bodyCache.set(url, buffer);
        return parseEnvelope(buffer.toString('utf8'));
      }
      if (response.status === 304) {
        const cached = bodyCache.get(url);
        if (cached === undefined || cached.length === 0) throw new Error('cache miss for 304 response');
        return parseEnvelope(cached.toString('utf8'));
      }
      throw new Error(`${response.status} ${response.statusText}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(backoff);
  }
  throw lastError;
}

function normalizeLocale(locale: string): string | null {
  switch (locale.trim().toLowerCase()) {
    case '': case 'zh': case 'zh-cn': return 'zh';
    case 'en': return 'en';
    case 'ja': return 'ja';
    default: return null;
  }
}

function getUpstreamBase(): string {
  return (process.env['SYNC_UPSTREAM_BASE'] ?? 'https://basellm.github.io/llm-metadata').replace(/\/+$/, '');
}

function getUpstreamURLs(locale: string): { modelsURL: string; vendorsURL: string } {
  const base = getUpstreamBase();
  if (locale !== '') {
    return {
      modelsURL: `${base}/api/i18n/${locale}/newapi/models.json`,
      vendorsURL: `${base}/api/i18n/${locale}/newapi/vendors.json`,
    };
  }
  return {
    modelsURL: `${base}/api/newapi/models.json`,
    vendorsURL: `${base}/api/newapi/vendors.json`,
  };
}

interface UpstreamModel {
  description: string;
  endpointsRaw: string;
  icon: string;
  modelName: string;
  nameRule: number;
  status: number;
  tags: string;
  vendorName: string;
}

interface MetadataSyncSource {
  locale: string;
  models_url: string;
  vendors_url: string;
  version: string;
}

interface MetadataSyncField { field: string; local: unknown; upstream: unknown }

interface MetadataSyncCandidate {
  model_name: string;
  kind: string;
  scope: string;
  record_version: string;
  fields: MetadataSyncField[];
  upstream?: Record<string, unknown>;
  vendor_to_create?: string;
}

/** `fetchMetadataCatalog` — fetch, validate, and fingerprint the catalog. */
async function fetchMetadataCatalog(
  locale: string,
): Promise<{ source: MetadataSyncSource; models: Map<string, MetadataValues>; vendors: Map<string, VendorValue> }> {
  const resolved = normalizeLocale(locale);
  if (resolved === null) throw new Error('unsupported metadata language');
  const { modelsURL, vendorsURL } = getUpstreamURLs(resolved);
  const source: MetadataSyncSource = {
    locale: resolved,
    models_url: modelsURL,
    vendors_url: vendorsURL,
    version: '',
  };
  const signal = AbortSignal.timeout(parseIntEnv('SYNC_HTTP_TIMEOUT_SECONDS', 15) * 1000);
  const [modelsResult, vendorsResult] = await Promise.allSettled([
    fetchUpstreamJSON(modelsURL, signal),
    fetchUpstreamJSON(vendorsURL, signal),
  ]);
  if (modelsResult.status === 'rejected') {
    throw new Error(`fetch models (${resolved}, ${modelsURL}): ${
      modelsResult.reason instanceof Error ? modelsResult.reason.message : String(modelsResult.reason)
    }`);
  }
  if (vendorsResult.status === 'rejected') {
    throw new Error(`fetch vendors (${resolved}, ${vendorsURL}): ${
      vendorsResult.reason instanceof Error ? vendorsResult.reason.message : String(vendorsResult.reason)
    }`);
  }
  const modelsEnvelope = modelsResult.value;
  const vendorsEnvelope = vendorsResult.value;
  if (!modelsEnvelope.success || !vendorsEnvelope.success) {
    throw new Error('upstream metadata source reported failure');
  }
  const vendors = new Map<string, VendorValue>();
  for (const item of vendorsEnvelope.data) {
    const vendor = item as Record<string, unknown>;
    const name = typeof vendor['name'] === 'string' ? vendor['name'].trim() : '';
    if (name === '') continue;
    vendors.set(name, {
      id: 0,
      name,
      description: typeof vendor['description'] === 'string' ? vendor['description'] : '',
      icon: typeof vendor['icon'] === 'string' ? vendor['icon'] : '',
      status: typeof vendor['status'] === 'number' ? vendor['status'] : 0,
      created_time: 0,
      updated_time: 0,
    });
  }
  const models = new Map<string, MetadataValues>();
  for (const item of modelsEnvelope.data) {
    const model = item as Record<string, unknown>;
    const modelName = typeof model['model_name'] === 'string' ? model['model_name'] : '';
    if (modelName.trim() === '') continue;
    const rawEndpoints = model['endpoints'];
    let endpoints = '';
    if (rawEndpoints !== undefined && rawEndpoints !== null && rawEndpoints !== 'null') {
      const text = typeof rawEndpoints === 'string' ? rawEndpoints : JSON.stringify(rawEndpoints);
      try {
        const parsed: unknown = unmarshal(text);
        endpoints = typeof parsed === 'string' ? parsed : text;
      } catch {
        endpoints = text;
      }
    }
    const values: MetadataValues = {
      description: typeof model['description'] === 'string' ? model['description'] : '',
      icon: typeof model['icon'] === 'string' ? model['icon'] : '',
      tags: typeof model['tags'] === 'string' ? model['tags'] : '',
      vendor: typeof model['vendor_name'] === 'string' ? model['vendor_name'].trim() : '',
      endpoints,
      name_rule: typeof model['name_rule'] === 'number' ? model['name_rule'] : 0,
      status: typeof model['status'] === 'number' ? model['status'] : 0,
    };
    try {
      validateMetadataValues(values);
    } catch (error) {
      throw new Error(`model ${modelName}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (models.has(modelName)) throw new Error(`duplicate upstream model: ${modelName}`);
    models.set(modelName, values);
  }
  const encoded = marshal([
    source.locale,
    sortedMapJson(models, metadataValuesJson),
    sortedMapJson(vendors, vendorValueJson),
  ]);
  source.version = sha256Hex(encoded);
  return { source, models, vendors };
}

/** Go marshals `map[string]T` with sorted keys. */
function sortedMapJson<T>(
  map: Map<string, T>,
  encode: (value: T) => Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [...map.keys()].sort()) out[key] = encode(map.get(key)!);
  return out;
}

/**
 * `controller.enrichModels` — configured channels, live connections, square
 * states, matched names, endpoints and quota types for catalog rows.
 */
async function enrichModels(
  db: Db,
  engine: DatabaseEngine,
  rows: ModelMetaRow[],
  pricingSettings: PricingSettings,
): Promise<void> {
  if (rows.length === 0) return;
  const configured = await getConfiguredModelChannels(db);
  for (const metadata of rows) {
    metadata.has_metadata = metadata.id > 0;
    const channelIDs = new Set<number>();
    for (const [name, ids] of configured) {
      if (matchesName(metadata, name)) for (const id of ids) channelIDs.add(id);
    }
    metadata.configured_channel_count = channelIDs.size;
  }
  const connections = await getModelConnections(db, engine);
  await fillModelSquareStates(db, rows, configured, connections);
  for (const metadata of rows) {
    const channels = new Map<number, BoundChannel>();
    const groups = new Set<string>();
    const names = new Set<string>();
    const endpoints = new Set<string>();
    const quotas = new Set<number>();
    for (const connection of connections) {
      const name = connection.model;
      if (!matchesName(metadata, name)) continue;
      names.add(name);
      groups.add(connection.group);
      channels.set(connection.channel_id, { name: connection.channel_name, type: connection.channel_type });
      for (const endpoint of endpointTypesForChannel(connection.channel_type, connection.channel_settings, name)) {
        endpoints.add(endpoint);
      }
      // `model.GetModelQuotaTypes` answers from the pricing cache: one entry,
      // 1 for per-request pricing and 0 for per-token pricing.
      quotas.add(resolvePricing(name, 1, pricingSettings).kind === 'request' ? 1 : 0);
    }
    // The pricing cache also appends the metadata's own endpoint keys.
    if (metadata.endpoints.trim() !== '') {
      try {
        const parsed: unknown = unmarshal(metadata.endpoints);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'string' || (value !== null && typeof value === 'object')) endpoints.add(key);
          }
        }
      } catch {
        // Invalid metadata endpoints contribute nothing to the inference.
      }
    }
    metadata.bound_channels = undefined;
    metadata.enable_groups = undefined;
    metadata.supported_endpoints = undefined;
    metadata.quota_types = undefined;
    metadata.matched_models = undefined;
    metadata.matched_count = undefined;
    metadata.bound_channels = [...channels.values()].sort((a, b) =>
      a.name === b.name ? a.type - b.type : a.name < b.name ? -1 : 1,
    );
    metadata.enable_groups = [...groups].sort();
    metadata.supported_endpoints = [...endpoints].sort();
    metadata.quota_types = [...quotas].sort((a, b) => a - b);
    if (metadata.name_rule !== NAME_RULE_EXACT) {
      metadata.matched_models = [...names].sort();
      metadata.matched_count = names.size;
    }
  }
}

/** `model.DeleteModelMetadata`. */
async function deleteModelMetadata(
  database: DatabaseService,
  nodeSync: NodeSyncService,
  ids: number[],
  removeFromChannels: boolean,
  removePricing: boolean,
): Promise<{ deleted_count: number; updated_channels: number }> {
  const result = { deleted_count: 0, updated_channels: 0 };
  if (ids.length === 0 || ids.length > 1000) throw new Error('select between 1 and 1000 models');
  const selected = new Set<number>();
  for (const id of ids) {
    if (id <= 0) throw new Error('invalid model ID');
    selected.add(id);
  }
  const modelIDs = [...selected].sort((a, b) => a - b);
  const names = new Set<string>();
  const engine = database.mainSource.engine as DatabaseEngine;

  const deleteRecords = async (tx: Db): Promise<void> => {
    const lockCount = await lockForUpdate(tx, engine, 'models', buildInPlaceholders(modelIDs.length), modelIDs);
    const records = await tx.model.findMany({
      where: { id: { in: modelIDs }, deleted_at: null },
      orderBy: { id: 'asc' },
    });
    if (lockCount !== modelIDs.length && records.length !== modelIDs.length) {
      throw new Error('selected models changed; reload before deleting');
    }
    if (records.length !== modelIDs.length) {
      throw new Error('selected models changed; reload before deleting');
    }
    for (const record of records) {
      if (removeFromChannels && record.name_rule !== NAME_RULE_EXACT) {
        throw new Error('only exact-match models can be removed from channels');
      }
      names.add(record.model_name);
    }
    if (removeFromChannels) {
      await lockForUpdate(tx, engine, 'channels', '1 = 1');
      const channels = await tx.channel.findMany({
        select: { id: true, models: true, status: true, group: true, priority: true, weight: true, tag: true },
        orderBy: { id: 'asc' },
      });
      for (const channel of channels) {
        const models = channel.models.split(',');
        const remaining = models.filter((name) => !names.has(name.trim()));
        if (remaining.length === models.length) continue;
        const joined = remaining.join(',');
        await tx.channel.update({ where: { id: channel.id }, data: { models: joined } });
        await updateAbilities(tx, { ...channel, models: joined } as Channel);
        result.updated_channels += 1;
      }
    }
    await tx.model.updateMany({
      where: { id: { in: modelIDs } },
      data: { deleted_at: new Date() },
    });
    result.deleted_count = records.length;
  };

  if (removePricing) {
    // `mutateModelPricingOptions`: lock the pricing options, delete the
    // metadata records in the same transaction, then persist every option.
    await withMetadataMutex(async () => {
      await database.main.$transaction(async (tx) => {
        try {
          await tx.option.create({ data: { key: METADATA_LOCK_KEY, value: '' } });
        } catch (error) {
          if ((error as { code?: string }).code !== 'P2002') throw error;
        }
        await lockForUpdate(tx, engine, 'options', `${quoteIdentifier(engine, 'key')} = ?`, [METADATA_LOCK_KEY]);
        const pricingRows = await tx.option.findMany({
          where: { key: { in: MODEL_PRICING_OPTION_KEYS } },
          select: { key: true, value: true },
        });
        await lockForUpdate(tx, engine, 'options', `${quoteIdentifier(engine, 'key')} IN (${MODEL_PRICING_OPTION_KEYS.map(() => '?').join(', ')})`, MODEL_PRICING_OPTION_KEYS);
        const values = new Map<string, Record<string, Record<string, unknown>>>();
        const existing = new Set<string>();
        for (const key of MODEL_PRICING_OPTION_KEYS) values.set(key, {});
        for (const row of pricingRows) {
          const parsed: unknown = unmarshal(row.value);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`${row.key} must be a JSON object`);
          }
          values.set(row.key, parsed as Record<string, Record<string, unknown>>);
          existing.add(row.key);
        }
        await deleteRecords(tx);
        for (const entries of values.values()) {
          for (const name of names) delete entries[name];
        }
        // Go first creates missing keys with its built-in pricing defaults and
        // then writes every key; the defaults are not ported here, so absent
        // keys are left absent rather than being blanked.
        for (const key of MODEL_PRICING_OPTION_KEYS) {
          if (!existing.has(key)) continue;
          await tx.option.update({ where: { key }, data: { value: marshal(values.get(key)!, true) } });
        }
      });
      await nodeSync.bump(SYNC_TOPIC_OPTIONS);
    });
    await nodeSync.bump(SYNC_TOPIC_MODELS_VALUE);
  } else {
    await metadataTransaction(database, nodeSync, deleteRecords);
  }
  if (result.updated_channels > 0) {
    await nodeSync.bump(SYNC_TOPIC_CHANNELS);
  }
  return result;
}

function buildInPlaceholders(count: number): string {
  return `id IN (${new Array<string>(count).fill('?').join(', ')})`;
}

// ---------------------------------------------------------------------------
// Handlers (`controller/model_meta.go`)
// ---------------------------------------------------------------------------

interface ModelMetaBody {
  id?: unknown;
  model_name?: unknown;
  description?: unknown;
  icon?: unknown;
  tags?: unknown;
  vendor_id?: unknown;
  endpoints?: unknown;
  status?: unknown;
  sync_official?: unknown;
  name_rule?: unknown;
  created_time?: unknown;
  updated_time?: unknown;
}

function bindModelMeta(body: unknown): ModelMetaRow & { created_time: bigint | number; updated_time: bigint | number } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('EOF');
  const object = body as ModelMetaBody;
  const stringField = (value: unknown): string => (typeof value === 'string' ? value : '');
  const numberField = (value: unknown): number => (typeof value === 'number' ? value : 0);
  return {
    id: numberField(object.id),
    model_name: stringField(object.model_name),
    description: stringField(object.description),
    icon: stringField(object.icon),
    tags: stringField(object.tags),
    vendor_id: numberField(object.vendor_id),
    endpoints: stringField(object.endpoints),
    status: numberField(object.status),
    sync_official: numberField(object.sync_official),
    created_time: numberField(object.created_time),
    updated_time: numberField(object.updated_time),
    name_rule: numberField(object.name_rule),
    has_metadata: false,
    configured_channel_count: 0,
    square_state: '',
  };
}

function roleOf(res: Response): number {
  const role = res.locals['role'];
  return typeof role === 'number' ? role : Number(role ?? 0);
}

async function auditManage(
  auditLog: AuditLogService,
  req: Request,
  res: Response,
  action: string,
  params: Record<string, unknown>,
): Promise<void> {
  const identity = getAuthIdentity(res);
  if (identity) await auditLog.recordManageAudit(req, res, identity.userId, 0, action, params);
}

@Controller('api/models')
@UseGuards(AdminAuthGuard)
export class ModelMetaController {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** `GetAllModelsMeta` — `GET /api/models/`. */
  @Get()
  async getAllModelsMeta(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    await this.listModelsMeta(res, req, '', '');
  }

  /** `SearchModelsMeta` — `GET /api/models/search`. */
  @Get('search')
  async searchModelsMeta(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    await this.listModelsMeta(res, req, queryValue(req, 'keyword'), queryValue(req, 'vendor'));
  }

  /** `SyncUpstreamPreview` — `GET /api/models/sync_upstream/preview`. */
  @Get('sync_upstream/preview')
  async syncUpstreamPreview(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const { source, models, vendors: upstreamVendors } = await fetchMetadataCatalog(queryValue(req, 'locale'));
      const db = this.database.main as Db;
      const { locals, vendors } = await getMetadataSyncState(db);
      const missing = await getMissingModels(db);
      const siteNames = new Set<string>();
      const allNames = new Set<string>();
      for (const name of locals.keys()) {
        siteNames.add(name);
        allNames.add(name);
      }
      for (const name of missing) {
        siteNames.add(name);
        allNames.add(name);
      }
      for (const name of models.keys()) allNames.add(name);
      const names = [...allNames].sort();
      const vendorByID = new Map<number, VendorValue>();
      for (const vendor of vendors.values()) vendorByID.set(vendor.id, vendor);
      const candidates: MetadataSyncCandidate[] = [];
      for (const name of names) {
        const candidate: MetadataSyncCandidate = {
          model_name: name,
          kind: 'create',
          scope: siteNames.has(name) ? 'site' : 'catalog',
          record_version: '',
          fields: [],
        };
        const local = locals.get(name) ?? null;
        const up = models.get(name);
        if (up === undefined) {
          candidate.kind = 'missing_upstream';
          candidates.push(candidate);
          continue;
        }
        candidate.upstream = metadataValuesJson(up);
        const localVendor = local !== null ? vendorByID.get(local.vendor_id) ?? null : null;
        candidate.record_version = metadataRecordVersion(
          local,
          localVendor,
          findMetadataVendor(vendors, up.vendor) ?? null,
        );
        if (local !== null && local.sync_official === 0) {
          candidate.kind = 'blocked';
          candidates.push(candidate);
          continue;
        }
        if (up.vendor !== '' && findMetadataVendor(vendors, up.vendor) === undefined) {
          if (!upstreamVendors.has(up.vendor)) {
            candidate.kind = 'missing_vendor';
            candidates.push(candidate);
            continue;
          }
          candidate.vendor_to_create = up.vendor;
        }
        const localValues: MetadataValues = {
          description: '',
          icon: '',
          tags: '',
          vendor: '',
          endpoints: '',
          name_rule: 0,
          status: 0,
        };
        if (local !== null) {
          candidate.kind = 'update';
          localValues.description = local.description;
          localValues.icon = local.icon;
          localValues.tags = local.tags;
          localValues.endpoints = local.endpoints;
          localValues.name_rule = local.name_rule;
          localValues.status = local.status;
          if (localVendor !== null) localValues.vendor = localVendor.name;
        }
        const localFields = unmarshal(marshal(localValues)) as Record<string, unknown>;
        const upFields = unmarshal(marshal(candidate.upstream)) as Record<string, unknown>;
        for (const field of METADATA_SYNC_FIELDS) {
          if (local === null || localFields[field] !== upFields[field]) {
            candidate.fields.push({ field, local: localFields[field] ?? null, upstream: upFields[field] ?? null });
          }
        }
        if (local !== null && candidate.fields.length === 0) candidate.kind = 'unchanged';
        candidates.push(candidate);
      }
      apiSuccess(res, { source, candidates });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `SyncUpstreamModels` — `POST /api/models/sync_upstream`. */
  @Post('sync_upstream')
  async syncUpstreamModels(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let body: Record<string, unknown>;
    try {
      body = (await this.readBody(req)) as Record<string, unknown>;
    } catch (error) {
      res.status(400).json({ success: false, message: 'Preview and select metadata changes before applying' });
      return;
    }
    const locale = typeof body['locale'] === 'string' ? body['locale'] : '';
    const sourceVersion = typeof body['source_version'] === 'string' ? body['source_version'] : '';
    const rawSelections = Array.isArray(body['selections']) ? body['selections'] : [];
    if (rawSelections.length === 0 || sourceVersion === '') {
      res.status(400).json({ success: false, message: 'Preview and select metadata changes before applying' });
      return;
    }
    try {
      const { models, vendors } = await fetchMetadataCatalog(locale);
      const sourceVersionNow = await currentCatalogVersion(locale);
      if (sourceVersionNow !== sourceVersion) {
        res.status(409).json({ success: false, message: 'Upstream metadata changed; preview again' });
        return;
      }
      const updates: MetadataSyncUpdate[] = [];
      for (const raw of rawSelections) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          res.status(400).json({ success: false, message: 'Preview and select metadata changes before applying' });
          return;
        }
        const selection = raw as Record<string, unknown>;
        const modelName = typeof selection['model_name'] === 'string' ? selection['model_name'] : '';
        const values = models.get(modelName);
        if (values === undefined) {
          res.status(409).json({ success: false, message: 'Selected upstream model is no longer available' });
          return;
        }
        updates.push({
          selection: {
            model_name: modelName,
            record_version: typeof selection['record_version'] === 'string' ? selection['record_version'] : '',
            create: selection['create'] === true,
            fields: Array.isArray(selection['fields'])
              ? selection['fields'].filter((field): field is string => typeof field === 'string')
              : null,
          },
          values,
        });
      }
      const result = await applyMetadataSync(this.database, this.nodeSync, updates, vendors);
      await auditManage(this.auditLog, req, res, 'model.metadata.sync', {
        created_models: result.created_models,
        updated_models: result.updated_models,
        created_vendors: result.created_vendors,
      });
      apiSuccess(res, result);
    } catch (error) {
      if (error instanceof MetadataSyncConflictError) {
        res.status(409).json({ success: false, message: error.message });
        return;
      }
      res.status(400).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** `BatchDeleteModelMeta` — `POST /api/models/delete`. */
  @Post('delete')
  async batchDeleteModelMeta(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let body: Record<string, unknown>;
    try {
      body = (await this.readBody(req)) as Record<string, unknown>;
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const modelIDs = Array.isArray(body['model_ids'])
      ? body['model_ids'].filter((id): id is number => typeof id === 'number')
      : [];
    const removeFromChannels = body['remove_from_channels'] === true;
    const removePricing = body['remove_pricing'] === true;
    if (removePricing && roleOf(res) !== ROLE_ROOT_USER) {
      res.status(403).json({ success: false, message: 'Model pricing is managed by a super administrator.' });
      return;
    }
    try {
      const result = await deleteModelMetadata(this.database, this.nodeSync, modelIDs, removeFromChannels, removePricing);
      await auditManage(this.auditLog, req, res, 'model.delete_batch', {
        model_ids: modelIDs,
        remove_from_channels: removeFromChannels,
        remove_pricing: removePricing,
        updated_channels: result.updated_channels,
      });
      apiSuccess(res, result);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `GetMissingModels` — `GET /api/models/missing`. */
  @Get('missing')
  async missingModels(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const missing = await getMissingModels(this.database.main as Db);
      res.status(200).json({ success: true, data: missing });
    } catch (error) {
      res.status(200).json({
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** `GetModelMeta` — `GET /api/models/:id`. */
  @Get(':id')
  async getModelMeta(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const idStr = String(req.params['id'] ?? '');
    const id = atoi(idStr);
    if (id === null) {
      apiError(res, new Error(`strconv.Atoi: parsing "${idStr}": invalid syntax`));
      return;
    }
    try {
      const db = this.database.main as Db;
      const row = await db.model.findFirst({ where: { id, deleted_at: null } });
      if (row === null) throw new Error('record not found');
      const metadata = rowToModelMeta(row);
      const engine = this.database.mainSource.engine as DatabaseEngine;
      await enrichModels(db, engine, [metadata], await loadPricingSettings(db));
      apiSuccess(res, modelRecordJson(metadata));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `CreateModelMeta` — `POST /api/models/`. */
  @Post()
  async createModelMeta(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let metadata: ModelMetaRow;
    try {
      metadata = bindModelMeta(await this.readBody(req));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (metadata.model_name === '') {
      apiErrorT(res, 'Model name cannot be empty');
      return;
    }
    try {
      validateMetadataValues(metadata);
      if (await isModelNameDuplicated(this.database.main as Db, 0, metadata.model_name)) {
        apiErrorT(res, 'Model name already exists');
        return;
      }
      const now = nowSeconds();
      metadata.created_time = now;
      metadata.updated_time = now;
      await metadataTransaction(this.database, this.nodeSync, async (tx) => {
        await validateModelVendor(tx, metadata.vendor_id);
        const created = await tx.model.create({
          data: {
            model_name: metadata.model_name,
            description: metadata.description,
            icon: metadata.icon,
            tags: metadata.tags,
            vendor_id: metadata.vendor_id,
            endpoints: metadata.endpoints,
            status: metadata.status,
            sync_official: metadata.sync_official,
            created_time: now,
            updated_time: now,
            name_rule: metadata.name_rule,
          },
        });
        metadata.id = created.id;
      });
      // `model.RefreshPricing` re-reads the pricing options into a process
      // cache; this port loads pricing settings per request, so there is
      // nothing to refresh.
      metadata.has_metadata = metadata.id > 0;
      apiSuccess(res, modelRecordJson(metadata));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `UpdateModelMeta` — `PUT /api/models/`. */
  @Put()
  async updateModelMeta(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const statusOnly = queryValue(req, 'status_only') === 'true';
    let metadata: ModelMetaRow;
    try {
      metadata = bindModelMeta(await this.readBody(req));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (metadata.id === 0) {
      apiErrorT(res, 'Missing model ID');
      return;
    }
    try {
      const db = this.database.main as Db;
      if (statusOnly) {
        if (metadata.status !== 0 && metadata.status !== 1) {
          apiErrorMsg(res, 'invalid catalog visibility');
          return;
        }
        await db.model.updateMany({ where: { id: metadata.id }, data: { status: metadata.status } });
        await this.nodeSync.bump(SYNC_TOPIC_MODELS_VALUE);
      } else {
        if (metadata.model_name.trim() === '') {
          apiErrorT(res, 'Model name cannot be empty');
          return;
        }
        validateMetadataValues(metadata);
        if (await isModelNameDuplicated(db, metadata.id, metadata.model_name)) {
          apiErrorT(res, 'Model name already exists');
          return;
        }
        const updatedTime = nowSeconds();
        await metadataTransaction(this.database, this.nodeSync, async (tx) => {
          await validateModelVendor(tx, metadata.vendor_id);
          await tx.model.updateMany({
            where: { id: metadata.id },
            data: {
              model_name: metadata.model_name,
              description: metadata.description,
              icon: metadata.icon,
              tags: metadata.tags,
              vendor_id: metadata.vendor_id,
              endpoints: metadata.endpoints,
              status: metadata.status,
              sync_official: metadata.sync_official,
              name_rule: metadata.name_rule,
              updated_time: updatedTime,
            },
          });
        });
        metadata.updated_time = updatedTime;
      }
      metadata.has_metadata = metadata.id > 0;
      apiSuccess(res, modelRecordJson(metadata));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `DeleteModelMeta` — `DELETE /api/models/:id`. */
  @Delete(':id')
  async deleteModelMeta(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const idStr = String(req.params['id'] ?? '');
    const id = atoi(idStr);
    if (id === null) {
      apiError(res, new Error(`strconv.Atoi: parsing "${idStr}": invalid syntax`));
      return;
    }
    let removeFromChannels: boolean;
    let removePricing: boolean;
    try {
      removeFromChannels = parseBool(queryValue(req, 'remove_from_channels') || 'false');
      removePricing = parseBool(queryValue(req, 'remove_pricing') || 'false');
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (removePricing && roleOf(res) !== ROLE_ROOT_USER) {
      res.status(403).json({ success: false, message: 'Model pricing is managed by a super administrator.' });
      return;
    }
    try {
      const result = await deleteModelMetadata(this.database, this.nodeSync, [id], removeFromChannels, removePricing);
      await auditManage(this.auditLog, req, res, 'model.delete', {
        model_ids: [id],
        remove_from_channels: removeFromChannels,
        remove_pricing: removePricing,
        updated_channels: result.updated_channels,
      });
      apiSuccess(res, result);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async readBody(req: Request): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    const text = Buffer.concat(chunks).toString('utf8');
    if (text === '') throw new Error('EOF');
    return unmarshal(text);
  }

  /** `listModelsMeta` — shared by list and search, square-state aware. */
  private async listModelsMeta(res: Response, req: Request, keyword: string, vendor: string): Promise<void> {
    try {
      const squareState = queryValue(req, 'square_state');
      if (!MODEL_SQUARE_STATES.includes(squareState)) {
        res.status(400).json({ success: false, message: 'Invalid model square state' });
        return;
      }
      const pageInfo = getPageQuery(req.query as Record<string, unknown>);
      if (squareState !== '' && (pageInfo.page < 1 || pageInfo.page_size < 1)) {
        res.status(400).json({ success: false, message: 'Invalid pagination' });
        return;
      }
      let offset = (pageInfo.page - 1) * pageInfo.page_size;
      let limit = pageInfo.page_size;
      if (squareState !== '') {
        // Visibility depends on live channels and metadata rules. Filter the
        // enriched candidate set before counting and paginating the results.
        offset = 0;
        limit = -1;
      }
      const db = this.database.main as Db;
      const includeChannelModels = queryValue(req, 'include_channel_models') === 'true';
      const status = queryValue(req, 'status');
      const syncOfficial = queryValue(req, 'sync_official');
      let rows: ModelMetaRow[];
      let total: number;
      if (includeChannelModels) {
        rows = [];
        total = 0;
        const result = await searchModelsWithChannels(db, keyword, vendor, status, syncOfficial, offset, limit);
        rows = result.rows;
        total = result.total;
      } else {
        const result = await searchModels(db, keyword, vendor, status, syncOfficial, offset, limit);
        rows = result.rows;
        total = result.total;
      }
      await enrichModels(db, this.database.mainSource.engine as DatabaseEngine, rows, await loadPricingSettings(db));
      if (squareState !== '') {
        const filtered = rows.filter((metadata) => metadata.square_state === squareState);
        total = filtered.length;
        let start = filtered.length;
        if (pageInfo.page - 1 <= Math.floor(filtered.length / pageInfo.page_size)) {
          start = (pageInfo.page - 1) * pageInfo.page_size;
        }
        const end = Math.min(start + pageInfo.page_size, filtered.length);
        rows = filtered.slice(start, end);
      }
      let vendorCounts: Record<string, number> | null;
      try {
        const counts = await getVendorModelCounts(db);
        vendorCounts = {};
        for (const [vendorId, count] of counts) vendorCounts[String(vendorId)] = count;
      } catch {
        vendorCounts = null; // Go ignores the error and writes the nil map as null.
      }
      apiSuccess(res, {
        items: rows.map(modelRecordJson),
        total,
        page: pageInfo.page,
        page_size: pageInfo.page_size,
        vendor_counts: vendorCounts,
      });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }
}

// Keep the unused-helper contract of `listModelsMeta` identical to Go: the
// channel search is a separate model-layer function.
async function searchModelsWithChannels(
  db: Db,
  keyword: string,
  vendor: string,
  status: string,
  syncOfficial: string,
  offset: number,
  limit: number,
): Promise<{ rows: ModelMetaRow[]; total: number }> {
  const { rows } = await searchModels(db, keyword, vendor, status, syncOfficial, 0, -1);
  const statusFilter = parseModelStatusFilter(status);
  const syncFilter = parseModelSyncFilter(syncOfficial);
  if (!statusFilter.ok && !syncFilter.ok && (vendor === '' || vendor === '0')) {
    const configured = await getConfiguredModelChannels(db);
    const exactNames = await db.model.findMany({
      where: { name_rule: NAME_RULE_EXACT, deleted_at: null },
      select: { model_name: true },
    });
    for (const row of exactNames) configured.delete(row.model_name);
    const lowerKeyword = keyword.toLowerCase();
    const names = [...configured.keys()]
      .filter((name) => keyword === '' || name.toLowerCase().includes(lowerKeyword))
      .sort();
    for (const name of names) {
      rows.push({
        id: 0,
        model_name: name,
        description: '',
        icon: '',
        tags: '',
        vendor_id: 0,
        endpoints: '',
        status: 0,
        sync_official: 0,
        created_time: 0,
        updated_time: 0,
        name_rule: NAME_RULE_EXACT,
        has_metadata: false,
        configured_channel_count: 0,
        square_state: '',
      });
    }
  }
  const total = rows.length;
  if (offset < 0) offset = 0;
  if (offset >= total) return { rows: [], total };
  const end = limit >= 0 && limit < total - offset ? offset + limit : total;
  return { rows: rows.slice(offset, end), total };
}

/** `SyncUpstreamModels` re-fetches the catalog, so the version check compares
 * against the fingerprint of a second, fresh fetch of the same URLs. */
async function currentCatalogVersion(locale: string): Promise<string> {
  const { source } = await fetchMetadataCatalog(locale);
  return source.version;
}

export { getPageQuery, metadataRecordVersion, metadataTransaction, nowSeconds, sha256Hex, validateVendorMetadataRow, vendorValueJson, vendorRecordVersion };
export type { VendorValue, Db };
