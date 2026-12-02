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
import type { NextFunction, Request, Response } from 'express';

import { CONTEXT_KEY_AUDIT_LOGGED, CONTEXT_KEY_USER_ID } from '../constant/context';
import { AuditLogService, auditResponseSuccess } from '../service/audit-log';

const MAX_RESPONSE_CAPTURE = 64 * 1024;

/**
 * `middleware/audit.go:44` `auditRouteActions` — the write routes whose handler did
 * not instrument a precise audit row and whose action is therefore derived from the
 * route template. An unmapped write becomes `generic` with the method and route as its
 * parameters; the console renders a mapped action from its own i18n template.
 */
const AUDIT_ROUTE_ACTIONS: Record<string, string> = {
  'POST /api/user/topup/complete': 'user.topup_complete',
  'DELETE /api/user/:id/reset_passkey': 'user.reset_passkey',
  'DELETE /api/user/:id/oauth/bindings/:provider_id': 'user.oauth_unbind',
  'POST /api/option/payment_compliance': 'option.payment_compliance',
  'POST /api/option/rest_model_ratio': 'option.reset_ratio',
  'DELETE /api/option/channel_affinity_cache': 'option.clear_affinity_cache',
  'POST /api/custom-oauth-provider': 'custom_oauth.create',
  'PUT /api/custom-oauth-provider/:id': 'custom_oauth.update',
  'DELETE /api/custom-oauth-provider/:id': 'custom_oauth.delete',
  'DELETE /api/performance/disk_cache': 'performance.clear_disk_cache',
  'POST /api/performance/gc': 'performance.gc',
  'DELETE /api/performance/logs': 'performance.clear_logs',
  'PUT /api/redemption': 'redemption.update',
  'POST /api/redemption/batch': 'redemption.delete_batch',
  'DELETE /api/redemption/:id': 'redemption.delete',
  'DELETE /api/redemption/invalid': 'redemption.delete_invalid',
  'POST /api/prefill_group': 'prefill_group.create',
  'PUT /api/prefill_group': 'prefill_group.update',
  'DELETE /api/prefill_group/:id': 'prefill_group.delete',
  'POST /api/vendors': 'vendor.create',
  'PUT /api/vendors': 'vendor.update',
  'DELETE /api/vendors/:id': 'vendor.delete',
  'POST /api/models': 'model.create',
  'PUT /api/models': 'model.update',
  'DELETE /api/models/:id': 'model.delete',
  'POST /api/models/sync_upstream': 'model.sync_upstream',
  'POST /api/deployments': 'deployment.create',
  'PUT /api/deployments/:id': 'deployment.update',
  'DELETE /api/deployments/:id': 'deployment.delete',
  'POST /api/subscription/admin/plans': 'subscription.plan_create',
  'PUT /api/subscription/admin/plans/:id': 'subscription.plan_update',
  'POST /api/subscription/admin/bind': 'subscription.bind',
  'POST /api/system-task/log-cleanup': 'log.cleanup_start',
};

/**
 * `middleware/audit.go:101-179` — the admin/root write-operation audit fallback Go
 * installs inside `authHelper` when `minRole >= RoleAdminUser`, so every privileged
 * write leaves a trail even when a new route forgets to instrument one. A handler that
 * records its own audit row marks the request through `markAuditLogged` and this
 * fallback then stands down.
 */
export function createAdminAuditMiddleware(
  auditLog: AuditLogService,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (!isWriteMethod(req.method)) {
      next();
      return;
    }
    const chunks: Buffer[] = [];
    let captured = 0;
    const capture = (chunk: unknown): void => {
      if (chunk === undefined || chunk === null || captured >= MAX_RESPONSE_CAPTURE) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = MAX_RESPONSE_CAPTURE - captured;
      chunks.push(data.subarray(0, remaining));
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
      if (res.locals[CONTEXT_KEY_AUDIT_LOGGED] === true) return;
      // `req.route` is only resolved once the router has matched the handler, so the
      // template has to be read here rather than when the tee was installed.
      const route = `${req.baseUrl}${req.route?.path ?? req.path}`;
      // Go's router reports a group-root write as `/api/redemption/`; the Nest
      // equivalent may register either spelling, so the map is keyed without it.
      const action = AUDIT_ROUTE_ACTIONS[`${req.method} ${route.replace(/\/$/, '')}`] ?? 'generic';
      const params: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.params ?? {})) params[key] = String(value);
      void auditLog.recordOperationAudit(
        req,
        res,
        typeof res.locals[CONTEXT_KEY_USER_ID] === 'number' ? (res.locals[CONTEXT_KEY_USER_ID] as number) : 0,
        action,
        action === 'generic' ? { method: req.method, route } : {},
        `${req.method} ${route}`,
        {
          method: req.method,
          route,
          path: route,
          status: res.statusCode,
          success: auditResponseSuccess(res.statusCode, Buffer.concat(chunks)),
          params,
        },
      );
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  };
}

function isWriteMethod(method: string): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}
