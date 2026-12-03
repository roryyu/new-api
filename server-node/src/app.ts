/**
 * The Nest application of the gateway: `AppModule` plus the original gateway engine
 * setup that applies to every request.
 *
 * Split from `main.ts` so a test can create the same application and drive it
 * through `supertest` without opening a socket or installing signal handlers.
 * What happens here is what the original gateway does between
 * `gin.New()`/`server.Use(...)` and `server.Listen()`:
 *
 * - `middleware.ConfigureTrustedProxies` — the trust list that decides which
 *   client addresses the gateway believes.
 * - `globalMiddleware` — request id, version, i18n, compression and the access
 * logger, in the order the original gateway registers them.
 * - The route groups under `/api`, `/v1`, `/pg`, `/dash-api`, `/webhook` and `/`,
 *   which `AppModule` contributes through `NoRouteModule`.
 *
 * The Node port has no dependency on the original implementation binary: every route group the original implementation
 * gateway registers has a controller here, and a path it does not register is
 * answered by the same `NoRoute` chain — a JSON 404 under `/v1`, `/api` and
 * `/assets`, or the SPA document everywhere else.
 */

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Application, raw, type NextFunction, type Request, type Response } from 'express';

import { AppModule } from './app.module';
import { loadEnv, ServerEnv } from './config/env';
import { logText } from './common/log-text';
import { resolveClientIp } from './http/client-ip';
import { globalMiddleware } from './http/global.middleware';
import { resolveTrustedProxies } from './http/trusted-proxies';
import { createAccessTokenAuditMiddleware } from './middleware/access-token-audit';
import { bodyStorageCleanup } from './middleware/body-cleanup';
import { createGlobalApiRateLimit } from './middleware/critical-rate-limit';
import { bodyParserExceptCriticalAuthRoutes } from './middleware/request-body';
import { AccessTokenService } from './service/access-token';
import { AuditLogService } from './service/audit-log';
import { CriticalRateLimitService } from './service/critical-rate-limit';
import { TaskNativeRouteService } from './service/task-native-route';

/**
 * The the original gateway engine setup. Gin registers its middleware before any route, so
 * this runs before `listen`, which places it ahead of Nest's router.
 */
export function configureEngine(app: INestApplication, env: ServerEnv): Application {
  const expressApp = app.getHttpAdapter().getInstance() as Application;
  // Gin does not advertise the framework, and Express would add the header.
  expressApp.disable('x-powered-by');

  let proxies: string[];
  try {
    proxies = resolveTrustedProxies(env.server.trustedProxies).cidrs;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // `common.FatalLog` refuses to start on an unusable proxy policy, because a
    // wrong trust list changes which client IPs the gateway believes.
    throw new Error(logText('failed to configure trusted proxies: %s', message));
  }
  expressApp.set('trust proxy', proxies.length > 0 ? proxies : false);

  // Express resolves only X-Forwarded-For; Gin also falls back to X-Real-IP.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.defineProperty(req, 'ip', {
      configurable: true,
      enumerable: true,
      value: resolveClientIp(
        req.socket.remoteAddress,
        req.get('x-forwarded-for') ?? '',
        req.get('x-real-ip') ?? '',
        proxies,
      ),
    });
    next();
  });
  app.use(globalMiddleware);
  // / / —
  // body storages and file caches registered on a request are released when the
  // response closes. Static routes register nothing, so the hook is a no-op there.
  app.use(bodyStorageCleanup);
  app.use(createAccessTokenAuditMiddleware(app.get(AccessTokenService), app.get(AuditLogService)));
  // The original implementation mounts GlobalAPIRateLimit after AccessTokenAudit so the audit captures
  // 429s; the same order applies here.
  app.use(createGlobalApiRateLimit(app.get(CriticalRateLimitService)));
  app.use(raw({
    type: (request) =>
      typeof request.headers['content-type'] === 'string' &&
      request.headers['content-type'].toLowerCase().startsWith('multipart/form-data'),
    limit: `${env.relay.maxFileDownloadMb > 0 ? env.relay.maxFileDownloadMb : 64}mb`,
  }));
  const nativeRoutes = app.get(TaskNativeRouteService);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (nativeRoutes.defersToHost(req.method, req.path) || !nativeRoutes.matches(req.method, req.path)) {
      next();
      return;
    }
    raw({
      type: (request) => typeof request.headers['content-type'] === 'string' &&
        /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(request.headers['content-type']),
      limit: '100kb',
    })(req, res, next);
  });
  app.use(bodyParserExceptCriticalAuthRoutes);
  return expressApp;
}

/**
 * The application the original gateway builds, with its middleware and routes attached but
 * not listening. `app.init()` is called so the router is mounted, which lets the
 * caller either attach a socket or hand the Express instance to a test client.
 */
export async function createApp(env: ServerEnv = loadEnv()): Promise<{
  app: INestApplication;
  expressApp: Application;
}> {
  const app = await NestFactory.create(AppModule, { logger: false, bodyParser: false });
  try {
    const expressApp = configureEngine(app, env);
    // `init()` mounts Nest's router on the Express instance; the caller then
    // either attaches a socket or hands it to a test client.
    await app.init();
    return { app, expressApp };
  } catch (error) {
    // A half-configured engine must not leave a container alive that no one can
    // close. `main.ts` answers the failure with `common.FatalLog` and exits.
    await app.close();
    throw error;
  }
}
