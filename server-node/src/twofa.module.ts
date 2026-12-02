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
 * The user two-factor (TOTP) management routes of `router/api-router.go:138-142`
 * and `:171-172`, with their Gin gates spelled where the routes are declared.
 *
 * `selfRoute.Use(DisableCache(), UserAuth())` covers the five self-service
 * routes; `2fa/setup` and `2fa/enable` add
 * `UserCriticalRateLimit("security-verification")`, exactly the chain
 * `auth.module.ts` applies to the step-up Passkey ceremonies. The admin pair
 * runs under `adminRoute.Use(AdminAuth())`, which carries its own authentication
 * and role floor and no cache header, as in Go.
 *
 * The step-up proof each handler needs (`2fa/setup`, `2fa/disable`,
 * `2fa/backup_codes` and the admin reset) is consumed inside the handlers, where
 * Go's `middleware.RequireSecurityProof` is called, so a route table alone cannot
 * show it. This module must be added to `AppModule`'s imports to take effect.
 */

import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';

import { ROLE_ADMIN_USER, ROLE_COMMON_USER } from './common/constants';
import { DbModule } from './db/db.module';
import { AuthModule } from './auth.module';
import { createUserCriticalRateLimit } from './middleware/critical-rate-limit';
import { createAuthMiddleware } from './middleware/dashboard-auth';
import { createAdminAuditMiddleware } from './middleware/admin-audit';
import { disableCache } from './middleware/disable-cache';
import { TwoFactorController, TwoFactorAdminController } from './controller/twofa';
import { AccessTokenService } from './service/access-token';
import { AuthSessionService } from './service/auth-session';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { AuditLogService } from './service/audit-log';
import { TwoFactorService } from './service/two-factor';

@Module({
  imports: [DbModule, AuthModule],
  controllers: [TwoFactorController, TwoFactorAdminController],
  providers: [TwoFactorService],
  exports: [TwoFactorService],
})
export class TwofaModule implements NestModule {
  constructor(
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly criticalRateLimit: CriticalRateLimitService,
    private readonly auditLog: AuditLogService,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    const userAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_COMMON_USER);
    const adminAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_ADMIN_USER, createAdminAuditMiddleware(this.auditLog));
    const securityRateLimit = createUserCriticalRateLimit(this.criticalRateLimit, 'security-verification');

    consumer.apply(disableCache, userAuth).forRoutes(
      { path: 'api/user/2fa/status', method: RequestMethod.GET },
      { path: 'api/user/2fa/disable', method: RequestMethod.POST },
      { path: 'api/user/2fa/backup_codes', method: RequestMethod.POST },
    );
    consumer.apply(disableCache, userAuth, securityRateLimit).forRoutes(
      { path: 'api/user/2fa/setup', method: RequestMethod.POST },
      { path: 'api/user/2fa/enable', method: RequestMethod.POST },
    );

    consumer.apply(adminAuth).forRoutes(
      { path: 'api/user/2fa/stats', method: RequestMethod.GET },
      { path: 'api/user/:id/2fa', method: RequestMethod.DELETE },
    );
  }
}
