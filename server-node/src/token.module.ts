/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * The `/api/token` and `/api/redemption` groups of `router/api-router.go:292`,
 * expressed as Nest route middleware.
 *
 * Go attaches its gates where a route is declared — `tokenRoute.Use(UserAuth(),
 * TokenOperationAudit())`, `SearchRateLimit()` on the token search,
 * `CriticalRateLimit()+DisableCache()` on both key views, and a bare
 * `AdminAuth()` group for redemption — and a port that moved those gates into
 * the handlers would lose the one property that makes the router auditable:
 * the middleware chain is visible per route in one place. `configure()` is
 * where that chain lives here.
 *
 * The chains are mounted at the group roots (`api/token`, `api/redemption`):
 * a mount covers every sub-path and method beneath it, so one entry per
 * middleware runs each gate exactly once per request. Listing the sub-paths
 * again would run the same gate twice — Nest registers one handler per
 * `forRoutes` entry, and only overlapping mounts of a single entry share a
 * once-per-request guard.
 *
 * The redemption group carries no audit middleware in Go; its operation
 * audits are handler-side (`controller/audit.go:144`), which the controllers
 * invoke. The redeem half of the table — Go's `POST /api/user/topup`
 * (`controller/user.go:1307`) — stays with the top-up controller, which
 * consumes the exported `RedemptionService`.
 */

import {
  MiddlewareConsumer,
  Module,
  NestModule,
  OnModuleDestroy,
  RequestMethod,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { AuthModule } from './auth.module';
import { InMemoryModelRequestRateLimiter } from './common/in-memory-rate-limit';
import { ROLE_ADMIN_USER, ROLE_COMMON_USER } from './common/constants';
import { CONTEXT_KEY_USER_ID } from './constant/context';
import { loadEnv, type ServerEnv } from './config/env';
import { RedemptionController } from './controller/redemption';
import { TokenController } from './controller/token';
import { AccessTokenService } from './service/access-token';
import { AuthSessionService } from './service/auth-session';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { RedemptionService } from './service/redemption';
import { TokenAdminService } from './service/token-admin';
import { AuditLogService } from './service/audit-log';
import { createCriticalRateLimit } from './middleware/critical-rate-limit';
import { createAdminAuditMiddleware } from './middleware/admin-audit';
import { createAuthMiddleware } from './middleware/dashboard-auth';
import { disableCache } from './middleware/disable-cache';

/**
 * `middleware/rate-limit.go:265` `SearchRateLimit` — a per-user fixed window
 * keyed `SR:user:<id>`, off by default via `SEARCH_RATE_LIMIT_ENABLE`. The Go
 * gateway fronts this with Redis when available; the Node port has no shared
 * store for this limiter, so it is the in-memory branch
 * (`middleware/rate-limit.go:232`) with the same `429` + `Retry-After` shape.
 */
function createSearchRateLimit(
  limiter: InMemoryModelRequestRateLimiter,
  env: ServerEnv,
): (_req: Request, res: Response, next: NextFunction) => void {
  const { searchEnable, search, searchDuration } = env.rateLimit;
  return (_req, res, next) => {
    if (!searchEnable) {
      next();
      return;
    }
    const userId = res.locals[CONTEXT_KEY_USER_ID] as number | undefined;
    if (userId === undefined || userId <= 0) {
      res.status(401).end();
      return;
    }
    if (!limiter.request(`SR:user:${userId}`, search, searchDuration)) {
      res.setHeader('Retry-After', String(searchDuration));
      res.status(429).end();
      return;
    }
    next();
  };
}

@Module({
  imports: [AuthModule],
  providers: [RedemptionService, TokenAdminService],
  controllers: [RedemptionController, TokenController],
  // The top-up controller (`controller/user.go:1307`'s port) redeems through here.
  exports: [RedemptionService],
})
export class TokenModule implements NestModule, OnModuleDestroy {
  private readonly env: ServerEnv;
  private readonly searchLimiter = new InMemoryModelRequestRateLimiter();
  private readonly cleanupTimer: NodeJS.Timeout = setInterval(() => this.searchLimiter.deleteExpired(), 60_000);

  constructor(
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly criticalRateLimit: CriticalRateLimitService,
    private readonly auditLog: AuditLogService,
  ) {
    this.env = loadEnv();
    this.cleanupTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.cleanupTimer);
  }

  configure(consumer: MiddlewareConsumer): void {
    const userAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_COMMON_USER);
    const adminAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_ADMIN_USER, createAdminAuditMiddleware(this.auditLog));
    const criticalRateLimit = createCriticalRateLimit(this.criticalRateLimit);
    const searchRateLimit = createSearchRateLimit(this.searchLimiter, this.env);

    // tokenRoute.Use(UserAuth(), TokenOperationAudit()) — every /api/token route.
    consumer.apply(userAuth).forRoutes(
      { path: 'api/token', method: RequestMethod.ALL },
      { path: 'api/token/:id', method: RequestMethod.GET },
      { path: 'api/token/:id', method: RequestMethod.DELETE },
      { path: 'api/token/:id/key', method: RequestMethod.POST },
      { path: 'api/token/batch', method: RequestMethod.POST },
    );
    // tokenRoute.GET("/search", middleware.SearchRateLimit(), …)
    consumer.apply(searchRateLimit).forRoutes(
      { path: 'api/token/search', method: RequestMethod.GET },
    );
    // tokenRoute.POST("/:id/key", CriticalRateLimit(), DisableCache(), …) — and /batch/keys.
    consumer.apply(criticalRateLimit, disableCache).forRoutes(
      { path: 'api/token/:id/key', method: RequestMethod.POST },
    );

    // redemptionRoute.Use(AdminAuth()) — every /api/redemption route. The
    // `:id` patterns are written against concrete paths, so they already cover
    // the `search` and `invalid` sub-paths and must not be listed twice.
    consumer.apply(adminAuth).forRoutes(
      { path: 'api/redemption', method: RequestMethod.ALL },
      { path: 'api/redemption/:id', method: RequestMethod.GET },
      { path: 'api/redemption/:id', method: RequestMethod.DELETE },
      { path: 'api/redemption/batch', method: RequestMethod.POST },
    );
  }
}
