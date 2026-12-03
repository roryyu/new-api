/**
 * The engine-level middleware chain of the original gateway, in registration order:
 * `middleware.RequestId()`, `middleware.Version()`, `middleware.I18n()`, then
 * the formatter installed by `middleware.SetUpLogger()`.
 *
 * `PanicRecover` is registered before these; in Nest that outer layer is
 * the global exception filter, so it does not appear here.
 *
 * Deliberately absent: the global gzip middleware is commented out in
 * The original gateway because it breaks SSE, so the port must not enable it either.
 */

import { NextFunction, Request, Response } from 'express';

import { VERSION } from '../config/env';
import { REQUEST_ID_KEY, newRequestId } from '../common/request-id';
import { setRequestValue } from '../common/request-cleanup';
import { logWriter } from '../common/log-writer';
import { parseAcceptLanguage } from '../i18n';
import { CONTEXT_KEY_LANGUAGE, ROUTE_TAG_KEY } from '../constant/context';
import { accessLine } from './access-log';
import { clientIpForLog } from './client-ip';

export function globalMiddleware(req: Request, res: Response, next: NextFunction): void {
  // middleware.RequestId: the id is stored in the request and echoed back.
  const requestId = newRequestId();
  res.locals[REQUEST_ID_KEY] = requestId;
  // The same value is reachable from the request object, so a service that holds
  // only `req` can still name the request in a log line.
  setRequestValue(req, REQUEST_ID_KEY, requestId);
  res.setHeader(REQUEST_ID_KEY, requestId);

  // middleware.Version
  res.setHeader('X-New-Api-Version', VERSION);

  // middleware.I18n: the user-setting branch arrives with the auth layer.
  const header = req.headers['accept-language'];
  res.locals[CONTEXT_KEY_LANGUAGE] = parseAcceptLanguage(typeof header === 'string' ? header : undefined);

  // middleware.SetUpLogger: Gin measures from the start of the chain, so the
  // latency covers the handler and everything after it.
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const tag = res.locals[ROUTE_TAG_KEY];
    // `gin.LoggerWithConfig({Output: common.LogWriter})` — through the
    // indirection, so a rotated log file keeps receiving access lines.
    logWriter.write(
      accessLine({
        now: new Date(),
        tag: typeof tag === 'string' ? tag : '',
        requestId,
        statusCode: res.statusCode,
        latencyNs: Number(process.hrtime.bigint() - startedAt),
        clientIp: clientIpForLog(req.ip),
        method: req.method,
        rawUrl: req.originalUrl,
      }),
    );
  });

  next();
}
