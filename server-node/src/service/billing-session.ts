import { Injectable } from '@nestjs/common';
import { compileFromCache, exprVersion, usedVarsByHash } from '../billingexpr/compile';
import { runExprByHashWithRequest } from '../billingexpr/run';
import { computeTieredQuotaWithRequest, quotaConversion } from '../billingexpr/settle';
import {
  emptyTokenParams,
  exprHashString,
  type BillingSnapshot,
  type RequestInput,
  type TieredResult,
  type TokenParams,
} from '../billingexpr/types';
import {
  QuotaClampError,
  clampAuditMap,
  quotaFromDecimalChecked,
  quotaFromFloatStrict,
  quotaRoundStrict,
  type QuotaClamp,
} from '../common/quota-math';
import { sysError } from '../common/sys-log';
import { CHANNEL_STATUS_ENABLED, TOKEN_STATUS_ENABLED, USER_STATUS_ENABLED } from '../common/constants';
import { marshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { canonicalUsage, emptyUsage } from '../relaykit/dto/billing-usage';
import { MAX_IMAGE_N } from '../relaykit/dto/openai-image';
import type { Usage } from '../relaykit/dto/openai-response';
import { toGoFloatText } from '../relaykit/kit/value';
import { accessDenied, pricingError } from '../relay/errors';
import { getQuotaSetting } from '../setting/operation-setting/quota-setting';
import {
  loadPricingSettings,
  resolvePricing,
  type LegacyPricing,
  type ResolvedPricing,
} from '../setting/ratio-setting/pricing';
import { groupRatio as resolveGroupRatio, loadGroupSettings } from '../setting/ratio-setting/group';
import {
  loadToolPriceSettings,
  type ToolPriceSetting,
} from '../setting/tool-price-setting';
import { buildTieredTokenParams, legacyCharge } from './billing-usage';
import { BatchUpdateService } from './batch-update';
import type { RelayAccess } from './relay-access';

export const QUOTA_PER_UNIT = 500_000;
/** `relaycommon.MaxBillableToolCallCount` */
export const MAX_BILLABLE_TOOL_CALL_COUNT = 10_000;

export interface PreparedBilling {
  pricing: ResolvedPricing;
  snapshot: BillingSnapshot | null;
  requestInput: RequestInput;
  estimatedPromptTokens: number;
  estimatedQuota: number;
  imageCount: number | null;
  imagePriceRatio: number;
}

export interface ToolSurchargeItem {
  name: string;
  count: number;
  price: number;
}

export interface BillingLogInfo {
  billing_mode: string;
  expr_b64?: string;
  matched_tier?: string;
  request_rules?: TieredResult['requestRules'];
  billing_unit?: string;
  fixed_price?: number;
  billing_tokens?: TokenParams;
  image_count?: number;
  tool_surcharges?: ToolSurchargeItem[];
  quota_saturation?: Record<string, unknown> | null;
  evaluation_failed?: boolean;
}

export interface Settlement {
  quota: number;
  promptTokens: number;
  completionTokens: number;
  clamp: QuotaClamp | null;
  logInfo: BillingLogInfo;
  billingUsage: Usage | null;
  observedUsage?: Usage | null;
  imageCount: number | null;
}

@Injectable()
export class BillingService {
  constructor(
    private readonly database: DatabaseService,
    private readonly batchUpdate: BatchUpdateService,
  ) {}

  async prepare(
    access: Pick<RelayAccess, 'user' | 'group'>,
    model: string,
    promptTokens: number,
    request: Record<string, unknown>,
    headers: Record<string, string>,
    imageCount: number | null = null,
    imagePriceRatio = 1,
    requestBody?: string,
  ): Promise<PreparedBilling> {
    if (imageCount !== null && (!Number.isInteger(imageCount) || imageCount < 1 || imageCount > MAX_IMAGE_N)) {
      throw pricingError(`image_count must be an integer between 1 and ${MAX_IMAGE_N}`);
    }
    const settings = await loadPricingSettings(this.database.main);
    const groups = await loadGroupSettings(this.database.main);
    const pricing = resolvePricing(
      model,
      access.group === 'auto' ? 1 : resolveGroupRatio(access.user.group, access.group, groups),
      settings,
    );
    const body = requestBody ?? marshal(request);
    const requestInput: RequestInput = { headers, body, usage: null, imageCount };
    const multiplier = getQuotaSetting().preConsumeMultiplier;
    if (multiplier <= 0 || !Number.isFinite(multiplier)) throw pricingError('invalid pre-consume multiplier');

    if (pricing.kind === 'expression') {
      try {
        compileFromCache(pricing.expression);
        const hash = exprHashString(pricing.expression);
        const used = usedVarsByHash(pricing.expression, hash);
        if (used?.has('u') === true) throw new Error('task usage pricing is not supported for chat requests');
        const params = emptyTokenParams();
        params.p = promptTokens;
        params.len = promptTokens;
        const [cost, trace] = runExprByHashWithRequest(pricing.expression, hash, params, requestInput);
        let beforeGroup = quotaConversion(cost, {
          quotaPerUnit: QUOTA_PER_UNIT,
          exprVersion: exprVersion(pricing.expression),
          taskUsageBilling: false,
        } as BillingSnapshot);
        if (trace.billingUnit === 'token') beforeGroup *= multiplier;
        const snapshot: BillingSnapshot = {
          billingMode: 'tiered_expr',
          modelName: pricing.modelName,
          exprString: pricing.expression,
          exprHash: hash,
          groupRatio: pricing.groupRatio,
          estimatedPromptTokens: promptTokens,
          estimatedCompletionTokens: 0,
          preConsumeMultiplier: multiplier,
          estimatedQuotaBeforeGroup: beforeGroup,
          estimatedQuotaAfterGroup: quotaRoundStrict(beforeGroup * pricing.groupRatio),
          estimatedTier: trace.matchedTier,
          estimatedBillingUnit: trace.billingUnit,
          estimatedFixedPrice: trace.fixedPrice,
          quotaPerUnit: QUOTA_PER_UNIT,
          exprVersion: exprVersion(pricing.expression),
          estimatedImageCount: trace.imageCount,
        };
        return {
          pricing,
          snapshot,
          requestInput,
          estimatedPromptTokens: promptTokens,
          estimatedQuota: snapshot.estimatedQuotaAfterGroup,
          imageCount,
          imagePriceRatio,
        };
      } catch (error) {
        if (error instanceof QuotaClampError) throw pricingError(error.message);
        throw pricingError(`model ${pricing.modelName} tiered expr run failed: ${errorMessage(error)}`);
      }
    }

    const estimatedQuota =
      pricing.kind === 'request'
        ? quotaFromFloatStrict(
            pricing.price * imagePriceRatio * (imageCount ?? 1) * QUOTA_PER_UNIT * pricing.groupRatio,
          )
        : quotaFromFloatStrict(promptTokens * multiplier * pricing.legacy.modelRatio * pricing.groupRatio);
    return {
      pricing,
      snapshot: null,
      requestInput,
      estimatedPromptTokens: promptTokens,
      estimatedQuota,
      imageCount,
      imagePriceRatio,
    };
  }

  async reserve(access: RelayAccess, prepared: PreparedBilling, channelId: number): Promise<BillingSession> {
    // Playground relays bill the wallet only; the original implementation skips `reserveToken` entirely.
    const reserved = await this.database.main.$transaction(async (tx) => {
      const user = await tx.user.findFirst({
        where: { id: access.user.id, deleted_at: null },
        select: { id: true, quota: true, status: true },
      });
      const token = access.isPlayground
        ? null
        : await tx.token.findFirst({
            where: { id: access.token.id, deleted_at: null },
            select: { id: true, remain_quota: true, unlimited_quota: true, status: true },
          });
      if (
        user === null ||
        user.status !== USER_STATUS_ENABLED ||
        (!access.isPlayground && (token === null || token.status !== TOKEN_STATUS_ENABLED))
      ) {
        throw accessDenied('User or token is disabled', 'account_disabled');
      }
      const quotaSetting = getQuotaSetting();
      const threshold = BigInt(Math.floor(quotaSetting.trustQuotaUsd * QUOTA_PER_UNIT));
      // A null token is the playground temp token; the original implementation's IsPlayground path bills
      // the wallet only and never trusts the token quota.
      const tokenActive = token !== null && token.status === TOKEN_STATUS_ENABLED;
      const bypass =
        tokenActive &&
        quotaSetting.trustQuotaUsd > 0 &&
        user.quota > threshold &&
        (token.unlimited_quota || token.remain_quota > threshold);
      if (user.quota < BigInt(prepared.estimatedQuota)) throw insufficientQuota();
      if (bypass || prepared.estimatedQuota === 0) return 0;

      const userUpdate = await tx.user.updateMany({
        where: { id: user.id, deleted_at: null, status: USER_STATUS_ENABLED, quota: { gte: BigInt(prepared.estimatedQuota) } },
        data: { quota: { decrement: BigInt(prepared.estimatedQuota) }, used_quota: { increment: BigInt(prepared.estimatedQuota) } },
      });
      if (userUpdate.count !== 1) throw insufficientQuota();
      if (token !== null && !token.unlimited_quota) {
        const tokenUpdate = await tx.token.updateMany({
          where: {
            id: token.id,
            deleted_at: null,
            status: TOKEN_STATUS_ENABLED,
            remain_quota: { gte: BigInt(prepared.estimatedQuota) },
          },
          data: {
            remain_quota: { decrement: BigInt(prepared.estimatedQuota) },
            used_quota: { increment: BigInt(prepared.estimatedQuota) },
          },
        });
        if (tokenUpdate.count !== 1) throw insufficientQuota();
      }
      return prepared.estimatedQuota;
    });
    return new BillingSession(prepared, access, channelId, reserved, this.batchUpdate);
  }
}

export class BillingSession {
  private reservedQuota: number;
  private finished = false;
  /**
   * Quota already taken by per-response Realtime charges
   * (`service.PreWssConsumeQuota`). Settlement reconciles against it so the
   * session is billed once for the whole connection.
   */
  private chargedQuota = 0;

  constructor(
    readonly prepared: PreparedBilling,
    readonly access: RelayAccess,
    readonly channelId: number,
    private readonly initialReservedQuota: number,
    private readonly batchUpdate: BatchUpdateService,
  ) {
    this.reservedQuota = initialReservedQuota;
  }

  get preConsumedQuota(): number {
    return this.reservedQuota;
  }

  /** What the incremental Realtime charges already moved out of the wallet. */
  get chargedIncrementalQuota(): number {
    return this.chargedQuota;
  }

  /**
   * `service.PreWssConsumeQuota`'s deduction half: bill one Realtime response
   * now instead of waiting for the connection to end. The balance check and the
   * deduction share one transaction, so two concurrent responses of the same
   * session can never overdraw the wallet, and a negative charge is rejected
   * rather than credited. `used_quota` is left alone because settlement reports
   * the session total, matching the original implementation's `PostConsumeQuota`.
   */
  async chargeQuota(quota: number, database: DatabaseService): Promise<void> {
    if (this.finished) throw new Error('billing session already finished');
    if (!Number.isFinite(quota) || quota <= 0) return;
    const charge = BigInt(Math.trunc(quota));
    await database.main.$transaction(async (tx) => {
      const userUpdate = await tx.user.updateMany({
        where: {
          id: this.access.user.id,
          deleted_at: null,
          status: USER_STATUS_ENABLED,
          quota: { gte: charge },
        },
        data: { quota: { decrement: charge } },
      });
      if (userUpdate.count !== 1) throw insufficientQuota();
      if (!this.access.isPlayground && !this.access.token.unlimited_quota) {
        const tokenUpdate = await tx.token.updateMany({
          where: {
            id: this.access.token.id,
            deleted_at: null,
            status: TOKEN_STATUS_ENABLED,
            remain_quota: { gte: charge },
          },
          data: { remain_quota: { decrement: charge } },
        });
        if (tokenUpdate.count !== 1) throw insufficientQuota();
      }
    });
    this.chargedQuota += Number(charge);
  }

  async settle(
    usage: Usage | null,
    database: DatabaseService,
    imageCount?: number,
    audioBilling = false,
    usageClamp: QuotaClamp | null = null,
    toolCounts?: ReadonlyMap<string, number>,
  ): Promise<Settlement> {
    if (this.finished) throw new Error('billing session already finished');
    const suppliedUsage = usage ?? estimatedUsage(this.prepared);
    const [canonical, hasCanonical] = canonicalUsage(suppliedUsage.billingUsage);
    const actualUsage = hasCanonical ? canonical : suppliedUsage;
    const requestedImageCount = this.prepared.imageCount;
    const settledImageCount =
      requestedImageCount !== null &&
      imageCount !== undefined &&
      Number.isInteger(imageCount) &&
      imageCount >= 1 &&
      imageCount <= MAX_IMAGE_N
        ? imageCount
        : requestedImageCount;
    let quota: number;
    let clamp: QuotaClamp | null = usageClamp;
    let logInfo: BillingLogInfo;
    let evaluationFailed = false;

    if (this.prepared.snapshot !== null) {
      const snapshot = this.prepared.snapshot;
      try {
        const used = usedVarsByHash(snapshot.exprString, snapshot.exprHash) ?? new Set<string>();
        const params = buildTieredTokenParams(actualUsage, used, actualUsage.usageSemantic === 'anthropic');
        const request = {
          ...this.prepared.requestInput,
          usage: null,
          imageCount: settledImageCount ?? imageCount ?? snapshot.estimatedImageCount,
        };
        const result = computeTieredQuotaWithRequest(snapshot, params, request);
        quota = result.actualQuotaAfterGroup;
        clamp ??= result.clamp;
        logInfo = {
          billing_mode: 'tiered_expr',
          expr_b64: Buffer.from(snapshot.exprString, 'utf8').toString('base64'),
          matched_tier: result.matchedTier,
          request_rules: result.requestRules,
          billing_unit: result.billingUnit,
        };
        if (result.fixedPrice !== undefined) logInfo.fixed_price = result.fixedPrice;
        if (result.billingTokens !== undefined) logInfo.billing_tokens = result.billingTokens;
        if (result.imageCount !== undefined) logInfo.image_count = result.imageCount;
      } catch (error) {
        sysError(`tiered settlement failed; retaining reservation: ${errorMessage(error)}`);
        quota = this.reservedQuota;
        evaluationFailed = true;
        logInfo = {
          billing_mode: 'tiered_expr',
          expr_b64: Buffer.from(snapshot.exprString, 'utf8').toString('base64'),
          matched_tier: snapshot.estimatedTier,
          billing_unit: snapshot.estimatedBillingUnit,
          evaluation_failed: true,
        };
      }
    } else {
      const pricing = this.prepared.pricing;
      const charge = legacyCharge(
        actualUsage,
        pricing.kind === 'token' ? pricing.legacy : emptyLegacyPricing(),
        pricing.groupRatio,
        pricing.kind === 'request'
          ? pricing.price * this.prepared.imagePriceRatio * (settledImageCount ?? 1)
          : null,
        audioBilling,
      );
      quota = charge.quota;
      clamp ??= charge.clamp;
      logInfo = { billing_mode: 'ratio' };
      if (settledImageCount !== null) logInfo.image_count = settledImageCount;
    }

    if (!evaluationFailed && toolCounts !== undefined && toolCounts.size > 0) {
      const settings = await loadToolPriceSettings(database.main);
      const surcharge = calculateToolSurcharge(settings, this.prepared.pricing, toolCounts);
      quota += surcharge.quota;
      if (surcharge.items.length > 0) logInfo.tool_surcharges = surcharge.items;
    }

    const [safeQuota, settlementClamp] = quotaFromDecimalChecked(quota);
    quota = safeQuota;
    clamp ??= settlementClamp;
    // The wallet already paid the reservation plus every incremental Realtime
    // charge, so only the remainder moves here. `used_quota` still reports the
    // session total (`quota`) because reservations and increments count the same
    // consumption once.
    const delta = quota - this.reservedQuota - this.chargedQuota;
    // The original implementation buffers these aggregates in batch mode; the wallet
    // and token remain_quota decrements stay transactional because this port
    // has no quota cache and the decrement is the only overdraft guard.
    if (this.batchUpdate.batchEnabled()) {
      await database.main.$transaction(async (tx) => {
        await tx.user.updateMany({
          where: { id: this.access.user.id, deleted_at: null },
          data: { quota: { decrement: BigInt(delta) } },
        });
        if (!this.access.isPlayground && !this.access.token.unlimited_quota) {
          await tx.token.updateMany({
            where: { id: this.access.token.id, deleted_at: null },
            data: {
              remain_quota: { decrement: BigInt(delta) },
              used_quota: { increment: BigInt(quota - this.reservedQuota) },
            },
          });
        }
      });
      this.batchUpdate.recordUserUsedQuotaAndRequestCount(this.access.user.id, quota - this.reservedQuota, 1);
      this.batchUpdate.recordChannelUsedQuota(this.channelId, quota);
    } else {
      await database.main.$transaction(async (tx) => {
        await tx.user.updateMany({
          where: { id: this.access.user.id, deleted_at: null },
          data: {
            quota: { decrement: BigInt(delta) },
            used_quota: { increment: BigInt(quota - this.reservedQuota) },
            request_count: { increment: 1 },
          },
        });
        if (!this.access.isPlayground && !this.access.token.unlimited_quota) {
          await tx.token.updateMany({
            where: { id: this.access.token.id, deleted_at: null },
            data: {
              remain_quota: { decrement: BigInt(delta) },
              used_quota: { increment: BigInt(quota - this.reservedQuota) },
            },
          });
        }
        await tx.channel.updateMany({
          where: { id: this.channelId, status: CHANNEL_STATUS_ENABLED },
          data: { used_quota: { increment: BigInt(quota) } },
        });
      });
    }
    this.finished = true;
    const saturation = clampAuditMap(clamp);
    if (saturation !== null) logInfo.quota_saturation = saturation;
    if (evaluationFailed) logInfo.evaluation_failed = true;
    return {
      quota,
      promptTokens: actualUsage.promptTokens,
      completionTokens: actualUsage.completionTokens,
      clamp,
      logInfo,
      billingUsage: actualUsage,
      observedUsage: usage === null ? null : actualUsage,
      imageCount: settledImageCount,
    };
  }

  async refund(database: DatabaseService): Promise<void> {
    if (this.finished) return;
    if (this.reservedQuota === 0) {
      this.finished = true;
      return;
    }
    await database.main.$transaction(async (tx) => {
      await tx.user.updateMany({
        where: { id: this.access.user.id, deleted_at: null },
        data: {
          quota: { increment: BigInt(this.reservedQuota) },
          used_quota: { decrement: BigInt(this.reservedQuota) },
        },
      });
      if (!this.access.isPlayground && !this.access.token.unlimited_quota) {
        await tx.token.updateMany({
          where: { id: this.access.token.id, deleted_at: null },
          data: {
            remain_quota: { increment: BigInt(this.reservedQuota) },
            used_quota: { decrement: BigInt(this.reservedQuota) },
          },
        });
      }
    });
    this.finished = true;
  }
}

function calculateToolSurcharge(
  settings: ToolPriceSetting,
  pricing: ResolvedPricing,
  toolCounts: ReadonlyMap<string, number>,
): { items: ToolSurchargeItem[]; quota: number } {
  const items: ToolSurchargeItem[] = [];
  for (const [name, count] of toolCounts) {
    if (name === '' || Number.isNaN(count) || count <= 0) continue;
    const price = settings.getToolPriceForModel(name, pricing.modelName);
    if (price <= 0 || !Number.isFinite(price)) continue;
    items.push({ name, count: Math.min(count, MAX_BILLABLE_TOOL_CALL_COUNT), price });
  }
  items.sort((left, right) => {
    if (left.name !== right.name) return left.name < right.name ? -1 : 1;
    return left.price - right.price;
  });

  const merged: ToolSurchargeItem[] = [];
  for (const item of items) {
    const previous = merged.at(-1);
    if (previous?.name === item.name && previous.price === item.price) {
      previous.count += item.count;
    } else {
      merged.push(item);
    }
  }

  const group = decimalParts(pricing.groupRatio);
  const denominator = 10n ** BigInt(16 + group.scale);
  let numerator = 0n;
  for (const item of merged) {
    const price = decimalParts(item.price);
    const perThousand = roundQuotient(
      price.units * BigInt(item.count) * 10n ** 16n,
      10n ** BigInt(price.scale + 3),
    );
    numerator += perThousand * group.units * BigInt(QUOTA_PER_UNIT);
  }
  return { items: merged, quota: Number(roundQuotient(numerator, denominator)) };
}

function decimalParts(value: number): { units: bigint; scale: number } {
  const text = toGoFloatText(value);
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [integer, fraction = ''] = unsigned.split('.');
  return {
    units: BigInt(`${negative ? '-' : ''}${integer}${fraction}`),
    scale: fraction.length,
  };
}

function roundQuotient(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  const quotient = absolute / denominator;
  const remainder = absolute % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

function estimatedUsage(prepared: PreparedBilling): Usage {
  const prompt = prepared.estimatedPromptTokens;
  const usage = emptyUsage();
  usage.promptTokens = prompt;
  usage.inputTokens = prompt;
  usage.totalTokens = prompt;
  return usage;
}

function emptyLegacyPricing(): LegacyPricing {
  return {
    modelRatio: 0,
    completionRatio: 0,
    cacheRatio: 1,
    createCacheRatio: 1.25,
    imageRatio: 1,
    audioRatio: 1,
    audioCompletionRatio: 1,
  };
}

function insufficientQuota() {
  return accessDenied('Insufficient quota', 'insufficient_quota');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
