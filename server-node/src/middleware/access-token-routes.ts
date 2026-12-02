import type { Permission } from '../service/authorization';

export type AccessTokenRouteKind = 'scope' | 'any' | 'session';

export interface AccessTokenRouteRule {
  kind: AccessTokenRouteKind;
  scope: string;
}

const scope = (value: string): AccessTokenRouteRule => ({ kind: 'scope', scope: value });
const anyRule: AccessTokenRouteRule = { kind: 'any', scope: '' };
const sessionRule: AccessTokenRouteRule = { kind: 'session', scope: '' };

const entries: Array<[string, AccessTokenRouteRule]> = [
  ['GET /api/models', scope('profile:read')],
  ['GET /api/status/test', scope('log:read')],
  ['GET /api/pricing', anyRule],
  ['GET /api/perf-metrics/summary', anyRule],
  ['GET /api/perf-metrics', anyRule],
  ['GET /api/rankings', anyRule],
  ['POST /api/oauth/state', sessionRule],
  ['POST /api/oauth/email/bind/start', scope('account_security:write')],
  ['POST /api/oauth/email/bind/resend', scope('account_security:write')],
  ['POST /api/oauth/email/bind', scope('account_security:write')],
  ['POST /api/oauth/wechat/bind', scope('account_security:write')],
  ['POST /api/oauth/telegram/bind/start', sessionRule],
  ['GET /api/oauth/:provider', sessionRule],
  ['GET /api/verify/methods', anyRule],
  ['POST /api/verify', anyRule],

  ['GET /api/user/sessions', sessionRule],
  ['DELETE /api/user/sessions/:sid', sessionRule],
  ['POST /api/user/sessions/revoke-others', sessionRule],
  ['GET /api/user/self/groups', scope('profile:read')],
  ['GET /api/user/self', scope('profile:read')],
  ['GET /api/user/models', scope('profile:read')],
  ['PUT /api/user/self', scope('profile:write')],
  ['DELETE /api/user/self', scope('account_security:write')],
  ['GET /api/user/access_tokens', sessionRule],
  ['GET /api/user/access_tokens/catalog', sessionRule],
  ['GET /api/user/access_tokens/scopes', sessionRule],
  ['POST /api/user/access_tokens', sessionRule],
  ['PATCH /api/user/access_tokens/:id', sessionRule],
  ['DELETE /api/user/access_tokens/:id', sessionRule],
  ['DELETE /api/user/access_tokens/legacy', sessionRule],
  ['GET /api/user/passkey', scope('account_security:read')],
  ['POST /api/user/passkey/register/begin', scope('account_security:write')],
  ['POST /api/user/passkey/register/finish', scope('account_security:write')],
  ['POST /api/user/passkey/verify/begin', anyRule],
  ['POST /api/user/passkey/verify/finish', anyRule],
  ['DELETE /api/user/passkey', scope('account_security:write')],
  ['GET /api/user/aff', scope('wallet:read')],
  ['GET /api/user/topup/info', scope('wallet:read')],
  ['GET /api/user/topup/self', scope('wallet:read')],
  ['POST /api/user/topup', scope('wallet:write')],
  ['POST /api/user/pay', scope('wallet:write')],
  ['POST /api/user/amount', scope('wallet:read')],
  ['POST /api/user/stripe/pay', scope('wallet:write')],
  ['POST /api/user/stripe/amount', scope('wallet:read')],
  ['POST /api/user/creem/pay', scope('wallet:write')],
  ['POST /api/user/waffo/amount', scope('wallet:read')],
  ['POST /api/user/waffo/pay', scope('wallet:write')],
  ['POST /api/user/waffo-pancake/amount', scope('wallet:read')],
  ['POST /api/user/waffo-pancake/pay', scope('wallet:write')],
  ['POST /api/user/aff_transfer', scope('wallet:write')],
  ['PUT /api/user/setting', scope('profile:write')],
  ['GET /api/user/2fa/status', scope('account_security:read')],
  ['POST /api/user/2fa/setup', scope('account_security:write')],
  ['POST /api/user/2fa/enable', scope('account_security:write')],
  ['POST /api/user/2fa/disable', scope('account_security:write')],
  ['POST /api/user/2fa/backup_codes', scope('account_security:write')],
  ['GET /api/user/checkin', scope('wallet:read')],
  ['POST /api/user/checkin', scope('wallet:write')],
  ['GET /api/user/oauth/bindings', scope('account_security:read')],
  ['DELETE /api/user/oauth/bindings/:provider_id', scope('account_security:write')],

  ['GET /api/user/', scope('user:read')],
  ['GET /api/user/topup', scope('billing:read')],
  ['POST /api/user/topup/complete', scope('billing:write')],
  ['GET /api/user/search', scope('user:read')],
  ['GET /api/user/:id/oauth/bindings', scope('user:read')],
  ['DELETE /api/user/:id/oauth/bindings/:provider_id', scope('user:write')],
  ['DELETE /api/user/:id/bindings/:binding_type', scope('user:write')],
  ['GET /api/user/:id', scope('user:read')],
  ['POST /api/user/', scope('user:write')],
  ['POST /api/user/manage', scope('user:write')],
  ['PUT /api/user/', scope('user:write')],
  ['DELETE /api/user/:id', scope('user:write')],
  ['DELETE /api/user/:id/reset_passkey', scope('user:write')],
  ['GET /api/user/2fa/stats', scope('user:read')],
  ['DELETE /api/user/:id/2fa', scope('user:write')],

  ['GET /api/subscription/plans', scope('wallet:read')],
  ['GET /api/subscription/self', scope('wallet:read')],
  ['PUT /api/subscription/self/preference', scope('wallet:write')],
  ['POST /api/subscription/balance/pay', scope('wallet:write')],
  ['POST /api/subscription/epay/pay', scope('wallet:write')],
  ['POST /api/subscription/stripe/pay', scope('wallet:write')],
  ['POST /api/subscription/creem/pay', scope('wallet:write')],
  ['POST /api/subscription/waffo-pancake/pay', scope('wallet:write')],
  ['GET /api/subscription/admin/plans', scope('billing:read')],
  ['POST /api/subscription/admin/plans', scope('billing:write')],
  ['PUT /api/subscription/admin/plans/:id', scope('billing:write')],
  ['PATCH /api/subscription/admin/plans/:id', scope('billing:write')],
  ['POST /api/subscription/admin/bind', scope('billing:write')],
  ['POST /api/subscription/admin/plans/:id/subscriptions/reset', scope('billing:write')],
  ['GET /api/subscription/admin/users/:id/subscriptions', scope('billing:read')],
  ['POST /api/subscription/admin/users/:id/subscriptions', scope('billing:write')],
  ['POST /api/subscription/admin/users/:id/subscriptions/reset', scope('billing:write')],
  ['POST /api/subscription/admin/user_subscriptions/:id/invalidate', scope('billing:write')],
  ['DELETE /api/subscription/admin/user_subscriptions/:id', scope('billing:write')],

  ['GET /api/option/', scope('option:read')],
  ['GET /api/option/request_policy', scope('option:read')],
  ['PATCH /api/option/request_policy', scope('option:write')],
  ['PUT /api/option/', scope('option:write')],
  ['PUT /api/option/passkey/domains', scope('option:write')],
  ['GET /api/option/model_pricing', scope('option:read')],
  ['GET /api/option/model_pricing/issues', scope('option:read')],
  ['PATCH /api/option/model_pricing', scope('option:write')],
  ['POST /api/option/model_pricing/convert', scope('option:read')],
  ['POST /api/option/model_pricing/preview', scope('option:read')],
  ['POST /api/option/payment_compliance', sessionRule],
  ['GET /api/option/channel_affinity_cache', scope('option:read')],
  ['DELETE /api/option/channel_affinity_cache', scope('option:write')],
  ['POST /api/option/rest_model_ratio', scope('option:write')],
  ['GET /api/option/waffo-pancake/catalog', scope('option:read')],
  ['POST /api/option/waffo-pancake/pair', scope('option:write')],
  ['POST /api/option/waffo-pancake/save', scope('option:write')],
  ['POST /api/option/waffo-pancake/subscription-product', scope('option:write')],
  ['GET /api/option/waffo-pancake/subscription-product-options', scope('option:read')],

  ['POST /api/custom-oauth-provider/discovery', scope('option:write')],
  ['GET /api/custom-oauth-provider/', scope('option:read')],
  ['GET /api/custom-oauth-provider/:id', scope('option:read')],
  ['POST /api/custom-oauth-provider/', scope('option:write')],
  ['PUT /api/custom-oauth-provider/:id', scope('option:write')],
  ['DELETE /api/custom-oauth-provider/:id', scope('option:write')],
  ['GET /api/ratio_sync/channels', scope('option:read')],
  ['POST /api/ratio_sync/fetch', scope('option:write')],

  ['GET /api/performance/stats', scope('ops:read')],
  ['DELETE /api/performance/disk_cache', scope('ops:write')],
  ['POST /api/performance/reset_stats', scope('ops:write')],
  ['POST /api/performance/gc', scope('ops:write')],
  ['GET /api/performance/logs', scope('ops:read')],
  ['DELETE /api/performance/logs', scope('ops:write')],
  ['POST /api/system-task/log-cleanup', scope('ops:write')],
  ['GET /api/system-task/list', scope('ops:read')],
  ['DELETE /api/system-task/history', scope('ops:write')],
  ['GET /api/system-task/current', scope('ops:read')],
  ['GET /api/system-task/:task_id', scope('ops:read')],
  ['GET /api/system-info/instances', scope('ops:read')],
  ['GET /api/system-info/sync', scope('ops:read')],
  ['DELETE /api/system-info/stale-instances', scope('ops:write')],
  ['DELETE /api/system-info/instances/:node_name', scope('ops:write')],

  ['GET /api/plugin/task', scope('plugin:read')],
  ['POST /api/plugin/task', scope('plugin:write')],
  ['PUT /api/plugin/task', scope('plugin:write')],
  ['GET /api/plugin/task/runtime/status', scope('plugin:read')],
  ['GET /api/plugin/task/marketplace/sources', scope('plugin:read')],
  ['PUT /api/plugin/task/marketplace/sources', scope('plugin:write')],
  ['GET /api/plugin/task/:key', scope('plugin:read')],
  ['GET /api/plugin/task/:key/icon', scope('plugin:read')],
  ['GET /api/plugin/task/:key/versions', scope('plugin:read')],
  ['POST /api/plugin/task/:key/activate', scope('plugin:write')],
  ['POST /api/plugin/task/:key/status', scope('plugin:write')],
  ['POST /api/plugin/task/:key/dryrun', scope('plugin:write')],
  ['DELETE /api/plugin/task/:key/versions/:version', scope('plugin:write')],
  ['PUT /api/request_plugin/instances', scope('plugin:write')],
  ['POST /api/request_plugin/dry_run', scope('plugin:write')],
  ['GET /api/request_plugin/instances', scope('task_plugin:bind')],
  ['GET /api/task_plugin_options', scope('task_plugin:bind')],

  ['POST /api/channel/:id/key', scope('channel:secret_view')],
  ['GET /api/channel/priority/order', scope('channel:read')],
  ['POST /api/channel/priority/reorder', scope('channel:write')],
  ['GET /api/channel/', scope('channel:read')],
  ['GET /api/channel/search', scope('channel:read')],
  ['GET /api/channel/models', scope('channel:read')],
  ['GET /api/channel/default_base_urls', scope('channel:read')],
  ['GET /api/channel/models_enabled', scope('channel:read')],
  ['GET /api/channel/ops', scope('channel:read')],
  ['GET /api/channel/:id', scope('channel:read')],
  ['GET /api/channel/test', scope('channel:operate')],
  ['GET /api/channel/test/:id', scope('channel:operate')],
  ['GET /api/channel/update_balance', scope('channel:operate')],
  ['GET /api/channel/update_balance/:id', scope('channel:operate')],
  ['GET /api/channel/update_balance/task/:task_id', scope('channel:operate')],
  ['POST /api/channel/', scope('channel:sensitive_write')],
  ['PUT /api/channel/', scope('channel:write')],
  ['POST /api/channel/status/batch', scope('channel:operate')],
  ['POST /api/channel/:id/status', scope('channel:operate')],
  ['DELETE /api/channel/disabled', scope('channel:sensitive_write')],
  ['POST /api/channel/tag/disabled', scope('channel:operate')],
  ['POST /api/channel/tag/enabled', scope('channel:operate')],
  ['PUT /api/channel/tag', scope('channel:write')],
  ['DELETE /api/channel/:id', scope('channel:sensitive_write')],
  ['POST /api/channel/batch', scope('channel:sensitive_write')],
  ['POST /api/channel/fix', scope('channel:operate')],
  ['GET /api/channel/fetch_models/:id', scope('channel:operate')],
  ['GET /api/channel/:id/vllm/status', scope('channel:read')],
  ['GET /api/channel/:id/sglang/status', scope('channel:read')],
  ['POST /api/channel/fetch_models', scope('channel:sensitive_write')],
  ['POST /api/channel/:id/codex/refresh', scope('channel:sensitive_write')],
  ['POST /api/channel/:id/plugin_login', scope('channel:sensitive_write')],
  ['POST /api/channel/:id/plugin_login/continue', scope('channel:sensitive_write')],
  ['POST /api/channel/plugin_login/callback', scope('channel:sensitive_write')],
  ['GET /api/channel/:id/plugin_credentials', scope('channel:read')],
  ['GET /api/channel/:id/codex/usage', scope('channel:read')],
  ['GET /api/channel/:id/codex/usage/reset-credits', scope('channel:read')],
  ['POST /api/channel/:id/codex/usage/reset', scope('channel:operate')],
  ['POST /api/channel/ollama/pull', scope('channel:sensitive_write')],
  ['POST /api/channel/ollama/pull/stream', scope('channel:sensitive_write')],
  ['DELETE /api/channel/ollama/delete', scope('channel:sensitive_write')],
  ['GET /api/channel/ollama/version/:id', scope('channel:sensitive_write')],
  ['POST /api/channel/batch/tag', scope('channel:write')],
  ['GET /api/channel/tag/models', scope('channel:read')],
  ['POST /api/channel/copy/:id', scope('channel:sensitive_write')],
  ['POST /api/channel/multi_key/manage', scope('channel:operate')],
  ['POST /api/channel/upstream_updates/apply', scope('channel:write')],
  ['POST /api/channel/upstream_updates/apply_all', scope('channel:write')],
  ['POST /api/channel/upstream_updates/detect', scope('channel:operate')],
  ['POST /api/channel/upstream_updates/detect_all', scope('channel:operate')],

  ['GET /api/authz/catalog', scope('user:read')],

  ['GET /api/token/', scope('api_key:read')],
  ['GET /api/token/search', scope('api_key:read')],
  ['GET /api/token/auto-groups', scope('api_key:read')],
  ['GET /api/token/:id', scope('api_key:read')],
  ['POST /api/token/:id/key', scope('api_key:reveal')],
  ['POST /api/token/', scope('api_key:write')],
  ['PUT /api/token/', scope('api_key:write')],
  ['DELETE /api/token/:id', scope('api_key:write')],
  ['POST /api/token/batch', scope('api_key:write')],
  ['POST /api/token/batch/keys', scope('api_key:reveal')],

  ['GET /api/redemption/', scope('redemption:read')],
  ['GET /api/redemption/search', scope('redemption:read')],
  ['GET /api/redemption/:id', scope('redemption:read')],
  ['POST /api/redemption/', scope('redemption:write')],
  ['POST /api/redemption/batch', scope('redemption:write')],
  ['PUT /api/redemption/', scope('redemption:write')],
  ['DELETE /api/redemption/invalid', scope('redemption:write')],
  ['DELETE /api/redemption/:id', scope('redemption:write')],

  ['GET /api/audit/self', scope('usage:read')],
  ['GET /api/log/', scope('log:read')],
  ['GET /api/log/stat', scope('log:read')],
  ['GET /api/log/self/stat', scope('usage:read')],
  ['GET /api/log/channel_affinity_usage_cache', scope('log:read')],
  ['GET /api/log/search', scope('log:read')],
  ['GET /api/log/self', scope('usage:read')],
  ['GET /api/log/self/search', scope('usage:read')],
  ['GET /api/log/export', scope('log:read')],
  ['GET /api/log/self/export', scope('usage:read')],
  ['GET /api/data/', scope('log:read')],
  ['GET /api/data/perf-metrics/summary', scope('log:read')],
  ['GET /api/data/users', scope('log:read')],
  ['GET /api/data/self', scope('usage:read')],
  ['GET /api/data/flow', scope('log:read')],
  ['GET /api/data/flow/self', scope('usage:read')],

  ['GET /api/group/', scope('group:read')],
  ['GET /api/prefill_group/', scope('group:read')],
  ['POST /api/prefill_group/', scope('group:write')],
  ['PUT /api/prefill_group/', scope('group:write')],
  ['DELETE /api/prefill_group/:id', scope('group:write')],

  ['GET /api/mj/self', scope('usage:read')],
  ['GET /api/mj/', scope('log:read')],
  ['GET /api/task/self', scope('usage:read')],
  ['GET /api/task', scope('log:read')],
  ['GET /api/task/:task_id/artifacts', scope('usage:read')],

  ['POST /api/vendors/operations/preview', scope('model:read')],
  ['POST /api/vendors/operations', scope('model:write')],
  ['GET /api/vendors/', scope('model:read')],
  ['GET /api/vendors/search', scope('model:read')],
  ['GET /api/vendors/:id', scope('model:read')],
  ['POST /api/vendors/', scope('model:write')],
  ['PUT /api/vendors/', scope('model:write')],
  ['DELETE /api/vendors/:id', scope('model:write')],
  ['GET /api/models/sync_upstream/preview', scope('model:read')],
  ['POST /api/models/sync_upstream', scope('model:write')],
  ['POST /api/models/delete', scope('model:write')],
  ['GET /api/models/missing', scope('model:read')],
  ['GET /api/models/', scope('model:read')],
  ['GET /api/models/search', scope('model:read')],
  ['GET /api/models/:id', scope('model:read')],
  ['POST /api/models/', scope('model:write')],
  ['PUT /api/models/', scope('model:write')],
  ['DELETE /api/models/:id', scope('model:write')],

  ['GET /api/deployments/settings', scope('deployment:read')],
  ['POST /api/deployments/settings/test-connection', scope('deployment:write')],
  ['GET /api/deployments/', scope('deployment:read')],
  ['GET /api/deployments/search', scope('deployment:read')],
  ['POST /api/deployments/test-connection', scope('deployment:write')],
  ['GET /api/deployments/hardware-types', scope('deployment:read')],
  ['GET /api/deployments/locations', scope('deployment:read')],
  ['GET /api/deployments/available-replicas', scope('deployment:read')],
  ['POST /api/deployments/price-estimation', scope('deployment:read')],
  ['GET /api/deployments/check-name', scope('deployment:read')],
  ['POST /api/deployments/', scope('deployment:write')],
  ['GET /api/deployments/:id', scope('deployment:read')],
  ['GET /api/deployments/:id/logs', scope('deployment:read')],
  ['GET /api/deployments/:id/containers', scope('deployment:read')],
  ['GET /api/deployments/:id/containers/:container_id', scope('deployment:read')],
  ['PUT /api/deployments/:id', scope('deployment:write')],
  ['PUT /api/deployments/:id/name', scope('deployment:write')],
  ['POST /api/deployments/:id/extend', scope('deployment:write')],
  ['DELETE /api/deployments/:id', scope('deployment:write')],

  ['POST /pg/chat/completions', sessionRule],
];

const staticRules = new Map<string, AccessTokenRouteRule>(entries);
const permissionRules = new Map<string, AccessTokenRouteRule>();

export function accessTokenScope(permission: Permission): string {
  return `${permission.resource}:${permission.action}`;
}

export function registerAccessTokenPermissionRoute(method: string, path: string, permission: Permission): void {
  const key = `${method.toUpperCase()} ${normalizeRoutePath(path)}`;
  if (staticRules.has(key)) throw new Error(`access token route ${key} is declared twice`);
  const rule = scope(accessTokenScope(permission));
  const existing = permissionRules.get(key);
  if (existing !== undefined && existing.scope !== rule.scope) {
    throw new Error(`access token route ${key} has conflicting permissions`);
  }
  permissionRules.set(key, rule);
}

export function accessTokenRouteRule(method: string, path: string): AccessTokenRouteRule | undefined {
  const key = `${method.toUpperCase()} ${normalizeRoutePath(path)}`;
  const exact = staticRules.get(key);
  if (exact !== undefined) return exact;
  for (const [routeKey, rule] of permissionRules) {
    if (matchesRouteKey(routeKey, key)) return rule;
  }
  for (const [routeKey, rule] of entries) {
    if (routeKey !== key && matchesRouteKey(routeKey, key)) return rule;
  }
  return undefined;
}

function matchesRouteKey(routeKey: string, requestKey: string): boolean {
  const routeMethod = routeKey.slice(0, routeKey.indexOf(' '));
  const requestMethod = requestKey.slice(0, requestKey.indexOf(' '));
  if (routeMethod !== requestMethod) return false;
  const pattern = routeKey.slice(routeKey.indexOf(' ') + 1).split('/');
  const request = requestKey.slice(requestKey.indexOf(' ') + 1).split('/');
  if (pattern.length !== request.length) return false;
  return pattern.every((segment, index) => segment === request[index] || /^:[^/]+$/.test(segment));
}

export function normalizeRoutePath(path: string): string {
  return path.replace(/\(\\d\+\)/g, '').replace(/\/+$/, '') || '/';
}
