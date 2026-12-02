/**
 * The OpenAI-compatible dashboard billing views of `router/dashboard.go` and
 * `controller/billing.go`: `GET /dashboard/billing/{subscription,usage}` and
 * `GET /v1/dashboard/billing/{subscription,usage}`, each behind the relay
 * `TokenAuth` (`RelayAccessService.authenticate`) and the `CORS()` chain.
 *
 * Go's per-route `GlobalAPIRateLimit` is not ported yet — the documented
 * divergence shared with the other relay routers.
 */

import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { RelayError } from '../relay/errors';
import { QUOTA_PER_UNIT } from '../service/billing-session';
import { DatabaseService } from '../db/database';
import { displayTokenStatEnabled } from '../setting/ratio-setting/expose';
import { getQuotaDisplayType, QuotaDisplayType } from '../setting/operation-setting/general-setting';
import { paymentSettingOld } from '../setting/operation-setting/payment-setting-old';
import { RelayAccessService, type RelayAccess } from '../service/relay-access';

/** `controller/channel-billing.go` `OpenAISubscriptionResponse`. */
interface OpenAISubscriptionResponse {
  object: 'billing_subscription';
  has_payment_method: boolean;
  soft_limit_usd: number;
  hard_limit_usd: number;
  system_hard_limit_usd: number;
  access_until: number;
}

/** `controller/channel-billing.go` `OpenAIUsageResponse`. */
interface OpenAIUsageResponse {
  object: 'list';
  total_usage: number;
}

@Controller()
export class DashboardBillingController {
  constructor(
    private readonly database: DatabaseService,
    private readonly relayAccess: RelayAccessService,
  ) {}

  @Get('dashboard/billing/subscription')
  @Get('v1/dashboard/billing/subscription')
  async getSubscription(@Req() req: Request, @Res() res: Response): Promise<void> {
    const access = await this.authenticate(req, res);
    if (access === null) return;

    let remainQuota = 0;
    let usedQuota = 0;
    let expiredTime = 0;
    let unlimitedQuota = false;
    try {
      if (await displayTokenStatEnabled(this.database.main)) {
        const token = access.token;
        expiredTime = Number(token.expired_time);
        remainQuota = Number(token.remain_quota);
        usedQuota = Number(token.used_quota);
        unlimitedQuota = token.unlimited_quota;
      } else {
        const user = await this.database.main.user.findUnique({
          where: { id: access.user.id },
          select: { quota: true, used_quota: true },
        });
        if (user === null) throw new Error('user not found');
        remainQuota = Number(user.quota);
        usedQuota = Number(user.used_quota);
      }
    } catch (error) {
      res.status(200).json({ error: { message: error instanceof Error ? error.message : String(error), type: 'upstream_error' } });
      return;
    }
    if (expiredTime <= 0) expiredTime = 0;

    const quota = remainQuota + usedQuota;
    let amount = this.quotaToDisplayAmount(quota);
    if (unlimitedQuota) amount = 100000000;

    const subscription: OpenAISubscriptionResponse = {
      object: 'billing_subscription',
      has_payment_method: true,
      soft_limit_usd: amount,
      hard_limit_usd: amount,
      system_hard_limit_usd: amount,
      access_until: expiredTime,
    };
    res.status(200).json(subscription);
  }

  @Get('dashboard/billing/usage')
  @Get('v1/dashboard/billing/usage')
  async getUsage(@Req() req: Request, @Res() res: Response): Promise<void> {
    const access = await this.authenticate(req, res);
    if (access === null) return;

    let quota = 0;
    try {
      if (await displayTokenStatEnabled(this.database.main)) {
        quota = Number(access.token.used_quota);
      } else {
        const user = await this.database.main.user.findUnique({
          where: { id: access.user.id },
          select: { used_quota: true },
        });
        if (user === null) throw new Error('user not found');
        quota = Number(user.used_quota);
      }
    } catch (error) {
      res.status(200).json({ error: { message: error instanceof Error ? error.message : String(error), type: 'new_api_error' } });
      return;
    }

    const usage: OpenAIUsageResponse = {
      object: 'list',
      total_usage: this.quotaToDisplayAmount(quota) * 100,
    };
    res.status(200).json(usage);
  }

  /** `operation_setting` display conversion of `controller/billing.go`. */
  private quotaToDisplayAmount(quota: number): number {
    let amount = quota;
    switch (getQuotaDisplayType()) {
      case QuotaDisplayType.CNY:
        amount = amount / QUOTA_PER_UNIT * paymentSettingOld.usdExchangeRate;
        break;
      case QuotaDisplayType.TOKENS:
        break;
      default:
        amount = amount / QUOTA_PER_UNIT;
        break;
    }
    return amount;
  }

  /** Relay `TokenAuth`: rejections render as OpenAI error bodies. */
  private async authenticate(req: Request, res: Response): Promise<RelayAccess | null> {
    try {
      return await this.relayAccess.authenticate(
        typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : undefined,
        req.ip ?? '',
      );
    } catch (error) {
      if (error instanceof RelayError) {
        res.status(error.status).json({ error: error.error });
        return null;
      }
      throw error;
    }
  }
}
