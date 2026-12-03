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
 * Self-profile response builders: the object the
 * console stores after a login or a session refresh.
 *
 * The field names and the exact set of fields are the browser's contract — the
 * console reads `aff_history_quota`, `has_password` and `permissions` directly —
 * so they are reproduced as written. Nothing secret is in the list: `password`
 * and the legacy `access_token` column are excluded by the projection itself
 * (`model.GetSelfUserById`), and `has_password` is the only thing that survives
 * of the former.
 */

import { ROLE_ADMIN_USER, ROLE_ROOT_USER } from '../common/constants';
import type { SelfUser } from '../model/user';
import { unmarshal } from '../common/json';

/**
 * `controller.calculateUserPermissions`. A plain role lookup, not an
 * authorization decision: it says which sidebar regions the console draws, and
 * the server gate stays in `middleware/dashboard-auth.ts`.
 */
export function calculateUserPermissions(userRole: number): Record<string, unknown> {
  if (userRole === ROLE_ROOT_USER) {
    // The root user needs no sidebar configuration UI at all.
    return { sidebar_settings: false, sidebar_modules: {} };
  }
  if (userRole === ROLE_ADMIN_USER) {
    return {
      sidebar_settings: true,
      sidebar_modules: { admin: { setting: false } },
    };
  }
  return {
    sidebar_settings: true,
    sidebar_modules: { admin: false },
  };
}

/**
 * `controller.buildSelfUserData`.
 *
 * `role` is the role that authorized the request (`c.GetInt("role")` in GetSelf),
 * so the response matches the decision made for this request; login and refresh
 * pass nothing and keep the row role, as the original implementation does.
 * `adminPermissions` is the original implementation's `authz.Capabilities(userID, role)` — the Casbin matrix
 * the console reads to decide which administrator regions to draw.
 */
export function buildSelfUserData(
  user: SelfUser,
  role: number = user.role,
  adminPermissions?: Record<string, Record<string, boolean>>,
): Record<string, unknown> {
  const permissions = calculateUserPermissions(role);
  if (adminPermissions !== undefined) permissions['admin_permissions'] = adminPermissions;
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    has_password: user.has_password,
    role: user.role,
    status: user.status,
    email: user.email,
    github_id: user.github_id,
    discord_id: user.discord_id,
    oidc_id: user.oidc_id,
    wechat_id: user.wechat_id,
    telegram_id: user.telegram_id,
    group: user.group,
    quota: user.quota,
    used_quota: user.used_quota,
    request_count: user.request_count,
    aff_code: user.aff_code,
    aff_count: user.aff_count,
    aff_quota: user.aff_quota,
    aff_history_quota: user.aff_history_quota,
    inviter_id: user.inviter_id,
    linux_do_id: user.linux_do_id,
    setting: user.setting,
    stripe_customer: user.stripe_customer,
    sidebar_modules: sidebarModulesOf(user.setting),
    permissions,
  };
}

/**
 * `user.GetSetting.SidebarModules`: the setting column is
 * a JSON object and this reads one string out of it. A broken column logs and
 * yields the empty value, and does the same here — the console then draws
 * its default sidebar instead of failing the request.
 */
function sidebarModulesOf(setting: string): string {
  if (setting === '') return '';
  let parsed: unknown;
  try {
    parsed = unmarshal(setting);
  } catch {
    return '';
  }
  // The original implementation unmarshals into a zero-valued struct, so anything that is not an object
  // leaves the setting untouched rather than failing the response.
  if (parsed === null || typeof parsed !== 'object') return '';
  const value = (parsed as { sidebar_modules?: unknown }).sidebar_modules;
  return typeof value === 'string' ? value : '';
}
