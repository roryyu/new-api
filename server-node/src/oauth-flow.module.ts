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
 * Module for the user-facing OAuth flows and email binding.
 *
 * Route middleware mirrors `router/api-router.go`:
 * - POST api/oauth/state:  CriticalRateLimit -> disableCache -> TryUserAuth -> anonymous JSON body
 * - GET  api/oauth/wechat: CriticalRateLimit (plus disableCache and TryUserAuth, which are
 *   registered through the shared `:provider` chain below)
 * - POST api/oauth/wechat/bind: UserAuth -> CriticalRateLimit -> raw body
 * - GET  api/oauth/telegram/login, POST api/oauth/telegram/bind/start,
 *   GET  api/oauth/telegram/bind/:flow_token: CriticalRateLimit (legacy 410)
 * - POST api/oauth/email/bind/{start,resend,bind}: UserAuth -> CriticalRateLimit ->
 *   UserCriticalRateLimit(account-security) -> raw body
 * - GET  api/oauth/:provider: CriticalRateLimit -> disableCache -> TryUserAuth
 * - GET/DELETE api/user/oauth/bindings: UserAuth -> disableCache
 */

import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';

import { AuthModule } from './auth.module';
import { ClusterModule } from './cluster.module';
import { ROLE_COMMON_USER } from './common/constants';
import {
  createAuthMiddleware,
  createTryUserAuthMiddleware,
} from './middleware/dashboard-auth';
import { createCriticalRateLimit, createUserCriticalRateLimit } from './middleware/critical-rate-limit';
import { createJsonAnonymousRequestBodyParser, createRawAuthRequestBodyParser } from './middleware/request-body';
import { disableCache } from './middleware/disable-cache';
import { OAuthFlowController, OAuthBindingController } from './controller/oauth-flow';
import { OAuthFlowService } from './service/oauth-flow';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { AccessTokenService } from './service/access-token';
import { AuthSessionService } from './service/auth-session';
import { SecurityVerificationService } from './service/security-verification';
import { loadEnv, type ServerEnv } from './config/env';

@Module({
  imports: [AuthModule, ClusterModule],
  providers: [OAuthFlowService],
  controllers: [OAuthFlowController, OAuthBindingController],
  // The self-service OAuth binding list (`controller/user.go`'s self routes)
  // reuses the same flow service.
  exports: [OAuthFlowService],
})
export class OAuthFlowModule implements NestModule {
  private readonly env: ServerEnv;

  constructor(
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly criticalRateLimit: CriticalRateLimitService,
  ) {
    this.env = loadEnv();
  }

  configure(consumer: MiddlewareConsumer): void {
    const criticalRateLimit = createCriticalRateLimit(this.criticalRateLimit);
    const userAccountSecurityRateLimit = createUserCriticalRateLimit(this.criticalRateLimit, 'account-security');
    const tryUserAuth = createTryUserAuthMiddleware(this.authSession, this.accessTokens);
    const userAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_COMMON_USER);
    const anonymousBodyLimit = this.env.relay.anonymousRequestBodyLimitKb;
    const parseJsonBody = createJsonAnonymousRequestBodyParser(
      anonymousBodyLimit > 0 ? `${anonymousBodyLimit}kb` : Number.POSITIVE_INFINITY,
    );
    const parseRawAuthBody = createRawAuthRequestBodyParser(
      anonymousBodyLimit > 0 ? `${anonymousBodyLimit}kb` : Number.POSITIVE_INFINITY,
    );

    // The WeChat, Telegram legacy, and unified `:provider` GET routes share one
    // chain, because Nest applies middleware per route pattern and
    // `api/oauth/:provider` also matches `api/oauth/wechat`. TryUserAuth is a
    // no-op for the anonymous routes: it only reacts when a bearer token was
    // presented, so the Go chain order is preserved for every callback.
    consumer
      .apply(criticalRateLimit, disableCache, tryUserAuth)
      .forRoutes(
        { path: 'api/oauth/:provider', method: RequestMethod.GET },
        { path: 'api/oauth/telegram/login', method: RequestMethod.GET },
        { path: 'api/oauth/telegram/bind/:flow_token', method: RequestMethod.GET },
      );

    consumer
      .apply(criticalRateLimit, disableCache, tryUserAuth, parseJsonBody)
      .forRoutes({ path: 'api/oauth/state', method: RequestMethod.POST });

    consumer
      .apply(userAuth, criticalRateLimit, disableCache, parseRawAuthBody)
      .forRoutes({ path: 'api/oauth/wechat/bind', method: RequestMethod.POST });

    consumer
      .apply(userAuth, criticalRateLimit, disableCache)
      .forRoutes({ path: 'api/oauth/telegram/bind/start', method: RequestMethod.POST });

    consumer
      .apply(userAuth, criticalRateLimit, userAccountSecurityRateLimit, disableCache, parseRawAuthBody)
      .forRoutes(
        { path: 'api/oauth/email/bind/start', method: RequestMethod.POST },
        { path: 'api/oauth/email/bind/resend', method: RequestMethod.POST },
        { path: 'api/oauth/email/bind', method: RequestMethod.POST },
      );

    consumer
      .apply(userAuth, disableCache)
      .forRoutes(
        { path: 'api/user/oauth/bindings', method: RequestMethod.GET },
        { path: 'api/user/oauth/bindings/:provider_id', method: RequestMethod.DELETE },
      );
  }
}
