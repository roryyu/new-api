import { Controller, Delete, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiErrorStatus, apiSuccess } from '../common/api-response';
import { newMessage } from '../common/message';
import { AdminAuthGuard, RootAuthGuard } from '../middleware/dashboard-auth.guard';
import { ChannelAffinityService } from '../service/channel-affinity';

@Controller()
export class ChannelAffinityCacheController {
  constructor(private readonly affinity: ChannelAffinityService) {}

  @Get('api/option/channel_affinity_cache')
  @UseGuards(RootAuthGuard)
  async stats(@Res() res: Response): Promise<void> {
    const stats = await this.affinity.cacheStats();
    apiSuccess(res, {
      enabled: stats.enabled,
      total: stats.total,
      unknown: stats.unknown,
      by_rule_name: stats.byRuleName,
      cache_capacity: stats.cacheCapacity,
      cache_algo: stats.cacheAlgo,
    });
  }

  @Delete('api/option/channel_affinity_cache')
  @UseGuards(RootAuthGuard)
  async clear(
    @Query('all') all: unknown,
    @Query('rule_name') ruleName: unknown,
    @Res() res: Response,
  ): Promise<void> {
    if (queryString(all) === 'true') {
      apiSuccess(res, { deleted: await this.affinity.clearAll() });
      return;
    }
    const name = queryString(ruleName);
    if (name === '') {
      apiErrorStatus(res, 400, newMessage('Missing parameter rule_name, or use all=true to clear everything'));
      return;
    }
    try {
      apiSuccess(res, { deleted: await this.affinity.clearByRule(name) });
    } catch (error) {
      apiErrorStatus(res, 400, error instanceof Error ? error : new Error('channel affinity cache clear failed'));
    }
  }

  @Get('api/log/channel_affinity_usage_cache')
  @UseGuards(AdminAuthGuard)
  async usageStats(
    @Query('rule_name') ruleName: unknown,
    @Query('using_group') usingGroup: unknown,
    @Query('key_fp') keyFp: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const name = queryString(ruleName);
    const fingerprint = queryString(keyFp);
    if (name === '') {
      res.status(400).json({ success: false, message: 'missing param: rule_name' });
      return;
    }
    if (fingerprint === '') {
      res.status(400).json({ success: false, message: 'missing param: key_fp' });
      return;
    }
    const stats = await this.affinity.usageStats(name, queryString(usingGroup), fingerprint);
    apiSuccess(res, {
      rule_name: stats.ruleName,
      using_group: stats.usingGroup,
      key_fp: stats.keyFp,
      cached_token_rate_mode: stats.cachedTokenRateMode,
      hit: stats.hit,
      total: stats.total,
      window_seconds: stats.windowSeconds,
      prompt_tokens: stats.promptTokens,
      completion_tokens: stats.completionTokens,
      total_tokens: stats.totalTokens,
      cached_tokens: stats.cachedTokens,
      prompt_cache_hit_tokens: stats.promptCacheHitTokens,
      last_seen_at: stats.lastSeenAt,
    });
  }
}

function queryString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
