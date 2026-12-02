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
 * The `/api/user` group of `router/api-router.go:86-172`, expressed as Nest
 * route middleware.
 *
 * Go declares two sub-groups on one path: `selfRoute` with
 * `DisableCache(), UserAuth()` and `adminRoute` with `AdminAuth()` (whose audit
 * fallback `middleware/audit.go:101` only installs for `minRole >= RoleAdminUser`).
 * `configure()` is the single place where those chains are visible per route.
 *
 * Routes owned by other modules are deliberately absent here: `access_tokens`
 * (AuthModule), `passkey` and the `sessions` trio (AuthModule), `2fa/*`
 * (TwofaModule), `oauth/bindings` (OAuthFlowModule) and `checkin`
 * (PublicInfoModule). Mounting them again would run the same gate twice, because
 * Nest registers one middleware instance per `forRoutes` entry.
 *
 * Controller order matters on Express, which matches registrations in order
 * rather than by specificity like Gin: `UserAdminController`'s `GET /api/user/:id`
 * would otherwise swallow `GET /api/user/self`, `/models`, `/aff` and `/checkin`.
 * `UserSelfController` is therefore listed first, and `UserModule` is imported
 * after AuthModule, PublicInfoModule and OAuthFlowModule in `app.module.ts`.
 */

import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';

import { AuthModule } from './auth.module';
import { ROLE_ADMIN_USER, ROLE_COMMON_USER } from './common/constants';
import { DbModule } from './db/db.module';
import { TopupController } from './controller/topup';
import { UserAdminController } from './controller/user-admin';
import { UserSelfController } from './controller/user-self';
import { OAuthFlowModule } from './oauth-flow.module';
import { TokenModule } from './token.module';
import { AccessTokenService } from './service/access-token';
import { AuthSessionService } from './service/auth-session';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { AuditLogService } from './service/audit-log';
import { UserAdminService } from './service/user-admin';
import { createAdminAuditMiddleware } from './middleware/admin-audit';
import { addressesUserAccount, createAuthMiddleware } from './middleware/dashboard-auth';
import { createCriticalRateLimit, createUserCriticalRateLimit } from './middleware/critical-rate-limit';
import { disableCache } from './middleware/disable-cache';
import { createAnonymousRequestBodyParser } from './middleware/request-body';
import { loadEnv } from './config/env';

@Module({
  imports: [DbModule, AuthModule, TokenModule, OAuthFlowModule],
  controllers: [UserSelfController, TopupController, UserAdminController],
  providers: [UserAdminService],
  exports: [UserAdminService],
})
export class UserModule implements NestModule {
  constructor(
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly criticalRateLimit: CriticalRateLimitService,
    private readonly auditLog: AuditLogService,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    const userAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_COMMON_USER);
    const adminAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_ADMIN_USER, createAdminAuditMiddleware(this.auditLog));
    const criticalRateLimit = createCriticalRateLimit(this.criticalRateLimit);
    const affTransferLimit = createUserCriticalRateLimit(this.criticalRateLimit, 'aff-transfer');

    // selfRoute.Use(DisableCache(), UserAuth()) for the handlers this module owns.
    consumer.apply(disableCache, userAuth).forRoutes(
      { path: 'api/user/self', method: RequestMethod.GET },
      { path: 'api/user/self', method: RequestMethod.DELETE },
      { path: 'api/user/self', method: RequestMethod.PUT },
      { path: 'api/user/self/groups', method: RequestMethod.GET },
      { path: 'api/user/models', method: RequestMethod.GET },
      { path: 'api/user/aff', method: RequestMethod.GET },
      { path: 'api/user/aff_transfer', method: RequestMethod.POST },
      { path: 'api/user/topup', method: RequestMethod.POST },
      { path: 'api/user/topup/self', method: RequestMethod.GET },
      { path: 'api/user/setting', method: RequestMethod.PUT },
      // Wallet top-up order routes, `router/api-router.go:100-135`.
      { path: 'api/user/topup/info', method: RequestMethod.GET },
      { path: 'api/user/pay', method: RequestMethod.POST },
      { path: 'api/user/amount', method: RequestMethod.POST },
      { path: 'api/user/stripe/pay', method: RequestMethod.POST },
      { path: 'api/user/stripe/amount', method: RequestMethod.POST },
      { path: 'api/user/creem/pay', method: RequestMethod.POST },
      { path: 'api/user/waffo/amount', method: RequestMethod.POST },
      { path: 'api/user/waffo/pay', method: RequestMethod.POST },
      { path: 'api/user/waffo-pancake/amount', method: RequestMethod.POST },
      { path: 'api/user/waffo-pancake/pay', method: RequestMethod.POST },
    );
    // CriticalRateLimit() on the two self routes that carry it, after authentication.
    consumer.apply(criticalRateLimit).forRoutes(
      { path: 'api/user/topup', method: RequestMethod.POST },
      { path: 'api/user/self', method: RequestMethod.PUT },
      // Every wallet purchase route carries it: `selfRoute.POST("/pay", …)`.
      { path: 'api/user/pay', method: RequestMethod.POST },
      { path: 'api/user/stripe/pay', method: RequestMethod.POST },
      { path: 'api/user/creem/pay', method: RequestMethod.POST },
      { path: 'api/user/waffo/pay', method: RequestMethod.POST },
      { path: 'api/user/waffo-pancake/pay', method: RequestMethod.POST },
    );
    // selfRoute.POST("/aff_transfer", UserCriticalRateLimit("aff-transfer"), …)
    consumer.apply(affTransferLimit).forRoutes(
      { path: 'api/user/aff_transfer', method: RequestMethod.POST },
    );

    // Gateway callbacks carry no session and verify signatures instead, so they
    // get only Go's `anonymousRequestBodyLimit`: the raw bytes the signature
    // checks read stay on `req.rawBody`.
    const limit = loadEnv().relay.anonymousRequestBodyLimitKb;
    const anonymousBody = createAnonymousRequestBodyParser(limit > 0 ? `${limit}kb` : Number.POSITIVE_INFINITY);
    consumer.apply(anonymousBody).forRoutes(
      { path: 'api/stripe/webhook', method: RequestMethod.POST },
      { path: 'api/creem/webhook', method: RequestMethod.POST },
      { path: 'api/waffo/webhook', method: RequestMethod.POST },
      { path: 'api/waffo-pancake/webhook/:env', method: RequestMethod.POST },
      { path: 'api/user/epay/notify', method: RequestMethod.POST },
      { path: 'api/user/epay/notify', method: RequestMethod.GET },
    );

    // adminRoute.Use(AdminAuth()) — the twelve admin routes. The bare `api/user`
    // entry covers the list, create and update handlers; the parameterised paths
    // are separate entries so the static admin routes keep their own chains.
    //
    // Express has no route specificity, so `api/user/:id` also matches
    // `/api/user/self`, `/models`, `/sessions` and the other single-segment routes
    // this group does not own. Those requests name no account, so this gate stands
    // aside entirely and the chain declared by their own module answers them.
    consumer.apply(adminAuth).forRoutes(
      { path: 'api/user', method: RequestMethod.ALL },
      { path: 'api/user/search', method: RequestMethod.GET },
      { path: 'api/user/topup', method: RequestMethod.GET },
      { path: 'api/user/topup/complete', method: RequestMethod.POST },
      { path: 'api/user/manage', method: RequestMethod.POST },
    );
    const adminAccountAuth = createAuthMiddleware(
      this.authSession,
      this.accessTokens,
      ROLE_ADMIN_USER,
      createAdminAuditMiddleware(this.auditLog),
      addressesUserAccount,
    );
    consumer.apply(adminAccountAuth).forRoutes(
      { path: 'api/user/:id/oauth/bindings', method: RequestMethod.GET },
      { path: 'api/user/:id/oauth/bindings/:provider_id', method: RequestMethod.DELETE },
      { path: 'api/user/:id/bindings/:binding_type', method: RequestMethod.DELETE },
      { path: 'api/user/:id', method: RequestMethod.GET },
      { path: 'api/user/:id', method: RequestMethod.DELETE },
    );
  }
}
