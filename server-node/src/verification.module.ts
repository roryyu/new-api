/**
 * `verification.module.ts` — the anonymous account-entry routes of
 * `router/api-router.go:46-48` and `:79`, with the middleware each Gin route
 * declares: the email-verification limiter (`middleware/rate-limit.go`'s fixed
 * 2-per-30-seconds `EV` mark), `CriticalRateLimit`, `TurnstileCheck`, and the
 * anonymous body-size cap.
 */

import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';

import { AuthModule } from './auth.module';
import { DbModule } from './db/db.module';
import { ClusterModule } from './cluster.module';
import { VerificationController } from './controller/verification';
import { loadEnv } from './config/env';
import { createCriticalRateLimit, createEmailVerificationRateLimit } from './middleware/critical-rate-limit';
import { createJsonAnonymousRequestBodyParser } from './middleware/request-body';
import { createTurnstileCheck } from './middleware/turnstile-check';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { RegistrationService } from './service/registration';
import { TurnstileService } from './service/turnstile';

@Module({
  imports: [DbModule, ClusterModule, AuthModule],
  providers: [RegistrationService],
  controllers: [VerificationController],
  exports: [RegistrationService],
})
export class VerificationModule implements NestModule {
  constructor(
    private readonly criticalRateLimit: CriticalRateLimitService,
    private readonly turnstile: TurnstileService,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    const env = loadEnv();
    const limit = env.relay.anonymousRequestBodyLimitKb;
    const criticalRateLimit = createCriticalRateLimit(this.criticalRateLimit);
    const emailVerificationRateLimit = createEmailVerificationRateLimit(this.criticalRateLimit);
    const turnstileCheck = createTurnstileCheck(this.turnstile);
    const anonymousBody = createJsonAnonymousRequestBodyParser(limit > 0 ? `${limit}kb` : Number.POSITIVE_INFINITY);

    // apiRouter.GET("/verification", EmailVerificationRateLimit(), TurnstileCheck(), …)
    consumer
      .apply(emailVerificationRateLimit, turnstileCheck)
      .forRoutes({ path: 'api/verification', method: RequestMethod.GET });
    // apiRouter.GET("/reset_password", CriticalRateLimit(), TurnstileCheck(), …)
    consumer
      .apply(criticalRateLimit, turnstileCheck)
      .forRoutes({ path: 'api/reset_password', method: RequestMethod.GET });
    // apiRouter.POST("/user/reset", CriticalRateLimit(), anonymousRequestBodyLimit, …)
    consumer
      .apply(criticalRateLimit, anonymousBody)
      .forRoutes({ path: 'api/user/reset', method: RequestMethod.POST });
    // userRoute.POST("/register", CriticalRateLimit(), anonymousRequestBodyLimit, TurnstileCheck(), …)
    consumer
      .apply(criticalRateLimit, anonymousBody, turnstileCheck)
      .forRoutes({ path: 'api/user/register', method: RequestMethod.POST });
  }
}
