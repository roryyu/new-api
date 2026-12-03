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
 * The session slice, expressed as Nest route middleware.
 *
 * The original implementation attaches its gates where a route is declared —
 * `userRoute.POST("/auth/refresh", SessionCookieOriginGuard(), CriticalRateLimit(), DisableCache(), RefreshAuth)` —
 * and a port that moved those gates into the handler would lose the one property
 * that makes the router auditable: the middleware chain is visible per route in
 * one place. `configure()` is where that chain lives here.
 *
 * TOTP login verification, discoverable Passkey login, registration, deletion,
 * and step-up Passkey ceremonies are enforced natively.
 */

import {
  MiddlewareConsumer,
  Module,
  NestModule,
  OnModuleInit,
  RequestMethod,
} from '@nestjs/common';

import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER } from './common/constants';
import { loadEnv, type ServerEnv } from './config/env';
import { AccessTokenController } from './controller/access-token';
import { AuthSessionController } from './controller/auth-session';
import { LoginPasskeyController, PasskeyAccountController, PasskeyAdminController, PasskeyController } from './controller/passkey';
import { SecurityVerificationController } from './controller/security-verification';
import { DatabaseService } from './db/database';
import { initializePasswordEncryption } from './model/login-encryption-key';
import { createSessionCookieOriginGuard } from './middleware/auth-origin';
import { createCriticalRateLimit, createUserCriticalRateLimit } from './middleware/critical-rate-limit';
import { addressesUserAccount, createAuthMiddleware } from './middleware/dashboard-auth';
import { createAdminAuditMiddleware } from './middleware/admin-audit';
import { disableCache } from './middleware/disable-cache';
import {
  createJsonAnonymousRequestBodyParser,
  createRawAuthRequestBodyParser,
  parseRequestBody,
} from './middleware/request-body';
import { createRequireSecurityProof } from './middleware/secure-verification';
import { createTurnstileCheck } from './middleware/turnstile-check';
import { AccessTokenService } from './service/access-token';
import { AuthArtifactCleanupService } from './service/auth-artifact-cleanup';
import { AuditLogService } from './service/audit-log';
import { AuthorizationService } from './service/authorization';
import { AuthSessionService } from './service/auth-session';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { LoginVerificationService } from './service/login-verification';
import { PasskeyService } from './service/passkey';
import { SecurityVerificationService, VERIFICATION_SCOPE_CHANNEL_KEY_READ, VERIFICATION_SCOPE_PASSKEY_DELETE } from './service/security-verification';
import { TurnstileService } from './service/turnstile';

@Module({
  providers: [
    AccessTokenService,
    AuthArtifactCleanupService,
    AuditLogService,
    AuthorizationService,
    AuthSessionService,
    LoginVerificationService,
    PasskeyService,
    SecurityVerificationService,
    CriticalRateLimitService,
    TurnstileService,
  ],
  controllers: [
    AccessTokenController,
    AuthSessionController,
    PasskeyAccountController,
    PasskeyAdminController,
    PasskeyController,
    LoginPasskeyController,
    SecurityVerificationController,
  ],
  // One instance per service for the whole app. In the original implementation these are package-level
  // singletons, and `CriticalRateLimitService` proves why that matters: its
  // counters live in memory, so a module that re-provided it would enforce its
  // own independent budget and double the attempts an account really gets.
  exports: [
    AccessTokenService,
    AuthSessionService,
    AuthorizationService,
    LoginVerificationService,
    SecurityVerificationService,
    AuditLogService,
    CriticalRateLimitService,
    TurnstileService,
  ],
})
export class AuthModule implements NestModule, OnModuleInit {
  private readonly env: ServerEnv;

  constructor(
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly database: DatabaseService,
    private readonly criticalRateLimit: CriticalRateLimitService,
    private readonly turnstile: TurnstileService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {
    this.env = loadEnv();
  }

  async onModuleInit(): Promise<void> {
    await initializePasswordEncryption(
      this.database.main,
      this.env.database.passwordLoginEncryptionEnabled,
    );
  }

  configure(consumer: MiddlewareConsumer): void {
    const originGuard = createSessionCookieOriginGuard(this.env);
    const criticalRateLimit = createCriticalRateLimit(this.criticalRateLimit);
    const userCriticalRateLimit = createUserCriticalRateLimit(this.criticalRateLimit, 'security-verification');
    const accessTokenRateLimit = createUserCriticalRateLimit(this.criticalRateLimit, 'access-token');
    const turnstileCheck = createTurnstileCheck(this.turnstile);
    const anonymousBodyLimit = this.env.relay.anonymousRequestBodyLimitKb;
    const parseJsonBody = createJsonAnonymousRequestBodyParser(
      anonymousBodyLimit > 0 ? `${anonymousBodyLimit}kb` : Number.POSITIVE_INFINITY,
    );
    const parseRawAuthBody = createRawAuthRequestBodyParser(
      anonymousBodyLimit > 0 ? `${anonymousBodyLimit}kb` : Number.POSITIVE_INFINITY,
    );
    const userAuth = createAuthMiddleware(this.authSession, this.accessTokens, ROLE_COMMON_USER);
    const adminAudit = createAdminAuditMiddleware(this.auditLog);

    consumer.apply(
      createAuthMiddleware(this.authSession, this.accessTokens, ROLE_ROOT_USER, adminAudit),
      criticalRateLimit,
      disableCache,
      createRequireSecurityProof(this.securityVerification, {
        scope: VERIFICATION_SCOPE_CHANNEL_KEY_READ,
      }),
    ).forRoutes({
      path: 'api/channel/:id/key',
      method: RequestMethod.POST,
    });

    // Login has no ambient cookie credential, and Nest's parser accepts only
    // JSON here: a cross-origin `text/plain` form cannot reach the handler as a
    // parsed login request. It still needs the same cache protection as the
    // public encryption-key response.
    consumer.apply(criticalRateLimit, disableCache, parseJsonBody, turnstileCheck).forRoutes(
      { path: 'api/user/login', method: RequestMethod.POST },
    );
    consumer.apply(criticalRateLimit, disableCache, parseJsonBody).forRoutes(
      { path: 'api/user/login/2fa', method: RequestMethod.POST },
      { path: 'api/user/login/verify', method: RequestMethod.POST },
    );
    consumer.apply(criticalRateLimit, disableCache, parseRawAuthBody).forRoutes(
      { path: 'api/user/login/passkey/begin', method: RequestMethod.POST },
      { path: 'api/user/login/passkey/finish', method: RequestMethod.POST },
      { path: 'api/user/passkey/login/begin', method: RequestMethod.POST },
      { path: 'api/user/passkey/login/finish', method: RequestMethod.POST },
    );
    consumer.apply(disableCache).forRoutes(
      { path: 'api/user/login/encryption-key', method: RequestMethod.GET },
    );

    // The two cookie-driven routes: the origin gate protects the credential that
    // needs no `Authorization` header, so it belongs only here.
    consumer.apply(originGuard, criticalRateLimit, disableCache, parseRequestBody).forRoutes(
      { path: 'api/user/auth/refresh', method: RequestMethod.POST },
      { path: 'api/user/auth/logout', method: RequestMethod.POST },
    );

    consumer.apply(userAuth, disableCache).forRoutes(
      { path: 'api/verify/methods', method: RequestMethod.GET },
    );
    consumer.apply(userAuth, criticalRateLimit, userCriticalRateLimit, disableCache, parseRawAuthBody).forRoutes(
      { path: 'api/verify', method: RequestMethod.POST },
    );

    consumer.apply(disableCache, userAuth, userCriticalRateLimit, parseRawAuthBody).forRoutes(
      { path: 'api/user/passkey/register/begin', method: RequestMethod.POST },
      { path: 'api/user/passkey/register/finish', method: RequestMethod.POST },
      { path: 'api/user/passkey/verify/begin', method: RequestMethod.POST },
      { path: 'api/user/passkey/verify/finish', method: RequestMethod.POST },
    );
    consumer.apply(disableCache, userAuth, createRequireSecurityProof(
      this.securityVerification,
      { scope: VERIFICATION_SCOPE_PASSKEY_DELETE },
    )).forRoutes(
      { path: 'api/user/passkey', method: RequestMethod.DELETE },
    );
    consumer.apply(disableCache, userAuth).forRoutes(
      { path: 'api/user/passkey', method: RequestMethod.GET },
    );

    consumer.apply(userAuth, disableCache).forRoutes(
      { path: 'api/user/access_tokens', method: RequestMethod.GET },
      { path: 'api/user/access_tokens/catalog', method: RequestMethod.GET },
      { path: 'api/user/access_tokens/scopes', method: RequestMethod.GET },
    );
    consumer.apply(userAuth, criticalRateLimit, accessTokenRateLimit, disableCache, parseRequestBody).forRoutes(
      { path: 'api/user/access_tokens', method: RequestMethod.POST },
      { path: 'api/user/access_tokens/:id', method: RequestMethod.PATCH },
      { path: 'api/user/access_tokens/:id', method: RequestMethod.DELETE },
      { path: 'api/user/access_tokens/legacy', method: RequestMethod.DELETE },
    );

    consumer.apply(createAuthMiddleware(this.authSession, this.accessTokens, ROLE_ADMIN_USER, adminAudit, addressesUserAccount)).forRoutes(
      { path: 'api/user/:id/reset_passkey', method: RequestMethod.DELETE },
    );
    // `selfRoute.Use(DisableCache(), UserAuth())` for the session manager.
    consumer.apply(disableCache, userAuth).forRoutes(
      { path: 'api/user/sessions', method: RequestMethod.GET },
      { path: 'api/user/sessions/:sid', method: RequestMethod.DELETE },
      { path: 'api/user/sessions/revoke-others', method: RequestMethod.POST },
    );
  }
}
