/**
 * The subscription feature module: the `/api/subscription` slice of
 * expressed as Nest route middleware.
 *
 * The original implementation attaches its gates where a route is declared — user routes under
 * `UserAuth()`, the pay endpoints under `CriticalRateLimit()`, the epay
 * callbacks with no auth at all, and the admin endpoints under `AdminAuth()`.
 * `configure()` keeps that chain visible per route in one place.
 */

import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';

import { ROLE_ADMIN_USER, ROLE_COMMON_USER } from './common/constants';
import { AuthModule } from './auth.module';
import { SubscriptionController } from './controller/subscription';
import { createCriticalRateLimit } from './middleware/critical-rate-limit';
import { createAuthMiddleware } from './middleware/dashboard-auth';
import { createAdminAuditMiddleware } from './middleware/admin-audit';
import { disableCache } from './middleware/disable-cache';
import { parseRequestBody } from './middleware/request-body';
import { AccessTokenService } from './service/access-token';
import { AuthSessionService } from './service/auth-session';
import { AuditLogService } from './service/audit-log';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { SubscriptionService } from './service/subscription';

@Module({
  imports: [AuthModule],
  providers: [SubscriptionService],
  controllers: [SubscriptionController],
  exports: [SubscriptionService],
})
export class SubscriptionModule implements NestModule {
  constructor(
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly criticalRateLimitService: CriticalRateLimitService,
    private readonly auditLog: AuditLogService,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    const userAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_COMMON_USER);
    const adminAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_ADMIN_USER, createAdminAuditMiddleware(this.auditLog));
    const criticalRateLimit = createCriticalRateLimit(this.criticalRateLimitService);

    // Read routes: `subscriptionRoute` with `UserAuth()` + `DisableCache()`.
    // The app disables the global body parser, so the preference PUT parses its
    // JSON body here while the GETs need nothing.
    consumer.apply(userAuth, disableCache).forRoutes(
      { path: 'api/subscription/plans', method: RequestMethod.GET },
      { path: 'api/subscription/self', method: RequestMethod.GET },
    );
    consumer.apply(userAuth, disableCache, parseRequestBody).forRoutes({
      path: 'api/subscription/self/preference',
      method: RequestMethod.PUT,
    });

    // Pay endpoints: `CriticalRateLimit()` guards every purchase request.
    consumer.apply(userAuth, criticalRateLimit, disableCache, parseRequestBody).forRoutes(
      { path: 'api/subscription/balance/pay', method: RequestMethod.POST },
      { path: 'api/subscription/epay/pay', method: RequestMethod.POST },
      { path: 'api/subscription/stripe/pay', method: RequestMethod.POST },
      { path: 'api/subscription/creem/pay', method: RequestMethod.POST },
      { path: 'api/subscription/waffo-pancake/pay', method: RequestMethod.POST },
    );

    // Gateway callbacks carry no session: verify signatures, never auth.
    // `parseRequestBody` preserves the raw form body the signature checks read.
    consumer.apply(parseRequestBody).forRoutes(
      { path: 'api/subscription/epay/notify', method: RequestMethod.POST },
      { path: 'api/subscription/epay/return', method: RequestMethod.POST },
    );

    // Admin management endpoints: `AdminAuth()` + `DisableCache()`.
    consumer.apply(adminAuth, disableCache, parseRequestBody).forRoutes(
      { path: 'api/subscription/admin/plans', method: RequestMethod.GET },
      { path: 'api/subscription/admin/plans', method: RequestMethod.POST },
      { path: 'api/subscription/admin/plans/:id', method: RequestMethod.PUT },
      { path: 'api/subscription/admin/plans/:id', method: RequestMethod.PATCH },
      { path: 'api/subscription/admin/bind', method: RequestMethod.POST },
      { path: 'api/subscription/admin/plans/:id/subscriptions/reset', method: RequestMethod.POST },
      { path: 'api/subscription/admin/users/:id/subscriptions', method: RequestMethod.GET },
      { path: 'api/subscription/admin/users/:id/subscriptions', method: RequestMethod.POST },
      { path: 'api/subscription/admin/users/:id/subscriptions/reset', method: RequestMethod.POST },
      { path: 'api/subscription/admin/user_subscriptions/:id/invalidate', method: RequestMethod.POST },
      { path: 'api/subscription/admin/user_subscriptions/:id', method: RequestMethod.DELETE },
    );
  }
}
