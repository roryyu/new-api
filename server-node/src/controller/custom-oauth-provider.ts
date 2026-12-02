/**
 * Port of the admin catalog part of `controller/custom_oauth.go` and
 * `model/custom_oauth_provider.go` (provider CRUD and discovery preview under
 * RootAuth). The user-facing OAuth binding endpoints are out of scope here.
 */

import { Body, Controller, Delete, Get, Param, Post, Put, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiError, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { setAuthNoStore } from '../middleware/disable-cache';
import { RootAuthGuard } from '../middleware/dashboard-auth.guard';
import { NodeSyncService, SYNC_TOPIC_OAUTH_PROVIDERS } from '../service/node-sync';
import type { Db } from './model-meta';

/** Slugs of the built-in OAuth providers (`oauth/registry.go` registrations). */
const BUILTIN_OAUTH_SLUGS = new Set(['github', 'oidc', 'discord', 'telegram', 'linuxdo']);

const ACCESS_POLICY_OPERATIONS = new Set([
  'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in',
  'contains', 'not_contains', 'exists', 'not_exists',
]);

interface CustomOAuthProviderRecord {
  id: number;
  name: string;
  slug: string;
  icon: string;
  enabled: boolean;
  client_id: string;
  client_secret: string;
  authorization_endpoint: string;
  token_endpoint: string;
  user_info_endpoint: string;
  scopes: string;
  user_id_field: string;
  username_field: string;
  display_name_field: string;
  email_field: string;
  well_known: string;
  auth_style: number;
  access_policy: string;
  access_denied_message: string;
}

/**
 * `toCustomOAuthProviderResponse` — the client never receives
 * `client_secret` or the timestamps.
 */
function toCustomOAuthProviderResponse(row: CustomOAuthProviderRecord): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    icon: row.icon,
    enabled: row.enabled,
    client_id: row.client_id,
    authorization_endpoint: row.authorization_endpoint,
    token_endpoint: row.token_endpoint,
    user_info_endpoint: row.user_info_endpoint,
    scopes: row.scopes,
    user_id_field: row.user_id_field,
    username_field: row.username_field,
    display_name_field: row.display_name_field,
    email_field: row.email_field,
    well_known: row.well_known,
    auth_style: row.auth_style,
    access_policy: row.access_policy,
    access_denied_message: row.access_denied_message,
  };
}

interface ProviderPayload {
  name?: unknown;
  slug?: unknown;
  icon?: unknown;
  enabled?: unknown;
  client_id?: unknown;
  client_secret?: unknown;
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
  user_info_endpoint?: unknown;
  scopes?: unknown;
  user_id_field?: unknown;
  username_field?: unknown;
  display_name_field?: unknown;
  email_field?: unknown;
  well_known?: unknown;
  auth_style?: unknown;
  access_policy?: unknown;
  access_denied_message?: unknown;
}

function strings(payload: ProviderPayload, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = payload[key as keyof ProviderPayload];
    out[key] = typeof value === 'string' ? value : '';
  }
  return out;
}

/**
 * Emulate the gin `binding:"required"` failure text for the fields Go marks
 * required on `CustomOAuthProvider`.
 */
function checkGinRequired(object: Record<string, unknown>): string | null {
  const required: [string, string][] = [
    ['Name', 'name'],
    ['Slug', 'slug'],
    ['ClientID', 'client_id'],
    ['AuthorizationEndpoint', 'authorization_endpoint'],
    ['TokenEndpoint', 'token_endpoint'],
    ['UserInfoEndpoint', 'user_info_endpoint'],
  ];
  const failures: string[] = [];
  for (const [field, key] of required) {
    if (typeof object[key] !== 'string' || object[key] === '') {
      failures.push(`Key: 'CustomOAuthProvider.${field}' Error:Field validation for '${field}' failed on the 'required' tag`);
    }
  }
  return failures.length > 0 ? failures.join('\n') : null;
}

/** `model.validateCustomOAuthProvider` — trim, slug rules, defaults, policy. */
function validateCustomOAuthProvider(provider: CustomOAuthProviderRecord): void {
  provider.name = provider.name.trim();
  provider.slug = provider.slug.trim().toLowerCase();
  if (provider.name === '') throw new Error('provider name is required');
  if (provider.slug === '') throw new Error('provider slug is required');
  if (!/^[a-z0-9-]+$/.test(provider.slug)) {
    throw new Error('provider slug must contain only lowercase letters, numbers, and hyphens');
  }
  if (provider.slug === 'telegram') {
    throw new Error('the telegram slug is reserved for built-in Telegram OAuth; rename this custom provider');
  }
  if (provider.client_id === '') throw new Error('client ID is required');
  if (provider.authorization_endpoint === '') throw new Error('authorization endpoint is required');
  if (provider.token_endpoint === '') throw new Error('token endpoint is required');
  if (provider.user_info_endpoint === '') throw new Error('user info endpoint is required');
  if (provider.user_id_field === '') provider.user_id_field = 'sub';
  if (provider.username_field === '') provider.username_field = 'preferred_username';
  if (provider.display_name_field === '') provider.display_name_field = 'name';
  if (provider.email_field === '') provider.email_field = 'email';
  if (provider.scopes === '') provider.scopes = 'openid profile email';
  if (provider.access_policy.trim() !== '') {
    let policy: unknown;
    try {
      policy = unmarshal(provider.access_policy);
    } catch (error) {
      throw new Error('access_policy must be valid JSON');
    }
    // Walk the policy and verify every operation selector is known.
    const visit = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'op' && typeof item === 'string' && !ACCESS_POLICY_OPERATIONS.has(item)) {
          throw new Error(`invalid access policy operation: ${item}`);
        }
        visit(item);
      }
    };
    visit(policy);
  }
}

/** `model.IsSlugTaken` — fail closed on storage errors. */
async function isSlugTaken(db: Db, slug: string, excludeID: number): Promise<boolean> {
  try {
    const count = await db.customOAuthProvider.count({
      where: { slug, ...(excludeID > 0 ? { id: { not: excludeID } } : {}) },
    });
    return count > 0;
  } catch {
    return true;
  }
}

async function isCustomProvider(db: Db, slug: string): Promise<boolean> {
  const count = await db.customOAuthProvider.count({ where: { slug } });
  return count > 0;
}

function rowToProvider(row: {
  id: number; name: string; slug: string; icon: string; enabled: boolean; client_id: string;
  client_secret: string; authorization_endpoint: string; token_endpoint: string; user_info_endpoint: string;
  scopes: string; user_id_field: string; username_field: string; display_name_field: string; email_field: string;
  well_known: string; auth_style: number | null; access_policy: string; access_denied_message: string;
}): CustomOAuthProviderRecord {
  return { ...row, auth_style: row.auth_style ?? 0 };
}

@Controller('api/custom-oauth-provider')
@UseGuards(RootAuthGuard)
export class CustomOAuthProviderController {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
  ) {}

  /** `FetchCustomOAuthDiscovery` — `POST /api/custom-oauth-provider/discovery`. */
  @Post('discovery')
  async fetchDiscovery(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let payload: Record<string, unknown>;
    try {
      payload = (body ?? {}) as Record<string, unknown>;
    } catch (error) {
      apiErrorT(res, 'Invalid request parameters: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const wellKnownURL = typeof payload['well_known_url'] === 'string' ? payload['well_known_url'].trim() : '';
    const issuerURL = typeof payload['issuer_url'] === 'string' ? payload['issuer_url'].trim() : '';
    if (wellKnownURL === '' && issuerURL === '') {
      apiErrorT(res, 'Enter the Discovery URL or Issuer URL first');
      return;
    }
    const targetURL = wellKnownURL !== ''
      ? wellKnownURL
      : `${issuerURL.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    let parsedURL: URL;
    try {
      parsedURL = new URL(targetURL);
    } catch {
      parsedURL = null as unknown as URL;
    }
    if (parsedURL === null || parsedURL.hostname === '' || (parsedURL.protocol !== 'http:' && parsedURL.protocol !== 'https:')) {
      apiErrorT(res, 'Invalid Discovery URL. Only http and https are supported');
      return;
    }
    let request: Request;
    try {
      request = new Request(parsedURL, { headers: { Accept: 'application/json' } });
    } catch (error) {
      apiErrorT(res, 'Failed to create the Discovery request: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let response: globalThis.Response;
    try {
      response = await fetch(request, { signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      apiErrorT(res, 'Failed to fetch the Discovery configuration: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (!response.ok) {
      const raw = await response.arrayBuffer();
      const message = Buffer.from(raw.slice(0, 512)).toString('utf8').trim();
      apiErrorT(res, 'Failed to fetch the Discovery configuration: {{error}}', { error: message });
      return;
    }
    let discovery: Record<string, unknown>;
    try {
      discovery = unmarshal(await response.text()) as Record<string, unknown>;
    } catch (error) {
      apiErrorT(res, 'Failed to parse the Discovery configuration: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    apiSuccess(res, { well_known_url: targetURL, discovery });
  }

  /** `GetAllCustomOAuthProviders` — `GET /api/custom-oauth-provider/`. */
  @Get()
  async getAllProviders(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const rows = await (this.database.main as Db).customOAuthProvider.findMany({ orderBy: { id: 'asc' } });
      apiSuccess(res, rows.map((row) => toCustomOAuthProviderResponse(rowToProvider(row))));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `GetCustomOAuthProvider` — `GET /api/custom-oauth-provider/:id`. */
  @Get(':id')
  async getProvider(@Param('id') idStr: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = Number(idStr);
    if (!Number.isInteger(id) || idStr === '') {
      apiErrorT(res, 'Invalid ID');
      return;
    }
    try {
      const row = await (this.database.main as Db).customOAuthProvider.findFirst({ where: { id } });
      if (row === null) {
        apiErrorT(res, 'OAuth provider not found');
        return;
      }
      apiSuccess(res, toCustomOAuthProviderResponse(rowToProvider(row)));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `CreateCustomOAuthProvider` — `POST /api/custom-oauth-provider/`. */
  @Post()
  async createProvider(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const object = (body ?? {}) as Record<string, unknown>;
    const bindFailure = checkGinRequired(object);
    if (bindFailure !== null) {
      apiErrorT(res, 'Invalid request parameters: {{error}}', { error: bindFailure });
      return;
    }
    const stringsIn = strings(object as ProviderPayload, [
      'name', 'slug', 'icon', 'client_id', 'client_secret', 'authorization_endpoint', 'token_endpoint',
      'user_info_endpoint', 'scopes', 'user_id_field', 'username_field', 'display_name_field', 'email_field',
      'well_known', 'access_policy', 'access_denied_message',
    ]);
    const provider: CustomOAuthProviderRecord = {
      id: 0,
      name: stringsIn['name'],
      slug: stringsIn['slug'],
      icon: stringsIn['icon'],
      enabled: object['enabled'] === true,
      client_id: stringsIn['client_id'],
      client_secret: stringsIn['client_secret'],
      authorization_endpoint: stringsIn['authorization_endpoint'],
      token_endpoint: stringsIn['token_endpoint'],
      user_info_endpoint: stringsIn['user_info_endpoint'],
      scopes: stringsIn['scopes'],
      user_id_field: stringsIn['user_id_field'],
      username_field: stringsIn['username_field'],
      display_name_field: stringsIn['display_name_field'],
      email_field: stringsIn['email_field'],
      well_known: stringsIn['well_known'],
      auth_style: typeof object['auth_style'] === 'number' ? object['auth_style'] : 0,
      access_policy: stringsIn['access_policy'],
      access_denied_message: stringsIn['access_denied_message'],
    };
    try {
      const db = this.database.main as Db;
      if (await isSlugTaken(db, provider.slug, 0)) {
        apiErrorT(res, 'This slug is already in use');
        return;
      }
      if (BUILTIN_OAUTH_SLUGS.has(provider.slug)) {
        apiErrorT(res, 'This slug conflicts with a built-in OAuth provider');
        return;
      }
      validateCustomOAuthProvider(provider);
      const created = await db.customOAuthProvider.create({
        data: {
          name: provider.name,
          slug: provider.slug,
          icon: provider.icon,
          enabled: provider.enabled,
          client_id: provider.client_id,
          client_secret: provider.client_secret,
          authorization_endpoint: provider.authorization_endpoint,
          token_endpoint: provider.token_endpoint,
          user_info_endpoint: provider.user_info_endpoint,
          scopes: provider.scopes,
          user_id_field: provider.user_id_field,
          username_field: provider.username_field,
          display_name_field: provider.display_name_field,
          email_field: provider.email_field,
          well_known: provider.well_known,
          auth_style: provider.auth_style,
          access_policy: provider.access_policy,
          access_denied_message: provider.access_denied_message,
          created_at: new Date(),
          updated_at: new Date(),
        },
      });
      await this.nodeSync.bump(SYNC_TOPIC_OAUTH_PROVIDERS);
      provider.id = created.id;
      apiSuccessT(res, 'Provider created successfully', toCustomOAuthProviderResponse(provider));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `UpdateCustomOAuthProvider` — `PUT /api/custom-oauth-provider/:id`. */
  @Put(':id')
  async updateProvider(@Param('id') idStr: string, @Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = Number(idStr);
    if (!Number.isInteger(id) || idStr === '') {
      apiErrorT(res, 'Invalid ID');
      return;
    }
    const object = (body ?? {}) as Record<string, unknown>;
    const bindFailure = checkGinRequired(object);
    if (bindFailure !== null) {
      apiErrorT(res, 'Invalid request parameters: {{error}}', { error: bindFailure });
      return;
    }
    try {
      const db = this.database.main as Db;
      const savedRow = await db.customOAuthProvider.findFirst({ where: { id } });
      if (savedRow === null) {
        apiErrorT(res, 'OAuth provider not found');
        return;
      }
      const saved = rowToProvider(savedRow);
      const stringsIn = strings(object as ProviderPayload, [
        'name', 'slug', 'icon', 'client_id', 'client_secret', 'authorization_endpoint', 'token_endpoint',
        'user_info_endpoint', 'scopes', 'user_id_field', 'username_field', 'display_name_field', 'email_field',
        'well_known', 'access_policy', 'access_denied_message',
      ]);
      const provider: CustomOAuthProviderRecord = { ...saved };
      // Plain string fields only change when the client sent a non-empty
      // value; pointer fields follow their presence.
      for (const key of ['name', 'slug', 'client_id', 'authorization_endpoint', 'token_endpoint', 'user_info_endpoint', 'scopes', 'user_id_field', 'username_field', 'display_name_field', 'email_field'] as const) {
        if (stringsIn[key] !== '') provider[key] = stringsIn[key];
      }
      for (const key of ['icon', 'well_known', 'access_policy', 'access_denied_message'] as const) {
        if (object[key] !== undefined && object[key] !== null) provider[key] = stringsIn[key];
      }
      if (object['enabled'] !== undefined && object['enabled'] !== null) provider.enabled = object['enabled'] === true;
      if (object['auth_style'] !== undefined && object['auth_style'] !== null) {
        provider.auth_style = typeof object['auth_style'] === 'number' ? object['auth_style'] : 0;
      }
      // The client secret is rewritten only when a non-empty value arrives.
      if (stringsIn['client_secret'] !== '') provider.client_secret = stringsIn['client_secret'];
      if (await isSlugTaken(db, provider.slug, id)) {
        apiErrorT(res, 'This slug is already in use');
        return;
      }
      if (BUILTIN_OAUTH_SLUGS.has(provider.slug)) {
        apiErrorT(res, 'This slug conflicts with a built-in OAuth provider');
        return;
      }
      validateCustomOAuthProvider(provider);
      await db.customOAuthProvider.update({
        where: { id },
        data: {
          name: provider.name,
          slug: provider.slug,
          icon: provider.icon,
          enabled: provider.enabled,
          client_id: provider.client_id,
          client_secret: provider.client_secret,
          authorization_endpoint: provider.authorization_endpoint,
          token_endpoint: provider.token_endpoint,
          user_info_endpoint: provider.user_info_endpoint,
          scopes: provider.scopes,
          user_id_field: provider.user_id_field,
          username_field: provider.username_field,
          display_name_field: provider.display_name_field,
          email_field: provider.email_field,
          well_known: provider.well_known,
          auth_style: provider.auth_style,
          access_policy: provider.access_policy,
          access_denied_message: provider.access_denied_message,
        },
      });
      await this.nodeSync.bump(SYNC_TOPIC_OAUTH_PROVIDERS);
      apiSuccessT(res, 'Provider updated successfully', toCustomOAuthProviderResponse(provider));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `DeleteCustomOAuthProvider` — `DELETE /api/custom-oauth-provider/:id`. */
  @Delete(':id')
  async deleteProvider(@Param('id') idStr: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = Number(idStr);
    if (!Number.isInteger(id) || idStr === '') {
      apiErrorT(res, 'Invalid ID');
      return;
    }
    try {
      const db = this.database.main as Db;
      const saved = await db.customOAuthProvider.findFirst({ where: { id } });
      if (saved === null) {
        apiErrorT(res, 'OAuth provider not found');
        return;
      }
      let bindingCount: number;
      try {
        bindingCount = await db.userOAuthBinding.count({ where: { provider_id: id } });
      } catch {
        apiErrorT(res, 'Failed to check user bindings, please try again later');
        return;
      }
      if (bindingCount > 0) {
        apiErrorT(res, 'This OAuth provider still has linked users and cannot be deleted. Unbind all users first.');
        return;
      }
      await db.$transaction(async (tx) => {
        await tx.customOAuthProvider.delete({ where: { id } });
        await tx.userOAuthBinding.deleteMany({ where: { provider_id: id } });
      });
      await this.nodeSync.bump(SYNC_TOPIC_OAUTH_PROVIDERS);
      apiSuccessT(res, 'Provider deleted successfully', null);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }
}
