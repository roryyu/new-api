import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../db/database';
import { PricingService, type PricingRow, type PricingVendorRow } from './pricing';

/** Raw `quota_data` aggregate rows; Prisma returns BIGINT columns as bigint. */
interface RawRankingQuotaTotal {
  model_name: unknown;
  total_tokens: bigint | number | null;
}

interface RawRankingQuotaBucket {
  model_name: unknown;
  bucket: bigint | number | null;
  tokens: bigint | number | null;
}

/** `model/usedata_rankings.go` — quota_data aggregates in the main database. */
interface RankingQuotaTotal {
  model_name: string;
  total_tokens: number;
}

interface RankingQuotaBucket {
  model_name: string;
  bucket: number;
  tokens: number;
}

export interface RankedModel {
  rank: number;
  previous_rank?: number;
  model_name: string;
  vendor: string;
  vendor_icon?: string;
  category: string;
  total_tokens: number;
  share: number;
  growth_pct: number;
}

export interface RankedVendor {
  rank: number;
  vendor: string;
  vendor_icon?: string;
  total_tokens: number;
  share: number;
  growth_pct: number;
  models_count: number;
  top_model: string;
}

export interface RankingMover {
  model_name: string;
  vendor: string;
  vendor_icon?: string;
  rank_delta: number;
  current_rank: number;
  growth_pct: number;
}

export interface ModelHistoryPoint {
  ts: string;
  label: string;
  model: string;
  vendor: string;
  tokens: number;
}

export interface ModelHistoryModel {
  name: string;
  vendor: string;
  total: number;
}

export interface ModelHistorySeries {
  points: ModelHistoryPoint[];
  models: ModelHistoryModel[];
  buckets: number;
}

export interface VendorSharePoint {
  ts: string;
  label: string;
  vendor: string;
  share: number;
  tokens: number;
}

export interface VendorShareVendor {
  name: string;
  total: number;
  share: number;
}

export interface VendorShareSeries {
  points: VendorSharePoint[];
  vendors: VendorShareVendor[];
  buckets: number;
}

export interface RankingsResponse {
  models: RankedModel[];
  vendors: RankedVendor[];
  top_movers: RankingMover[];
  top_droppers: RankingMover[];
  models_history: ModelHistorySeries;
  vendor_share_history: VendorShareSeries;
}

interface RankingPeriodConfig {
  id: string;
  durationSeconds: number;
  bucketSize: number;
  labelLayout: 'day' | 'time';
  hasPrevious: boolean;
}

interface RankingModelMeta {
  vendor: string;
  vendorIcon: string;
}

interface VendorAggregate {
  name: string;
  icon: string;
  totalTokens: number;
  previousTokens: number;
  models: Set<string>;
  topModel: string;
  topModelTokens: number;
}

const RANKING_CACHE_TTL_MS = 5 * 60_000;
const RANKING_LEADERBOARD_LIMIT = 20;
const RANKING_HISTORY_LIMIT = 10;
const RANKING_VENDOR_LIMIT = 5;
const RANKING_MOVER_LIMIT = 6;
const RANKING_OTHERS_LABEL = 'Others';
const RANKING_UNKNOWN_VENDOR = 'Unknown';
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

@Injectable()
export class RankingsService {
  private readonly cache = new Map<string, { expiresAt: number; data: RankingsResponse }>();

  constructor(
    private readonly database: DatabaseService,
    private readonly pricing: PricingService,
  ) {}

  /** `service/rankings.go:138` `GetRankingsSnapshot`. */
  async snapshot(period: string): Promise<RankingsResponse> {
    const config = rankingConfig(period);
    const now = Date.now();
    const cached = this.cache.get(config.id);
    if (cached !== undefined && now < cached.expiresAt) return cached.data;

    const data = await this.build(config);

    this.cache.set(config.id, { expiresAt: Date.now() + RANKING_CACHE_TTL_MS, data });
    return data;
  }

  private async build(config: RankingPeriodConfig): Promise<RankingsResponse> {
    const now = Math.floor(Date.now() / 1000);
    const [startTime, endTime] = rankingTimeRange(config, now);
    const currentTotals = await this.quotaTotals(startTime, endTime);
    const currentBuckets = await this.quotaBuckets(startTime, endTime, config.bucketSize);
    let previousTotals: RankingQuotaTotal[] = [];
    if (config.hasPrevious) {
      const [previousStart, previousEnd] = previousRankingTimeRange(config, startTime);
      previousTotals = await this.quotaTotals(previousStart, previousEnd);
    }

    const meta = await this.modelMeta();
    const totalTokens = currentTotals.reduce((sum, item) => sum + item.total_tokens, 0);
    const previousRankByModel = rankMap(previousTotals);
    const previousTokensByModel = tokenMap(previousTotals);

    const rankedModels = buildRankedModels(currentTotals, totalTokens, previousRankByModel, previousTokensByModel, meta, config.hasPrevious);
    const vendors = buildRankedVendors(currentTotals, previousTotals, totalTokens, meta, config.hasPrevious);
    const modelHistory = buildModelHistory(currentBuckets, currentTotals, meta, config);
    const vendorHistory = buildVendorShareHistory(currentBuckets, vendors, totalTokens, meta, config);
    const [movers, droppers] = buildRankingMovers(rankedModels);

    return {
      models: limit(rankedModels, RANKING_LEADERBOARD_LIMIT),
      vendors,
      top_movers: limit(movers, RANKING_MOVER_LIMIT),
      top_droppers: limit(droppers, RANKING_MOVER_LIMIT),
      models_history: modelHistory,
      vendor_share_history: vendorHistory,
    };
  }

  private async quotaTotals(startTime: number, endTime: number): Promise<RankingQuotaTotal[]> {
    const conditions: string[] = ["model_name <> ''"];
    if (startTime > 0) conditions.push(`created_at >= ${startTime}`);
    if (endTime > 0) conditions.push(`created_at <= ${endTime}`);
    // rankingConfig validates these numbers, so they are internal integers and
    // not client input; interpolating them keeps one SQL shape across dialects.
    const rows = await this.database.main.$queryRawUnsafe<RawRankingQuotaTotal[]>(
      `SELECT model_name, SUM(token_used) AS total_tokens FROM quota_data WHERE ${conditions.join(' AND ')} GROUP BY model_name HAVING SUM(token_used) > 0 ORDER BY total_tokens DESC`,
    );
    return rows.map((row) => ({ model_name: String(row.model_name), total_tokens: toNumber(row.total_tokens) }));
  }

  private async quotaBuckets(startTime: number, endTime: number, bucketSize: number): Promise<RankingQuotaBucket[]> {
    const size = bucketSize > 0 ? bucketSize : 3600;
    // Go branches on the dialect because MySQL `/` keeps decimals while the
    // other engines do integer division on integer columns.
    const bucketExpr = this.database.mainSource.engine === 'mysql'
      ? `FLOOR(created_at / ${size}) * ${size}`
      : `(created_at / ${size}) * ${size}`;
    const conditions: string[] = ["model_name <> ''"];
    if (startTime > 0) conditions.push(`created_at >= ${startTime}`);
    if (endTime > 0) conditions.push(`created_at <= ${endTime}`);
    const rows = await this.database.main.$queryRawUnsafe<RawRankingQuotaBucket[]>(
      `SELECT model_name, ${bucketExpr} AS bucket, SUM(token_used) AS tokens FROM quota_data WHERE ${conditions.join(' AND ')} GROUP BY model_name, ${bucketExpr} HAVING SUM(token_used) > 0 ORDER BY bucket ASC`,
    );
    return rows.map((row) => ({
      model_name: String(row.model_name),
      bucket: toNumber(row.bucket),
      tokens: toNumber(row.tokens),
    }));
  }

  /** `service/rankings.go:237` `buildRankingModelMeta` — vendor first, owner fallback. */
  private async modelMeta(): Promise<Map<string, RankingModelMeta>> {
    const { pricing, vendors } = await this.pricing.get();
    const vendorById = new Map<number, PricingVendorRow>(vendors.map((vendor) => [vendor.id, vendor]));
    const meta = new Map<string, RankingModelMeta>();
    for (const row of pricing as PricingRow[]) {
      const item: RankingModelMeta = { vendor: RANKING_UNKNOWN_VENDOR, vendorIcon: '' };
      const vendor = vendorById.get(row.vendor_id ?? 0);
      if (vendor !== undefined) {
        item.vendor = vendor.name;
        item.vendorIcon = vendor.icon ?? '';
      } else if ((row.owner_by ?? '') !== '') {
        item.vendor = row.owner_by;
      }
      meta.set(row.model_name, item);
    }
    return meta;
  }
}

function toNumber(value: bigint | number | null): number {
  if (value === null) return 0;
  return typeof value === 'bigint' ? Number(value) : value;
}

/** `service/rankings.go:167` `rankingConfig`. */
function rankingConfig(period: string): RankingPeriodConfig {
  switch (period) {
    case '':
    case 'week':
      return { id: 'week', durationSeconds: 7 * 86400, bucketSize: 86400, labelLayout: 'day', hasPrevious: true };
    case 'today':
      return { id: 'today', durationSeconds: 86400, bucketSize: 3600, labelLayout: 'time', hasPrevious: true };
    case 'month':
      return { id: 'month', durationSeconds: 30 * 86400, bucketSize: 86400, labelLayout: 'day', hasPrevious: true };
    case 'year':
      return { id: 'year', durationSeconds: 365 * 86400, bucketSize: 7 * 86400, labelLayout: 'day', hasPrevious: true };
    default:
      throw new Error(`invalid ranking period: ${period}`);
  }
}

function rankingTimeRange(config: RankingPeriodConfig, now: number): [number, number] {
  if (config.durationSeconds <= 0) return [0, now];
  return [now - config.durationSeconds, now];
}

function previousRankingTimeRange(config: RankingPeriodConfig, currentStart: number): [number, number] {
  return [currentStart - config.durationSeconds, currentStart - 1];
}

function modelMeta(modelName: string, meta: Map<string, RankingModelMeta>): RankingModelMeta {
  const item = meta.get(modelName);
  if (item !== undefined && item.vendor !== '') return item;
  return { vendor: RANKING_UNKNOWN_VENDOR, vendorIcon: '' };
}

function buildRankedModels(
  totals: RankingQuotaTotal[],
  totalTokens: number,
  previousRanks: Map<string, number>,
  previousTokens: Map<string, number>,
  meta: Map<string, RankingModelMeta>,
  showGrowth: boolean,
): RankedModel[] {
  const rows: RankedModel[] = [];
  for (const [index, item] of totals.entries()) {
    const itemMeta = modelMeta(item.model_name, meta);
    const previousRank = previousRanks.get(item.model_name);
    rows.push({
      rank: index + 1,
      previous_rank: previousRank,
      model_name: item.model_name,
      vendor: itemMeta.vendor,
      vendor_icon: itemMeta.vendorIcon === '' ? undefined : itemMeta.vendorIcon,
      category: 'all',
      total_tokens: item.total_tokens,
      share: rankingShare(item.total_tokens, totalTokens),
      growth_pct: showGrowth ? rankingGrowthPct(item.total_tokens, previousTokens.get(item.model_name) ?? 0) : 0,
    });
  }
  return rows;
}

function buildRankedVendors(
  currentTotals: RankingQuotaTotal[],
  previousTotals: RankingQuotaTotal[],
  totalTokens: number,
  meta: Map<string, RankingModelMeta>,
  showGrowth: boolean,
): RankedVendor[] {
  const aggregates = new Map<string, VendorAggregate>();
  for (const item of currentTotals) {
    const itemMeta = modelMeta(item.model_name, meta);
    const agg = ensureVendorAggregate(aggregates, itemMeta);
    agg.totalTokens += item.total_tokens;
    agg.models.add(item.model_name);
    if (item.total_tokens > agg.topModelTokens) {
      agg.topModel = item.model_name;
      agg.topModelTokens = item.total_tokens;
    }
  }
  for (const item of previousTotals) {
    const itemMeta = modelMeta(item.model_name, meta);
    const agg = ensureVendorAggregate(aggregates, itemMeta);
    agg.previousTokens += item.total_tokens;
  }

  const rows: RankedVendor[] = [];
  for (const agg of aggregates.values()) {
    if (agg.totalTokens <= 0) continue;
    rows.push({
      rank: 0,
      vendor: agg.name,
      vendor_icon: agg.icon === '' ? undefined : agg.icon,
      total_tokens: agg.totalTokens,
      share: rankingShare(agg.totalTokens, totalTokens),
      growth_pct: showGrowth ? rankingGrowthPct(agg.totalTokens, agg.previousTokens) : 0,
      models_count: agg.models.size,
      top_model: agg.topModel,
    });
  }
  rows.sort((left, right) => {
    if (left.total_tokens === right.total_tokens) return left.vendor < right.vendor ? -1 : left.vendor > right.vendor ? 1 : 0;
    return right.total_tokens - left.total_tokens;
  });
  for (const [index, row] of rows.entries()) row.rank = index + 1;
  return rows;
}

function ensureVendorAggregate(aggregates: Map<string, VendorAggregate>, meta: RankingModelMeta): VendorAggregate {
  const name = meta.vendor === '' ? RANKING_UNKNOWN_VENDOR : meta.vendor;
  let agg = aggregates.get(name);
  if (agg === undefined) {
    agg = { name, icon: meta.vendorIcon, totalTokens: 0, previousTokens: 0, models: new Set(), topModel: '', topModelTokens: 0 };
    aggregates.set(name, agg);
  }
  if (agg.icon === '' && meta.vendorIcon !== '') agg.icon = meta.vendorIcon;
  return agg;
}

function buildModelHistory(
  buckets: RankingQuotaBucket[],
  totals: RankingQuotaTotal[],
  meta: Map<string, RankingModelMeta>,
  config: RankingPeriodConfig,
): ModelHistorySeries {
  const topModels = new Set<string>();
  const models: ModelHistoryModel[] = [];
  let otherTotal = 0;
  for (const [index, item] of totals.entries()) {
    if (index < RANKING_HISTORY_LIMIT) {
      topModels.add(item.model_name);
      const itemMeta = modelMeta(item.model_name, meta);
      models.push({ name: item.model_name, vendor: itemMeta.vendor, total: item.total_tokens });
      continue;
    }
    otherTotal += item.total_tokens;
  }
  if (otherTotal > 0) models.push({ name: RANKING_OTHERS_LABEL, vendor: 'Various', total: otherTotal });

  const bucketSet = new Set<number>();
  const tokensByBucketAndModel = new Map<number, Map<string, number>>();
  for (const item of buckets) {
    let modelName = item.model_name;
    if (!topModels.has(modelName)) modelName = RANKING_OTHERS_LABEL;
    bucketSet.add(item.bucket);
    const byModel = tokensByBucketAndModel.get(item.bucket) ?? new Map<string, number>();
    byModel.set(modelName, (byModel.get(modelName) ?? 0) + item.tokens);
    tokensByBucketAndModel.set(item.bucket, byModel);
  }

  const sortedBuckets = [...bucketSet].sort((left, right) => left - right);
  const points: ModelHistoryPoint[] = [];
  for (const bucket of sortedBuckets) {
    for (const historyModel of models) {
      const tokens = tokensByBucketAndModel.get(bucket)?.get(historyModel.name) ?? 0;
      if (tokens <= 0) continue;
      points.push({
        ts: bucketTs(bucket),
        label: bucketLabel(bucket, config),
        model: historyModel.name,
        vendor: historyModel.vendor,
        tokens,
      });
    }
  }
  return { points, models, buckets: sortedBuckets.length };
}

function buildVendorShareHistory(
  buckets: RankingQuotaBucket[],
  vendors: RankedVendor[],
  totalTokens: number,
  meta: Map<string, RankingModelMeta>,
  config: RankingPeriodConfig,
): VendorShareSeries {
  const topVendors = new Set<string>();
  const vendorRows: VendorShareVendor[] = [];
  let otherTotal = 0;
  for (const [index, vendor] of vendors.entries()) {
    if (index < RANKING_VENDOR_LIMIT) {
      topVendors.add(vendor.vendor);
      vendorRows.push({ name: vendor.vendor, total: vendor.total_tokens, share: vendor.share });
      continue;
    }
    otherTotal += vendor.total_tokens;
  }
  if (otherTotal > 0) {
    vendorRows.push({ name: RANKING_OTHERS_LABEL, total: otherTotal, share: rankingShare(otherTotal, totalTokens) });
  }

  const bucketSet = new Set<number>();
  const tokensByBucketAndVendor = new Map<number, Map<string, number>>();
  const totalsByBucket = new Map<number, number>();
  for (const item of buckets) {
    const itemMeta = modelMeta(item.model_name, meta);
    let vendorName = itemMeta.vendor;
    if (!topVendors.has(vendorName)) vendorName = RANKING_OTHERS_LABEL;
    bucketSet.add(item.bucket);
    const byVendor = tokensByBucketAndVendor.get(item.bucket) ?? new Map<string, number>();
    byVendor.set(vendorName, (byVendor.get(vendorName) ?? 0) + item.tokens);
    tokensByBucketAndVendor.set(item.bucket, byVendor);
    totalsByBucket.set(item.bucket, (totalsByBucket.get(item.bucket) ?? 0) + item.tokens);
  }

  const sortedBuckets = [...bucketSet].sort((left, right) => left - right);
  const points: VendorSharePoint[] = [];
  for (const bucket of sortedBuckets) {
    for (const vendor of vendorRows) {
      const tokens = tokensByBucketAndVendor.get(bucket)?.get(vendor.name) ?? 0;
      if (tokens <= 0) continue;
      points.push({
        ts: bucketTs(bucket),
        label: bucketLabel(bucket, config),
        vendor: vendor.name,
        share: rankingShare(tokens, totalsByBucket.get(bucket) ?? 0),
        tokens,
      });
    }
  }
  return { points, vendors: vendorRows, buckets: sortedBuckets.length };
}

function buildRankingMovers(models: RankedModel[]): [RankingMover[], RankingMover[]] {
  const movers: RankingMover[] = [];
  const droppers: RankingMover[] = [];
  for (const item of models) {
    if (item.previous_rank === undefined) continue;
    const delta = item.previous_rank - item.rank;
    if (delta === 0) continue;
    const row: RankingMover = {
      model_name: item.model_name,
      vendor: item.vendor,
      vendor_icon: item.vendor_icon,
      rank_delta: delta,
      current_rank: item.rank,
      growth_pct: item.growth_pct,
    };
    if (delta > 0) movers.push(row);
    else droppers.push(row);
  }
  movers.sort((left, right) => {
    if (left.rank_delta === right.rank_delta) return right.growth_pct - left.growth_pct;
    return right.rank_delta - left.rank_delta;
  });
  droppers.sort((left, right) => {
    if (left.rank_delta === right.rank_delta) return left.growth_pct - right.growth_pct;
    return left.rank_delta - right.rank_delta;
  });
  return [movers, droppers];
}

function rankMap(totals: RankingQuotaTotal[]): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const [index, item] of totals.entries()) ranks.set(item.model_name, index + 1);
  return ranks;
}

function tokenMap(totals: RankingQuotaTotal[]): Map<string, number> {
  const tokens = new Map<string, number>();
  for (const item of totals) tokens.set(item.model_name, item.total_tokens);
  return tokens;
}

function rankingShare(value: number, total: number): number {
  if (total <= 0 || value <= 0) return 0;
  return roundRankingFloat(value / total);
}

function rankingGrowthPct(current: number, previous: number): number {
  if (previous <= 0) return current > 0 ? 100 : 0;
  return roundRankingFloat(((current - previous) / previous) * 100);
}

function roundRankingFloat(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function limit<T>(rows: T[], count: number): T[] {
  if (count <= 0 || rows.length <= count) return rows;
  return rows.slice(0, count);
}

/** `service/rankings.go:524` — RFC3339 in UTC with second precision. */
function bucketTs(bucket: number): string {
  return new Date(bucket * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** `service/rankings.go:528` — the local-time "Jan 2" / "15:04" layouts. */
function bucketLabel(bucket: number, config: RankingPeriodConfig): string {
  const date = new Date(bucket * 1000);
  if (config.labelLayout === 'time') {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
  return `${MONTH_LABELS[date.getMonth()]} ${date.getDate()}`;
}
