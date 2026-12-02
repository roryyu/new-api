import { Controller, Get, Header, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorStatus } from '../common/api-response';
import { ROLE_COMMON_USER, USER_STATUS_ENABLED } from '../common/constants';
import { unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { authHelper } from '../middleware/dashboard-auth';
import { AccessTokenService } from '../service/access-token';
import { AuthSessionService } from '../service/auth-session';
import { TaskMetricsService } from '../service/task-metrics';
import { loadGroupSettings, userUsableGroups } from '../setting/ratio-setting/group';

@Controller()
export class PerfMetricsController {
  constructor(
    private readonly metrics: TaskMetricsService,
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
  ) {}

  @Get('api/perf-metrics/summary')
  @Header('Cache-Control', 'no-store')
  async publicSummary(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userGroup = await this.publicUserGroup(req, res);
    if (userGroup === null) return;
    try {
      const recentModels = queryValues(req.query['recent_model']);
      if (recentModels.length > 50) {
        apiErrorStatus(res, 400, new Error('Invalid parameters'));
        return;
      }
      const groups = await this.userMetricGroups(userGroup);
      const data = await this.metrics.querySummaryAll(queryHours(req), groups, recentModels);
      res.status(200).json({ success: true, data });
    } catch (error) {
      apiErrorStatus(res, 500, error instanceof Error ? error : new Error('Unknown error'));
    }
  }

  @Get('api/perf-metrics')
  @Header('Cache-Control', 'no-store')
  async publicQuery(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userGroup = await this.publicUserGroup(req, res);
    if (userGroup === null) return;
    const model = typeof req.query['model'] === 'string' ? req.query['model'] : '';
    if (model === '') {
      apiErrorStatus(res, 400, new Error('model is required'));
      return;
    }
    try {
      const data = await this.metrics.query({
        model,
        group: typeof req.query['group'] === 'string' ? req.query['group'] : '',
        hours: queryHours(req),
        allowedGroups: await this.userMetricGroups(userGroup),
      });
      res.status(200).json({ success: true, data });
    } catch (error) {
      apiErrorStatus(res, 500, error instanceof Error ? error : new Error('Unknown error'));
    }
  }

  @Get('api/data/perf-metrics/summary')
  @Header('Cache-Control', 'no-store')
  @UseGuards(AdminAuthGuard)
  async dashboardSummary(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const recentModels = queryValues(req.query['recent_model']);
      if (recentModels.length > 50) {
        apiErrorStatus(res, 400, new Error('Invalid parameters'));
        return;
      }
      const settings = await loadGroupSettings(this.database.main);
      const data = await this.metrics.querySummaryAll(queryHours(req), [...Object.keys(settings.ratios), 'auto'], recentModels);
      res.status(200).json({ success: true, data });
    } catch (error) {
      apiErrorStatus(res, 500, error instanceof Error ? error : new Error('Unknown error'));
    }
  }

  private async publicUserGroup(req: Request, res: Response): Promise<string | null> {
    let enabled = true;
    let requireAuth = false;
    const row = await this.database.main.option.findUnique({ where: { key: 'HeaderNavModules' }, select: { value: true } });
    if (row !== null && row.value.trim() !== '') {
      try {
        const parsed = unmarshal(row.value);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const access = (parsed as Record<string, unknown>)['pricing'];
          if (typeof access === 'boolean') enabled = access;
          else if (typeof access === 'string' || typeof access === 'number') enabled = headerNavBool(access, true);
          else if (access !== null && typeof access === 'object' && !Array.isArray(access)) {
            const value = access as Record<string, unknown>;
            if (value['enabled'] !== undefined) enabled = headerNavBool(value['enabled'], true);
            if (value['requireAuth'] !== undefined) requireAuth = headerNavBool(value['requireAuth'], false);
          }
        }
      } catch {}
    }
    if (!enabled || requireAuth) {
      let group: string | null = null;
      try {
        await authHelper(this.authSession, this.accessTokens, ROLE_COMMON_USER, req, res, () => {
          const value = res.locals['user_group'];
          group = typeof value === 'string' ? value : '';
        });
      } catch {}
      return group;
    }
    if (req.headers['authorization'] === undefined) return '';
    let group: string | null = null;
    try {
      await authHelper(this.authSession, this.accessTokens, ROLE_COMMON_USER, req, res, () => {
        const value = res.locals['user_group'];
        group = typeof value === 'string' ? value : '';
      });
    } catch {}
    return group;
  }

  private async userMetricGroups(userGroup: string): Promise<string[]> {
    const settings = await loadGroupSettings(this.database.main);
    return [...userUsableGroups(userGroup, settings)].filter((group) => group === 'auto' || Object.hasOwn(settings.ratios, group));
  }
}

function queryHours(req: Request): number {
  const raw = req.query['hours'];
  if (typeof raw !== 'string' || !/^[+-]?\d+$/.test(raw)) return 24;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : 24;
}

function queryValues(value: unknown): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter((entry): entry is string => typeof entry === 'string');
}

function headerNavBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : fallback;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return fallback;
}
