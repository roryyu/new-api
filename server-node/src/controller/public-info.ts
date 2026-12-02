/**
 * The public model square: `controller/pricing.go`, `controller/ratio_config.go`,
 * `controller/rankings.go` and their `router/api-router.go` chains
 * (`GET /api/pricing`, `GET /api/rankings`, `GET /api/ratio_config`).
 */

import { Controller, Get, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorStatus, apiSuccess } from '../common/api-response';
import { newMessage } from '../common/message';
import { CONTEXT_KEY_USER_GROUP } from '../constant/context';
import { DatabaseService } from '../db/database';
import { BUILTIN_BILLING_EXPR } from '../setting/billing-setting/builtin-billing';
import { isExposeRatioEnabled } from '../setting/ratio-setting/expose';
import {
  isSelectableGroup,
  loadGroupSettings,
  type GroupSettings,
} from '../setting/ratio-setting/group';
import {
  billingExpressionForModel,
  billingModeForModel,
  loadPricingSettings,
} from '../setting/ratio-setting/pricing';
import { PricingService, type PricingRow } from '../service/pricing';
import { RankingsService } from '../service/rankings';

/** `model/pricing.go` `GetPricing`'s hard-coded version tag. */
const PRICING_VERSION = 'a42d372ccf0b5dd13ecf71203521f9d2';

/** `service.GetUserUsableGroups` — the map form, descriptions included. */
export function getUserUsableGroups(userGroup: string, settings: GroupSettings): Record<string, string> {
  const groups: Record<string, string> = { ...settings.usableGroups };
  if (userGroup !== '') {
    const special = settings.specialUsableGroups[userGroup];
    if (special !== undefined) {
      for (const [specialGroup, description] of Object.entries(special)) {
        if (specialGroup.startsWith('-:')) delete groups[specialGroup.slice(2)];
        else if (specialGroup.startsWith('+:')) groups[specialGroup.slice(2)] = description;
        else groups[specialGroup] = description;
      }
    }
    if (!Object.hasOwn(groups, userGroup)) groups[userGroup] = 'User group';
  }
  return groups;
}

/** `controller.filterPricingByUsableGroups`. */
function filterPricingByUsableGroups(pricing: PricingRow[], usableGroup: Record<string, string>): PricingRow[] {
  if (pricing.length === 0) return pricing;
  if (Object.keys(usableGroup).length === 0) return [];
  const filtered: PricingRow[] = [];
  for (const item of pricing) {
    const groups = item.enable_groups.filter((group) => Object.hasOwn(usableGroup, group) || group === 'all');
    if (groups.length > 0) filtered.push({ ...item, enable_groups: groups });
  }
  return filtered;
}

@Controller('api')
export class PublicInfoController {
  constructor(
    private readonly database: DatabaseService,
    private readonly pricing: PricingService,
    private readonly rankings: RankingsService,
  ) {}

  /** `controller.GetPricing`, behind `DisableCache + HeaderNavModuleAuth("pricing")`. */
  @Get('pricing')
  async getPricing(@Req() _req: Request, @Res() res: Response): Promise<void> {
    const snapshot = await this.pricing.get();
    const settings = await loadGroupSettings(this.database.main);
    const userGroup = typeof res.locals[CONTEXT_KEY_USER_GROUP] === 'string'
      ? res.locals[CONTEXT_KEY_USER_GROUP] as string
      : '';
    const usableGroup = getUserUsableGroups(userGroup, settings);
    const filtered = filterPricingByUsableGroups(snapshot.pricing, usableGroup);

    const groupRatio = { ...settings.ratios };
    for (const group of Object.keys(groupRatio)) {
      if (!Object.hasOwn(usableGroup, group)) {
        delete groupRatio[group];
        continue;
      }
      if (userGroup !== '') {
        const specific = settings.userGroupRatios[userGroup]?.[group];
        if (specific !== undefined) groupRatio[group] = specific;
      }
    }

    res.json({
      success: true,
      data: filtered,
      vendors: snapshot.vendors,
      group_ratio: groupRatio,
      usable_group: usableGroup,
      supported_endpoint: snapshot.supportedEndpointMap,
      auto_groups: settings.autoGroups.filter((group) => isSelectableGroup(userGroup, group, settings)),
      pricing_version: PRICING_VERSION,
    });
  }

  /** `controller.GetRankings`, behind `HeaderNavModuleAuth("rankings")`. */
  @Get('rankings')
  async getRankings(@Query('period') period: string | undefined, @Res() res: Response): Promise<void> {
    try {
      const data = await this.rankings.snapshot(period ?? 'week');
      res.status(200).json({ success: true, data });
    } catch (error) {
      res.status(400).json({
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** `controller.GetRatioConfig`, behind `CriticalRateLimit`. */
  @Get('ratio_config')
  async getRatioConfig(@Res() res: Response): Promise<void> {
    if (!(await isExposeRatioEnabled(this.database.main))) {
      apiErrorStatus(res, 403, newMessage('The ratio config API is not enabled'));
      return;
    }

    const settings = await loadPricingSettings(this.database.main);
    // `billing_setting.GetPricingSyncData(ratio_setting.GetExposedData())`.
    const data: Record<string, unknown> = {
      model_ratio: { ...settings.modelRatios },
      completion_ratio: { ...settings.completionRatios },
      cache_ratio: { ...settings.cacheRatios },
      create_cache_ratio: { ...settings.createCacheRatios },
      model_price: { ...settings.modelPrices },
    };
    const modes = { ...settings.billingModes };
    for (const model of Object.keys(BUILTIN_BILLING_EXPR)) {
      if (modes[model] !== undefined) continue;
      if (billingModeForModel(model, settings) === 'tiered_expr') modes[model] = 'tiered_expr';
    }
    if (Object.keys(modes).length > 0) data['billing_mode'] = modes;
    const expressions = { ...settings.billingExprs };
    for (const model of Object.keys(BUILTIN_BILLING_EXPR)) {
      if (expressions[model] !== undefined) continue;
      const expression = billingExpressionForModel(model, settings);
      if (expression !== undefined) expressions[model] = expression;
    }
    if (Object.keys(expressions).length > 0) data['billing_expr'] = expressions;

    res.status(200).json({ success: true, message: '', data });
  }
}
