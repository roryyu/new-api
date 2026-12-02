import { Injectable } from '@nestjs/common';

import type { BillingSnapshot } from '../billingexpr/types';
import { exprVersion, usedUsageKeys, usedVars, usesChatQuantities, usesFixedPricing } from '../billingexpr/compile';
import { emptyTokenParams } from '../billingexpr/types';
import { runExprWithRequest } from '../billingexpr/run';
import { exprHashString } from '../billingexpr/types';
import { quotaPerUnit } from '../common/constants';
import { unmarshal } from '../common/json';
import { quotaFromFloatChecked, quotaFromFloatStrict, type QuotaClamp } from '../common/quota-math';
import { DatabaseService } from '../db/database';
import type { TaskBillingContext } from '../model/task';
import { formatMatchingModelName } from '../model/relay-model';
import { invalidRequest, pricingError } from '../relay/errors';
import { loadPricingSettings, billingExpressionForModel, billingModeForModel, resolveBillingModelName, type PricingSettings } from '../setting/ratio-setting/pricing';
import { groupRatio, loadGroupSettings } from '../setting/ratio-setting/group';
import { getQuotaSetting } from '../setting/operation-setting/quota-setting';
import { PluginCredentialNeedsLoginError } from './plugin-credential';
import type { RelayAccess } from './relay-access';
import type { TaskSubmissionAdaptor, TaskSubmissionContext } from './task-adaptor';

export interface PreparedTaskPricing {
  quota: number;
  baseQuota: number;
  freeModel: boolean;
  perCallBilling: boolean;
  otherRatios: Record<string, number>;
  billingContext: TaskBillingContext;
  snapshot: BillingSnapshot | null;
  clamp: QuotaClamp | null;
}

@Injectable()
export class TaskPricingService {
  constructor(
    private readonly database: DatabaseService,
    private readonly taskPricePatches: string[],
  ) {}

  async prepare(
    access: RelayAccess,
    adaptor: TaskSubmissionAdaptor,
    submission: TaskSubmissionContext,
    usingGroup: string,
    signal: AbortSignal,
    initialRatios: Record<string, number> = {},
  ): Promise<PreparedTaskPricing> {
    const [settings, groups] = await Promise.all([
      loadPricingSettings(this.database.main),
      loadGroupSettings(this.database.main),
    ]);
    const ratio = groupRatio(access.user.group, usingGroup, groups);
    const pluginKey = submission.pluginKey;
    const resolved = resolveTaskExpression(pluginKey, submission.model, submission.upstreamModel, settings);
    const relaysModel = adaptor.relaysModel?.(submission.model) === true || adaptor.relaysModel?.(submission.upstreamModel) === true;
    const useTiered = resolved.expression !== undefined || billingModeForModel(submission.model, settings) === 'tiered_expr';
    if (useTiered) {
      if (resolved.expression === undefined || adaptor.extractUsageFacts === undefined) {
        throw pricingError(`task model ${submission.model} has no usage expression or meter`);
      }
      const expression = resolved.expression;
      if (usesChatQuantities(expression) || (!resolved.overridden && relaysModel && !usedVars(expression)?.has('u'))) {
        throw pricingError(`task model ${submission.model} pricing is not configured for plugin ${pluginKey}`);
      }
      if (usesFixedPricing(expression)) throw pricingError('fixed pricing is not supported for task usage expressions');
      if (relaysModel) {
        const schema = adaptor.usageSchema?.(submission.upstreamModel, submission.model) ?? {};
        const keys = usedUsageKeys(expression);
        if (keys !== null && [...keys].some((key) => !Object.hasOwn(schema, key))) {
          throw pricingError(`task model ${submission.model} pricing is not configured for plugin ${pluginKey}`);
        }
      }
      let facts: Record<string, unknown>;
      try {
        facts = await adaptor.extractUsageFacts(submission, signal);
      } catch (error) {
        if (error instanceof PluginCredentialNeedsLoginError) throw error;
        throw invalidRequest(error instanceof Error ? error.message : 'plugin usage hook failed');
      }
      const [cost, trace] = runExprWithRequest(expression, emptyTokenParams(), { headers: {}, body: null, usage: facts });
      if (!Number.isFinite(cost) || cost < 0) throw pricingError('invalid task expression result');
      const beforeGroup = cost * quotaPerUnit.value;
      const [quota, clamp] = quotaFromFloatChecked(beforeGroup * ratio);
      const snapshot: BillingSnapshot = {
        billingMode: 'tiered_expr',
        modelName: submission.model,
        exprString: expression,
        exprHash: exprHashString(expression),
        groupRatio: ratio,
        estimatedPromptTokens: 0,
        estimatedCompletionTokens: 0,
        estimatedQuotaBeforeGroup: beforeGroup,
        estimatedQuotaAfterGroup: quota,
        estimatedTier: trace.matchedTier,
        quotaPerUnit: quotaPerUnit.value,
        exprVersion: exprVersion(expression),
        taskUsageBilling: true,
        usageFacts: facts,
      };
      return {
        quota,
        baseQuota: quota,
        freeModel: false,
        perCallBilling: false,
        otherRatios: {},
        snapshot,
        clamp,
        billingContext: {
          group_ratio: ratio,
          origin_model_name: submission.model,
          per_call_billing: false,
          tiered_snapshot: snapshot,
        },
      };
    }

    const modelName = formatMatchingModelName(resolveBillingModelName(submission.model, settings));
    let modelPrice = 0;
    let modelRatio = 0;
    let usePrice = false;
    if (Object.hasOwn(settings.modelPrices, modelName)) {
      modelPrice = settings.modelPrices[modelName];
      usePrice = true;
    } else if (Object.hasOwn(settings.modelRatios, modelName)) {
      modelRatio = settings.modelRatios[modelName];
    } else if (userSetting(access.user.setting)['accept_unset_model_ratio_model'] === true) {
      modelRatio = 37.5;
    } else {
      throw pricingError(`model ${modelName} price is not configured`);
    }
    if (relaysModel && !usePrice) throw pricingError(`task model ${submission.model} pricing is not configured for plugin ${pluginKey}`);
    const rawBase = usePrice ? modelPrice * quotaPerUnit.value * ratio : modelRatio / 2 * quotaPerUnit.value * ratio;
    let baseQuota = quotaFromFloatStrict(rawBase);
    let freeModel = false;
    if (!getQuotaSetting().enableFreeModelPreConsume && (ratio === 0 || (usePrice ? modelPrice === 0 : modelRatio === 0))) {
      baseQuota = 0;
      freeModel = true;
    }
    const otherRatios: Record<string, number> = {};
    for (const [key, value] of Object.entries(initialRatios)) {
      if (Number.isFinite(value) && value > 0) otherRatios[key] = value;
    }
    if (adaptor.estimateBilling !== undefined) {
      let estimated: Record<string, number>;
      try {
        estimated = await adaptor.estimateBilling(submission, signal);
      } catch (error) {
        if (error instanceof PluginCredentialNeedsLoginError) throw error;
        throw invalidRequest(error instanceof Error ? error.message : 'plugin usage hook failed');
      }
      for (const [key, value] of Object.entries(estimated)) {
        if (value > 0 && Number.isFinite(value)) otherRatios[key] = value;
      }
    }
    const patched = this.taskPricePatches.includes(submission.model);
    const [quota, clamp] = patched
      ? [baseQuota, null]
      : quotaFromFloatChecked(baseQuota * ratioProduct(otherRatios));
    return {
      quota,
      baseQuota,
      freeModel,
      perCallBilling: patched || usePrice,
      otherRatios,
      snapshot: null,
      clamp,
      billingContext: {
        model_price: usePrice ? modelPrice : -1,
        model_ratio: modelRatio,
        group_ratio: ratio,
        other_ratios: otherRatios,
        origin_model_name: submission.model,
        per_call_billing: patched || usePrice,
      },
    };
  }

  adjustRatios(prepared: PreparedTaskPricing, ratios: Record<string, number>): { quota: number; otherRatios: Record<string, number>; clamp: QuotaClamp | null } | null {
    const replacement: Record<string, number> = {};
    for (const [key, value] of Object.entries(ratios)) {
      if (Number.isFinite(value) && value > 0) replacement[key] = value;
    }
    if (Object.keys(replacement).length === 0) return null;
    const [quota, clamp] = quotaFromFloatChecked(prepared.baseQuota * ratioProduct(replacement));
    return { quota, otherRatios: replacement, clamp };
  }
}

function resolveTaskExpression(pluginKey: string, model: string, mappedModel: string, settings: PricingSettings): { expression?: string; overridden: boolean } {
  if (pluginKey !== '') {
    const client = settings.pluginBillingExprs?.[`${pluginKey}::${model}`];
    if (client !== undefined) return { expression: client, overridden: true };
    if (mappedModel !== '' && mappedModel !== model) {
      const mapped = settings.pluginBillingExprs?.[`${pluginKey}::${mappedModel}`];
      if (mapped !== undefined) return { expression: mapped, overridden: true };
    }
  }
  if (billingModeForModel(model, settings) === 'tiered_expr') {
    return { expression: billingExpressionForModel(model, settings), overridden: false };
  }
  if (mappedModel !== '' && mappedModel !== model && billingModeForModel(mappedModel, settings) === 'tiered_expr') {
    const expression = billingExpressionForModel(mappedModel, settings);
    if (expression !== undefined && expression.trim() !== '') return { expression, overridden: false };
  }
  return { overridden: false };
}

function ratioProduct(ratios: Record<string, number>): number {
  let product = 1;
  for (const value of Object.values(ratios)) product *= value;
  return product;
}

function userSetting(value: string): Record<string, unknown> {
  try {
    const parsed = unmarshal(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}
