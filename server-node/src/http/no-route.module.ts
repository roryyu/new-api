/**
 * Gin's `NoRoute` chain, reached through Nest's unmatched-route 404.
 *
 * Nest registers a not-found handler that throws `NotFoundException` with the
 * text `Cannot ${method} ${url}`. `PanicFilter` recognizes exactly that and
 * hands the request to the handler below, which runs the JavaScript task-plugin
 * dispatcher before the `FRONTEND_BASE_URL` redirect, the build files, then the
 * JSON 404 or the SPA document, matching `router/main.go` and `router/web-router.go`.
 *
 * A wildcard controller is not used, because a controller registered in an
 * imported module can be mounted before the controllers that will be ported
 * later, and Express lets the first matching layer answer. The exception filter
 * always runs last, which is where Gin puts `NoRoute`.
 *
 * Consequence for ported controllers: a deliberate not-found answer must use
 * the gateway's own shapes in `src/http/error-shapes.ts`, never a bare
 * `NotFoundException`, or it would be treated as an unmatched route.
 *
 * Not ported yet, and therefore not applied to these paths: the web-path arm
 * of `AccessTokenAudit` (the Node port audits only `/api` requests). The
 * global gzip middleware of `router/web-router.go` is applied by
 * `createWebFallback` for non-build-file answers. `main.go` disables the
 * global gzip middleware because it breaks streaming replies.
 *
 * The frontend mode is resolved once, when Nest builds this service, because
 * `router/main.go` decides it at startup and logs the master-node notice once
 * rather than per request.
 */

import { Injectable, Module } from '@nestjs/common';
import { NextFunction, Request, RequestHandler, Response } from 'express';

import { loadEnv } from '../config/env';
import { logText } from '../common/log-text';
import { sysError, sysLog } from '../common/sys-log';
import { clientIpForLog } from './client-ip';
import { isFrontendBuildFile, selectFallback } from './static';
import { CriticalRateLimitService } from '../service/critical-rate-limit';
import { AuthModule } from '../auth.module';
import { RelayModule } from '../relay/relay.module';
import { TaskNativeRouteService } from '../service/task-native-route';

@Injectable()
export class NoRouteService {
  private readonly handler: RequestHandler;
  private readonly webRateLimit: boolean;
  private readonly frontendPath: string;

  constructor(
    private readonly nativeRoutes: TaskNativeRouteService,
    private readonly rateLimit: CriticalRateLimitService,
  ) {
    const env = loadEnv();
    const fallback = selectFallback(env.server.frontendBaseUrl, env.server.frontendPath, env.server.isMasterNode);
    if (fallback.log !== '') sysLog(fallback.log);
    this.handler = fallback.handler;
    this.webRateLimit = fallback.web;
    this.frontendPath = env.server.frontendPath;
  }

  async handle(req: Request, res: Response, _next: NextFunction): Promise<void> {
    // router/web-router.go: GlobalWebRateLimit runs after the plugin
    // dispatcher, so plugin-matched requests skip it. The one case Node still
    // limits is a wrong-method plugin request: dispatch answers 405 after the
    // budget is consumed, where Go's dispatcher 405s before the limiter.
    if (this.webRateLimit && !this.nativeRoutes.matches(req.method, req.path)) {
      const mark = isFrontendBuildFile(this.frontendPath, req.path) ? 'GS' : 'GW';
      try {
        const decision = await this.rateLimit.checkGlobal(mark, clientIpForLog(req.ip));
        if (!decision.allowed) {
          if (decision.retryAfterSeconds > 0) res.setHeader('Retry-After', String(decision.retryAfterSeconds));
          res.status(429).end();
          return;
        }
      } catch (error) {
        sysError(logText('rate limit check failed (mark=%s): %v', mark, error instanceof Error ? error.name : 'unknown error'));
        res.status(500).end();
        return;
      }
    }
    let continued = false;
    const fallback = (error?: unknown): void => {
      if (continued) return;
      continued = true;
      if (error !== undefined) throw error;
      this.handler(req, res, (handlerError?: unknown) => {
        if (handlerError !== undefined) throw handlerError;
      });
    };
    const handled = await this.nativeRoutes.dispatch(req, res, fallback);
    if (!handled) fallback();
  }
}

@Module({ imports: [RelayModule, AuthModule], providers: [NoRouteService], exports: [NoRouteService] })
export class NoRouterModule {}
