import { randomInt } from 'node:crypto';

import { Injectable, OnModuleInit } from '@nestjs/common';

import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER } from '../common/constants';
import { DatabaseService } from '../db/database';
import type { AuthSessionIdentity } from '../model/auth-flow';
import type { UserBase } from '../model/user';
import { getUserCache } from '../model/user';
import {
  ACCESS_TOKEN_PREFIX,
  AccessTokenExpiredError,
  AccessTokenNotFoundError,
  accessTokenExpired,
  accessTokenFingerprint,
  accessTokenHint,
  accessTokenScopes,
  createUserAccessToken,
  deleteUserAccessToken,
  encodeAccessTokenScopes,
  ensureLegacyAccessTokenRetireAt,
  findUserAccessTokenByHash,
  getLegacyAccessTokenStatus,
  getUserAccessToken,
  legacyAccessTokenRetireAt,
  legacyAccessTokensRetired,
  listUserAccessTokens,
  parseAccessTokenSessionId,
  revokeLegacyAccessToken,
  touchUserAccessToken,
  updateUserAccessToken,
  validateLegacyAccessToken,
  type LegacyAccessTokenStatus,
  type UserAccessTokenRecord,
} from '../model/user-access-token';
import { AuthTokenInvalidError } from './auth-token';
import { AUTHORIZATION_CATALOG, AuthorizationService } from './authorization';

export class AccessTokenScopeInvalidError extends Error {
  constructor() {
    super('access token scope is invalid');
    this.name = 'AccessTokenScopeInvalidError';
  }
}

export class AccessTokenScopeForbiddenError extends Error {
  constructor() {
    super('access token scope cannot be granted');
    this.name = 'AccessTokenScopeForbiddenError';
  }
}

export class AccessTokenVerificationForbiddenError extends Error {
  constructor() {
    super('You do not have permission to perform this action.');
    this.name = 'AccessTokenVerificationForbiddenError';
  }
}

export interface AccessTokenResource {
  resource: string;
  label_key: string;
  actions: Array<{
    action: string;
    label_key: string;
    description_key: string;
  }>;
}

interface CatalogAction {
  action: string;
  labelKey: string;
  descriptionKey: string;
}

interface CatalogResource {
  resource: string;
  label_key: string;
  actions: CatalogAction[];
  group: string;
  minRole: number;
}

export interface AccessTokenCatalogGroup {
  group: string;
  resources: AccessTokenResource[];
}

export type UserAccessTokenView = Omit<UserAccessTokenRecord, 'scopes'> & { scopes: string[] };

export interface AccessTokenLookup {
  ref: string;
  legacy: boolean;
  token: UserAccessTokenRecord | null;
  user: UserBase | null;
  error: unknown;
}

interface AccessTokenListLegacy extends LegacyAccessTokenStatus {
  retireAt: number;
}

const view = (descriptionKey: string): CatalogAction => ({
  action: 'read',
  labelKey: 'View',
  descriptionKey,
});

const edit = (descriptionKey: string): CatalogAction => ({
  action: 'write',
  labelKey: 'Edit',
  descriptionKey,
});

const staticResources: CatalogResource[] = [
  {
    resource: 'profile', label_key: 'Profile', group: 'personal', minRole: ROLE_COMMON_USER,
    actions: [
      view('View your profile, groups, and available models.'),
      edit('Change your display name and personal settings.'),
    ],
  },
  {
    resource: 'api_key', label_key: 'API keys', group: 'personal', minRole: ROLE_COMMON_USER,
    actions: [
      view('View API keys and their settings without the full key.'),
      edit('Create, edit, and delete API keys.'),
      { action: 'reveal', labelKey: 'Reveal full keys', descriptionKey: 'View complete API keys.' },
    ],
  },
  {
    resource: 'usage', label_key: 'Usage', group: 'personal', minRole: ROLE_COMMON_USER,
    actions: [view('View your usage logs, statistics, tasks, and audit logs.')],
  },
  {
    resource: 'wallet', label_key: 'Wallet', group: 'personal', minRole: ROLE_COMMON_USER,
    actions: [
      view('View balance, top-up records, subscriptions, and referral information.'),
      edit('Top up, pay for subscriptions, check in, and transfer referral rewards.'),
    ],
  },
  {
    resource: 'account_security', label_key: 'Account security', group: 'personal', minRole: ROLE_COMMON_USER,
    actions: [
      view('View Passkey, two-factor, and sign-in binding status.'),
      edit('Includes changes that require security verification, such as password, two-factor settings, and account deletion.'),
    ],
  },
  {
    resource: 'user', label_key: 'Users', group: 'admin', minRole: ROLE_ADMIN_USER,
    actions: [
      view('View users, their sign-in bindings, and permission settings.'),
      edit('Create, edit, disable, and delete users, and reset their security settings.'),
    ],
  },
  {
    resource: 'billing', label_key: 'Billing management', group: 'admin', minRole: ROLE_ADMIN_USER,
    actions: [
      view("View all top-up records, subscription plans, and user subscriptions."),
      edit('Complete top-up orders and manage subscription plans and user subscriptions.'),
    ],
  },
  {
    resource: 'model', label_key: 'Models', group: 'admin', minRole: ROLE_ADMIN_USER,
    actions: [
      view('View models and vendors, and preview upstream sync.'),
      edit('Edit models and vendors, and sync them from upstream.'),
    ],
  },
  {
    resource: 'deployment', label_key: 'Deployments', group: 'admin', minRole: ROLE_ADMIN_USER,
    actions: [
      view('View deployments and price estimates.'),
      edit('Create, edit, and delete deployments, and test connections.'),
    ],
  },
  {
    resource: 'log', label_key: 'Logs', group: 'admin', minRole: ROLE_ADMIN_USER,
    actions: [view("View all users' usage logs, statistics, and tasks.")],
  },
  {
    resource: 'redemption', label_key: 'Redemption codes', group: 'admin', minRole: ROLE_ADMIN_USER,
    actions: [view('View redemption codes.'), edit('Create, edit, and delete redemption codes.')],
  },
  {
    resource: 'group', label_key: 'Groups', group: 'admin', minRole: ROLE_ADMIN_USER,
    actions: [view('View groups and prefill groups.'), edit('Create, edit, and delete prefill groups.')],
  },
  {
    resource: 'option', label_key: 'System settings', group: 'system', minRole: ROLE_ROOT_USER,
    actions: [
      view('View system settings, custom OAuth providers, and price sync sources.'),
      edit('Change system settings and custom OAuth providers, and sync prices.'),
    ],
  },
  {
    resource: 'plugin', label_key: 'Task plugins', group: 'system', minRole: ROLE_ROOT_USER,
    actions: [
      view('View installed task plugins and their settings.'),
      edit('Install, configure, test, and remove task plugins.'),
    ],
  },
  {
    resource: 'ops', label_key: 'Operations', group: 'system', minRole: ROLE_ROOT_USER,
    actions: [
      view('View performance, system tasks, and system information.'),
      edit('Run and manage maintenance tasks and performance settings.'),
    ],
  },
];

const verificationScopes = new Map<string, string>([
  ['channel.key.read', 'channel:secret_view'],
  ['admin.user.create', 'user:write'],
  ['admin.user.update', 'user:write'],
  ['admin.user.delete', 'user:write'],
  ['admin.user.manage', 'user:write'],
  ['admin.user.passkey.reset', 'user:write'],
  ['admin.user.2fa.disable', 'user:write'],
  ['admin.user.binding.clear', 'user:write'],
  ['passkey.register', 'account_security:write'],
  ['passkey.delete', 'account_security:write'],
  ['2fa.setup', 'account_security:write'],
  ['2fa.disable', 'account_security:write'],
  ['2fa.backup_codes.regenerate', 'account_security:write'],
  ['account.password.set', 'account_security:write'],
  ['account.password.change', 'account_security:write'],
  ['account.binding.bind', 'account_security:write'],
  ['account.binding.unbind', 'account_security:write'],
  ['account.delete', 'account_security:write'],
  ['access_token.generate', ''],
  ['access_token.update', ''],
  ['access_token.revoke', ''],
  ['auth.login', ''],
]);

@Injectable()
export class AccessTokenService implements OnModuleInit {
  constructor(
    private readonly database: DatabaseService,
    private readonly authorization: AuthorizationService,
  ) {}

  async onModuleInit(): Promise<void> {
    await ensureLegacyAccessTokenRetireAt(this.database.main, Math.floor(Date.now() / 1000));
  }

  async lookup(raw: string, now = Math.floor(Date.now() / 1000)): Promise<AccessTokenLookup> {
    const ref = accessTokenFingerprint(raw);
    const lookup: AccessTokenLookup = { ref, legacy: !raw.startsWith(ACCESS_TOKEN_PREFIX), token: null, user: null, error: null };
    if (lookup.legacy) {
      const userId = await validateLegacyAccessToken(this.database.main, raw, now);
      if (userId === null) return lookup;
      lookup.user = await getUserCache(this.database.main, userId);
      return lookup;
    }
    lookup.token = await findUserAccessTokenByHash(this.database.main, ref);
    if (lookup.token === null) return lookup;
    lookup.user = await getUserCache(this.database.main, lookup.token.userId);
    if (accessTokenExpired(lookup.token, now)) lookup.error = new AccessTokenExpiredError();
    return lookup;
  }

  catalog(userId: number, role: number): AccessTokenCatalogGroup[] {
    const resources = new Map<string, AccessTokenResource[]>();
    for (const resource of staticResources) {
      if (role < resource.minRole) continue;
      const group = resources.get(resource.group) ?? [];
      group.push(publicResource(resource));
      resources.set(resource.group, group);
    }
    if (role >= ROLE_ADMIN_USER) {
      for (const definition of AUTHORIZATION_CATALOG) {
        const actions = definition.actions
          .filter((action) => this.authorization.can(userId, role, { resource: definition.resource, action: action.action }))
          .map(publicAction);
        if (actions.length === 0) continue;
        const group = resources.get('admin') ?? [];
        group.push({ resource: definition.resource, label_key: definition.labelKey, actions });
        resources.set('admin', group);
      }
    }
    return ['personal', 'admin', 'system']
      .filter((group) => (resources.get(group)?.length ?? 0) > 0)
      .map((group) => ({ group, resources: resources.get(group)! }));
  }

  dictionary(): AccessTokenResource[] {
    return [
      ...staticResources.map(publicResource),
      ...AUTHORIZATION_CATALOG.map((definition): AccessTokenResource => ({
        resource: definition.resource,
        label_key: definition.labelKey,
        actions: definition.actions.map(publicAction),
      })),
    ];
  }

  normalizeScopes(userId: number, role: number, values: unknown): string[] {
    if (!Array.isArray(values) || values.length === 0 || values.length > 128 || values.some((value) => typeof value !== 'string')) {
      throw new AccessTokenScopeInvalidError();
    }
    const normalized = [...new Set(values.map((value) => value.trim()))]
      .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    if (normalized.some((value) => value === '' || Buffer.byteLength(value) > 64 || !/^[^:\s]+:[^:\s]+$/.test(value))) {
      throw new AccessTokenScopeInvalidError();
    }
    const grantable = new Set<string>();
    for (const group of this.catalog(userId, role)) {
      for (const resource of group.resources) {
        for (const action of resource.actions) grantable.add(`${resource.resource}:${action.action}`);
      }
    }
    const known = new Set<string>();
    for (const resource of this.dictionary()) {
      for (const action of resource.actions) known.add(`${resource.resource}:${action.action}`);
    }
    for (const value of normalized) {
      if (grantable.has(value)) continue;
      if (!known.has(value)) throw new AccessTokenScopeInvalidError();
      throw new AccessTokenScopeForbiddenError();
    }
    return normalized;
  }

  async requireVerificationScope(identity: AuthSessionIdentity, verificationScope: string): Promise<void> {
    const tokenId = parseAccessTokenSessionId(identity.sessionId);
    if (tokenId === null) return;
    const required = verificationScopes.get(verificationScope) ?? '';
    if (required === '') throw new AccessTokenVerificationForbiddenError();
    let token: UserAccessTokenRecord;
    try {
      token = await getUserAccessToken(this.database.main, identity.userId, tokenId);
    } catch (error) {
      if (error instanceof AccessTokenNotFoundError) throw new AuthTokenInvalidError();
      throw error;
    }
    if (!accessTokenScopes(token).includes(required)) throw new AccessTokenVerificationForbiddenError();
  }

  async list(userId: number): Promise<{ items: Array<UserAccessTokenView>; legacy: AccessTokenListLegacy | null }> {
    const tokens = await listUserAccessTokens(this.database.main, userId);
    const legacy = await this.legacy(userId);
    return { items: tokens.map((token) => ({ ...token, scopes: accessTokenScopes(token) })), legacy };
  }

  async get(userId: number, id: number): Promise<UserAccessTokenView> {
    const token = await getUserAccessToken(this.database.main, userId, id);
    return { ...token, scopes: accessTokenScopes(token) };
  }

  async legacyStatus(userId: number): Promise<AccessTokenListLegacy | null> {
    if (legacyAccessTokensRetired(Math.floor(Date.now() / 1000))) return null;
    const status = await getLegacyAccessTokenStatus(this.database.main, userId);
    if (!status.exists) return null;
    return { ...status, retireAt: legacyAccessTokenRetireAt() };
  }

  async legacy(userId: number): Promise<AccessTokenListLegacy | null> {
    const legacy = await this.legacyStatus(userId);
    if (legacy === null) return null;
    const user = await getUserCache(this.database.main, userId);
    if (this.database.clickHouseLog !== null) {
      const actorFilter = user.role < ROLE_ROOT_USER
        ? ` AND actor_role IN (${ROLE_COMMON_USER},${ROLE_ADMIN_USER})`
        : '';
      const result = await this.database.clickHouseLog.query({
        query: `SELECT created_at, ip FROM audit_logs WHERE user_id = {userId:UInt64} AND token_ref = {tokenRef:String} AND category = 'access_token'${actorFilter} ORDER BY created_at DESC, event_id DESC LIMIT 1 FORMAT JSONEachRow`,
        query_params: { userId: String(userId), tokenRef: legacy.tokenRef },
        format: 'JSONEachRow',
      });
      const rows = await result.json<{ created_at: number | string; ip: string }>();
      const latest = rows[0];
      if (latest !== undefined) {
        legacy.lastUsedAt = Number(latest.created_at);
        legacy.lastUsedIp = latest.ip;
      }
    } else {
      // The ClickHouse branch above owns the `clickHouseLog` case, so a null log
      // client here means no log database was opened at all.
      const client = this.database.log;
      if (client === null) throw new Error('log database is unavailable');
      const latest = await client.auditLog.findFirst({
        where: {
          user_id: BigInt(userId),
          token_ref: legacy.tokenRef,
          category: 'access_token',
          ...(user.role < ROLE_ROOT_USER ? { actor_role: { in: [BigInt(ROLE_COMMON_USER), BigInt(ROLE_ADMIN_USER)] } } : {}),
        },
        orderBy: [{ created_at: 'desc' }, { event_id: 'desc' }],
        select: { created_at: true, ip: true },
      });
      if (latest !== null) {
        legacy.lastUsedAt = Number(latest.created_at);
        legacy.lastUsedIp = latest.ip;
      }
    }
    return legacy;
  }

  async create(userId: number, name: string, scopes: string[], expiresAt: number): Promise<{ token: string; item: UserAccessTokenView }> {
    const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let suffix = '';
    for (let i = 0; i < 43; i += 1) suffix += alphabet[randomInt(alphabet.length)];
    const raw = ACCESS_TOKEN_PREFIX + suffix;
    const now = Math.floor(Date.now() / 1000);
    const item = await this.database.main.$transaction(async (tx) => createUserAccessToken(
      tx,
      this.database.mainSource.engine,
      userId,
      {
        name,
        tokenHash: accessTokenFingerprint(raw),
        tokenHint: accessTokenHint(raw),
        scopes: encodeAccessTokenScopes(scopes),
        expiresAt,
        lastUsedAt: 0,
        lastUsedIp: '',
        createdAt: now,
      },
      now,
    ));
    return { token: raw, item: { ...item, scopes: accessTokenScopes(item) } };
  }

  async update(userId: number, id: number, name: string, scopes: string[] | null): Promise<UserAccessTokenView> {
    const item = await updateUserAccessToken(this.database.main, userId, id, name, scopes);
    return { ...item, scopes: accessTokenScopes(item) };
  }

  async remove(userId: number, id: number): Promise<UserAccessTokenRecord> {
    return this.database.main.$transaction((tx) =>
      deleteUserAccessToken(tx, this.database.mainSource.engine, userId, id));
  }

  async revokeLegacy(userId: number): Promise<string> {
    return this.database.main.$transaction((tx) =>
      revokeLegacyAccessToken(tx, this.database.mainSource.engine, userId));
  }

  async touch(token: UserAccessTokenRecord, ip: string): Promise<void> {
    await touchUserAccessToken(this.database.main, token.id, ip, Math.floor(Date.now() / 1000));
  }
}

function publicAction(action: CatalogAction): AccessTokenResource['actions'][number] {
  return { action: action.action, label_key: action.labelKey, description_key: action.descriptionKey };
}

function publicResource(resource: CatalogResource): AccessTokenResource {
  return { resource: resource.resource, label_key: resource.label_key, actions: resource.actions.map(publicAction) };
}

