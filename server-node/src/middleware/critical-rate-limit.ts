import type { NextFunction, Request, Response } from 'express';

import { apiErrorStatus } from '../common/api-response';
import { newMessage } from '../common/message';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { clientIpForLog } from '../http/client-ip';
import type { CriticalRateLimitService } from '../service/critical-rate-limit';
import { getAuthIdentity } from './dashboard-auth';

export function createUserCriticalRateLimit(
  limiter: CriticalRateLimitService,
  scope: string,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    const userId = getAuthIdentity(res)?.userId ?? 0;
    if (userId <= 0) {
      res.status(401).end();
      return;
    }
    try {
      const decision = await limiter.checkUser(userId, scope);
      if (!decision.allowed) {
        if (decision.retryAfterSeconds > 0) res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        res.status(429).end();
        return;
      }
      next();
    } catch (error) {
      sysError(logText('user rate limit check failed (mark=%s error_type=%s)', scope,
        error instanceof Error ? error.name : 'unknown'));
      res.status(500).end();
    }
  };
}

export function createCriticalRateLimit(
  limiter: CriticalRateLimitService,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    try {
      const decision = await limiter.check(clientIpForLog(req.ip));
      if (!decision.allowed) {
        if (decision.retryAfterSeconds > 0) {
          res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        }
        res.status(429).end();
        return;
      }
      next();
    } catch (error) {
      sysError(logText(
        'rate limit check failed (mark=%s): %v',
        'CT',
        error instanceof Error ? error.name : 'unknown error',
      ));
      res.status(500).end();
    }
  };
}

/**
 * `middleware.GlobalAPIRateLimit`: the GA budget for the /api group
 * (router/api-router.go:23) and the dashboard billing routes
 * (router/dashboard.go:14). Go mounts the limiter inside the group, so an
 * unmatched /api path falls to NoRoute and consumes the web budget instead;
 * this Express middleware cannot know whether Nest will match, so unmatched
 * /api paths consume GA here — the documented deviation.
 */
export function createGlobalApiRateLimit(
  limiter: CriticalRateLimitService,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    if (!globalApiRateLimitPath(req)) {
      next();
      return;
    }
    try {
      const decision = await limiter.checkGlobal('GA', clientIpForLog(req.ip));
      if (!decision.allowed) {
        if (decision.retryAfterSeconds > 0) {
          res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        }
        res.status(429).end();
        return;
      }
      next();
    } catch (error) {
      sysError(logText(
        'rate limit check failed (mark=%s): %v',
        'GA',
        error instanceof Error ? error.name : 'unknown error',
      ));
      res.status(500).end();
    }
  };
}

/**
 * `middleware.EmailVerificationRateLimit`, mounted by Go on
 * `GET /api/verification` (router/api-router.go:46) and
 * `POST /api/oauth/email/bind/start|resend` (router/api-router.go:51-52).
 * This is the one limiter that answers a rejection with a body, because the
 * console shows the remaining wait. Go's memory branch omits the number; here
 * the full 30-second window is reported instead, the same conservative upper
 * bound `writeRateLimited` uses for every other mark.
 */
export function createEmailVerificationRateLimit(
  limiter: CriticalRateLimitService,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    try {
      const decision = await limiter.checkEmailVerification(clientIpForLog(req.ip));
      if (!decision.allowed) {
        res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        apiErrorStatus(res, 429, newMessage('Please wait {{seconds}} seconds before requesting another verification code.', {
          seconds: decision.retryAfterSeconds,
        }));
        return;
      }
      next();
    } catch (error) {
      sysError(logText(
        'rate limit check failed (mark=%s): %v',
        'EV',
        error instanceof Error ? error.name : 'unknown error',
      ));
      res.status(500).end();
    }
  };
}

/** `router/dashboard.go` bills exactly these four paths through the GA budget. */
function globalApiRateLimitPath(req: Request): boolean {
  if (req.path === '/api' || req.path.startsWith('/api/')) return true;
  return GLOBAL_API_BILLING_PATHS.has(req.path);
}

const GLOBAL_API_BILLING_PATHS = new Set([
  '/dashboard/billing/subscription',
  '/dashboard/billing/usage',
  '/v1/dashboard/billing/subscription',
  '/v1/dashboard/billing/usage',
]);
