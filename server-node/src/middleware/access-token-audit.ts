import type { NextFunction, Request, Response } from 'express';

import { newRequestId, REQUEST_ID_KEY } from '../common/request-id';
import { AccessTokenService, type AccessTokenLookup } from '../service/access-token';
import { auditResponseSuccess, AuditLogService } from '../service/audit-log';
import { parseDashboardAccessToken } from '../service/auth-token';
import { authorizationToken } from './dashboard-auth';

const MAX_RESPONSE_CAPTURE = 64 * 1024;

export function createAccessTokenAuditMiddleware(
  accessTokens: AccessTokenService,
  auditLog: AuditLogService,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (req.path !== '/api' && !req.path.startsWith('/api/')) {
      next();
      return;
    }
    void beginAudit(accessTokens, auditLog, req, res).then(() => next()).catch(() => next());
  };
}

async function beginAudit(
  accessTokens: AccessTokenService,
  auditLog: AuditLogService,
  req: Request,
  res: Response,
): Promise<void> {
  const { value: raw, ok } = authorizationToken(req.headers['authorization'] as string | undefined);
  if (!ok) return;
  const parsed = await parseDashboardAccessToken(raw);
  if (parsed.internal) return;
  const lookup = await accessTokens.lookup(raw);
  if (lookup.user === null) return;

  res.locals['access_token_lookup'] = lookup;
  res.locals['access_token_audit_params'] = {};
  const eventId = newRequestId();
  const body: Buffer[] = [];
  let captured = 0;
  const capture = (chunk: unknown): void => {
    if (chunk === undefined || chunk === null || captured >= MAX_RESPONSE_CAPTURE) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const remaining = MAX_RESPONSE_CAPTURE - captured;
    body.push(data.subarray(0, remaining));
    captured += Math.min(data.length, remaining);
  };
  const write = res.write.bind(res);
  res.write = ((chunk: unknown, ...args: unknown[]) => {
    capture(chunk);
    return Reflect.apply(write, res, [chunk, ...args]);
  }) as Response['write'];
  const end = res.end.bind(res);
  res.end = ((chunk?: unknown, ...args: unknown[]) => {
    capture(chunk);
    return Reflect.apply(end, res, chunk === undefined ? args : [chunk, ...args]);
  }) as Response['end'];

  let recorded = false;
  const finish = (): void => {
    if (recorded) return;
    recorded = true;
    const responseBody = Buffer.concat(body);
    const requestIdValue = res.locals[REQUEST_ID_KEY];
    const requestId = typeof requestIdValue === 'string' && requestIdValue !== '' ? requestIdValue : newRequestId();
    const params = res.locals['access_token_audit_params'];
    const metadata = params !== null && typeof params === 'object' && !Array.isArray(params)
      ? params as Record<string, unknown>
      : {};
    void auditLog.recordAccessTokenAudit(
      req,
      lookup,
      res.statusCode,
      auditResponseSuccess(res.statusCode, responseBody),
      eventId,
      requestId,
      typeof metadata['failure_reason'] === 'string' ? metadata['failure_reason'] : '',
      typeof metadata['required_scope'] === 'string' ? metadata['required_scope'] : '',
    );
  };
  res.once('finish', finish);
  res.once('close', finish);
}
