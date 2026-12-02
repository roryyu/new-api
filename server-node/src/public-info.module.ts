/**
 * The public read-only route groups of `router/api-router.go` and
 * `router/dashboard.go`: pricing, rankings, ratio_config, the check-in pair
 * under `selfRoute`, the `usageRoute` token view, and the four dashboard
 * billing views. Go's `GlobalAPIRateLimit` on `dashboardRouter` is not ported
 * yet — the documented divergence shared with the other relay routers.
 */

import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { ROLE_COMMON_USER, ROLE_ROOT_USER } from './common/constants';
import { unmarshal } from './common/json';
import { DbModule } from './db/db.module';
import { DatabaseService } from './db/database';
import { disableCache } from './middleware/disable-cache';
import { createTokenAuthReadOnly } from './middleware/token-auth-read-only';
import { createCriticalRateLimit } from './middleware/critical-rate-limit';
import { createTurnstileCheck } from './middleware/turnstile-check';
import {
  createAuthMiddleware,
  createTryUserAuthMiddleware,
} from './middleware/dashboard-auth';
import { AuthModule } from './auth.module';
import { AuthSessionService } from './service/auth-session';
import { AccessTokenService } from './service/access-token';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { TurnstileService } from './service/turnstile';
import { PricingService } from './service/pricing';
import { RankingsService } from './service/rankings';
import { RelayModule } from './relay/relay.module';
import { CheckinController } from './controller/checkin';
import { DashboardBillingController } from './controller/dashboard-billing';
import { PublicInfoController } from './controller/public-info';
import { UsageQueryController } from './controller/usage-query';

interface HeaderNavAccess {
  enabled: boolean;
  requireAuth: boolean;
}

/** `middleware/header_nav.go` `parseHeaderNavAccess`. */
function parseHeaderNavAccess(raw: unknown, fallback: HeaderNavAccess): HeaderNavAccess {
  if (typeof raw === 'boolean') return { enabled: raw, requireAuth: fallback.requireAuth };
  if (typeof raw === 'string' || typeof raw === 'number') {
    return { enabled: parseHeaderNavBool(raw, fallback.enabled), requireAuth: fallback.requireAuth };
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const access = fallback;
    const value = raw as Record<string, unknown>;
    if ('enabled' in value) access.enabled = parseHeaderNavBool(value['enabled'], fallback.enabled);
    if ('requireAuth' in value) access.requireAuth = parseHeaderNavBool(value['requireAuth'], fallback.requireAuth);
    return access;
  }
  return fallback;
}

/** `middleware/header_nav.go` `parseHeaderNavBool`. */
function parseHeaderNavBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    switch (value.trim().toLowerCase()) {
      case 'true':
      case '1':
        return true;
      case 'false':
      case '0':
        return false;
      default:
        return fallback;
    }
  }
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return fallback;
  }
  return fallback;
}

/** `middleware.HeaderNavModuleAuth(module)`, reading the persisted option row. */
function createHeaderNavModuleAuth(
  database: DatabaseService,
  module: string,
  fns: { rootAuth: RequestHandler; userAuth: RequestHandler; tryUserAuth: RequestHandler },
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      let access: HeaderNavAccess = { enabled: true, requireAuth: false };
      try {
        const row = await database.main.option.findUnique({
          where: { key: 'HeaderNavModules' },
          select: { value: true },
        });
        const raw = row?.value ?? '';
        if (raw.trim() !== '') {
          const parsed = unmarshal(raw);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            access = parseHeaderNavAccess((parsed as Record<string, unknown>)[module], access);
          }
        }
      } catch {
        access = { enabled: true, requireAuth: false };
      }

      if (!access.enabled) {
        // Keep root pricing management available without reopening the public model square.
        const authorization = req.headers['authorization'];
        if (module === 'pricing' && typeof authorization === 'string' && authorization !== '') {
          fns.rootAuth(req, res, next);
          return;
        }
        res.status(403).json({ success: false, message: `${module} is disabled` });
        return;
      }
      if (access.requireAuth) {
        fns.userAuth(req, res, next);
        return;
      }
      fns.tryUserAuth(req, res, next);
    })().catch((error: unknown) => {
      res.status(500).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    });
  };
}

/** `middleware.CORS()` — `AllowAllOrigins`, credentials, the four methods, `*`. */
function createApiCors(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined) {
      res.status(204).end();
      return;
    }
    next();
  };
}

@Module({
  imports: [DbModule, AuthModule, RelayModule],
  controllers: [PublicInfoController, CheckinController, DashboardBillingController, UsageQueryController],
  providers: [PricingService, RankingsService],
})
export class PublicInfoModule implements NestModule {
  constructor(
    private readonly database: DatabaseService,
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly turnstile: TurnstileService,
    private readonly criticalRateLimit: CriticalRateLimitService,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    const rootAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_ROOT_USER);
    const userAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_COMMON_USER);
    const tryUserAuth = createTryUserAuthMiddleware(this.authSession, this.accessTokens);
    const criticalRateLimit = createCriticalRateLimit(this.criticalRateLimit);
    const turnstileCheck = createTurnstileCheck(this.turnstile);
    const corsForApi = createApiCors();

    consumer.apply(disableCache, createHeaderNavModuleAuth(this.database, 'pricing', { rootAuth, userAuth, tryUserAuth }))
      .forRoutes({ path: 'api/pricing', method: RequestMethod.GET });
    consumer.apply(createHeaderNavModuleAuth(this.database, 'rankings', { rootAuth, userAuth, tryUserAuth }))
      .forRoutes({ path: 'api/rankings', method: RequestMethod.GET });
    consumer.apply(criticalRateLimit)
      .forRoutes({ path: 'api/ratio_config', method: RequestMethod.GET });

    // `selfRoute.Use(DisableCache(), UserAuth())`, POST adding `TurnstileCheck()`.
    consumer.apply(disableCache, userAuth)
      .forRoutes({ path: 'api/user/checkin', method: RequestMethod.GET });
    consumer.apply(disableCache, userAuth, turnstileCheck)
      .forRoutes({ path: 'api/user/checkin', method: RequestMethod.POST });

    // `usageRoute.Use(CORS(), CriticalRateLimit())` and, on the `/token` group,
    // `TokenAuthReadOnly()` — the gate that rejects a disabled token, a banned
    // owner or an IP outside the token allowlist before `GetTokenUsage` runs.
    consumer.apply(corsForApi, criticalRateLimit, createTokenAuthReadOnly(this.database))
      .forRoutes({ path: 'api/usage/token', method: RequestMethod.GET });

    // `logRoute.Use(CORS(), CriticalRateLimit())` + `TokenAuthReadOnly()`, which
    // is the only gate in front of `GetLogByKey`.
    consumer.apply(corsForApi, criticalRateLimit, createTokenAuthReadOnly(this.database))
      .forRoutes({ path: 'api/log/token', method: RequestMethod.GET });

    // `dashboardRouter.Use(CORS(), TokenAuth())`.
    consumer.apply(corsForApi)
      .forRoutes(
        { path: 'dashboard/billing/subscription', method: RequestMethod.GET },
        { path: 'dashboard/billing/usage', method: RequestMethod.GET },
        { path: 'v1/dashboard/billing/subscription', method: RequestMethod.GET },
        { path: 'v1/dashboard/billing/usage', method: RequestMethod.GET },
      );
  }
}
