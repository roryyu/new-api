import { Controller, Delete, Get, Param, Patch, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorStatus, apiSuccess } from '../common/api-response';
import { newMessage } from '../common/message';
import { getSessionAuthIdentity } from '../middleware/dashboard-auth';
import { consumeSecurityProof } from '../middleware/secure-verification';
import {
  ACCESS_TOKEN_DEFAULT_EXPIRY_DAYS,
  ACCESS_TOKEN_MAX_PER_USER,
  AccessTokenLimitError,
  AccessTokenNotFoundError,
  legacyAccessTokensRetired,
  type LegacyAccessTokenStatus,
  type UserAccessTokenRecord,
} from '../model/user-access-token';
import {
  AccessTokenScopeForbiddenError,
  AccessTokenScopeInvalidError,
  AccessTokenService,
  type UserAccessTokenView,
} from '../service/access-token';
import { AuditLogService } from '../service/audit-log';
import {
  SecurityVerificationService,
  VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE,
  VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE,
  VERIFICATION_SCOPE_ACCESS_TOKEN_UPDATE,
} from '../service/security-verification';
import { writeSecurityOperationError } from './auth-response';

const ACCESS_TOKEN_MIN_LIFETIME_SECONDS = 3600;

interface AccessTokenCreateBody {
  name?: unknown;
  scopes?: unknown;
  expires_at?: unknown;
}

interface AccessTokenUpdateBody {
  name?: unknown;
  scopes?: unknown;
}

@Controller('api/user/access_tokens')
export class AccessTokenController {
  constructor(
    private readonly accessTokens: AccessTokenService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get()
  async list(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = browserIdentity(res);
    if (identity === null) return;
    try {
      const result = await this.accessTokens.list(identity.userId);
      apiSuccess(res, {
        items: result.items.map(accessTokenItem),
        legacy: result.legacy === null ? null : legacyTokenItem(result.legacy),
      });
    } catch (error) {
      writeSecurityOperationError(req, res, error);
    }
  }

  @Get('catalog')
  async catalog(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = browserIdentity(res);
    if (identity === null) return;
    apiSuccess(res, {
      groups: this.accessTokens.catalog(identity.userId, res.locals['role'] as number),
      max_tokens: ACCESS_TOKEN_MAX_PER_USER,
      default_expiry_days: ACCESS_TOKEN_DEFAULT_EXPIRY_DAYS,
    });
  }

  @Get('scopes')
  async scopes(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (browserIdentity(res) === null) return;
    apiSuccess(res, { resources: this.accessTokens.dictionary() });
  }

  @Post()
  async create(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = browserIdentity(res);
    if (identity === null) return;
    let body: AccessTokenCreateBody;
    let name: string;
    let expiresAt: number;
    try {
      body = decodeBody(req) as AccessTokenCreateBody;
      name = normalizeName(body.name);
      expiresAt = expiryField(body.expires_at);
    } catch (error) {
      if (error instanceof AccessTokenNameInvalidError) {
        accessTokenError(res, 400, 'ACCESS_TOKEN_NAME_INVALID', 'Access token name must be 1 to 64 characters.');
        return;
      }
      if (error instanceof AccessTokenExpiryInvalidError) {
        accessTokenError(res, 400, 'ACCESS_TOKEN_EXPIRY_INVALID', 'Access token expiry must be at least one hour from now.');
        return;
      }
      accessTokenError(res, 400, 'INVALID_REQUEST', 'Invalid request body.');
      return;
    }
    if (expiresAt !== 0 && expiresAt < Math.floor(Date.now() / 1000) + ACCESS_TOKEN_MIN_LIFETIME_SECONDS) {
      accessTokenError(res, 400, 'ACCESS_TOKEN_EXPIRY_INVALID', 'Access token expiry must be at least one hour from now.');
      return;
    }
    let scopes: string[];
    try {
      scopes = this.accessTokens.normalizeScopes(identity.userId, res.locals['role'] as number, body.scopes);
    } catch (error) {
      writeScopeError(res, error);
      return;
    }
    if (!await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE,
      context: { scopes, expires_at: expiresAt },
    })) return;
    try {
      const created = await this.accessTokens.create(identity.userId, name, scopes, expiresAt);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'access_token.generate', {
        token_id: created.item.id,
        name: created.item.name,
        scopes,
        expires_at: created.item.expiresAt,
        token_ref: created.item.tokenHash,
      });
      apiSuccess(res, { token: created.token, item: accessTokenItem(created.item) });
    } catch (error) {
      writeAccessTokenOperationError(req, res, error);
    }
  }

  @Patch(':id')
  async update(@Param('id') rawId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = browserIdentity(res);
    if (identity === null) return;
    const id = positiveId(rawId);
    if (id === null) {
      accessTokenNotFound(res);
      return;
    }
    let body: AccessTokenUpdateBody;
    let name: string;
    try {
      body = decodeBody(req) as AccessTokenUpdateBody;
      name = normalizeName(body.name);
    } catch (error) {
      if (error instanceof AccessTokenNameInvalidError) {
        accessTokenError(res, 400, 'ACCESS_TOKEN_NAME_INVALID', 'Access token name must be 1 to 64 characters.');
      } else {
        accessTokenError(res, 400, 'INVALID_REQUEST', 'Invalid request body.');
      }
      return;
    }
    let scopes: string[] | null = null;
    let previousScopes: string[] = [];
    if (body.scopes !== undefined && body.scopes !== null) {
      let previous: UserAccessTokenView;
      try {
        previous = await this.accessTokens.get(identity.userId, id);
      } catch (error) {
        writeAccessTokenOperationError(req, res, error);
        return;
      }
      previousScopes = previous.scopes;
      try {
        scopes = this.accessTokens.normalizeScopes(identity.userId, res.locals['role'] as number, body.scopes);
      } catch (error) {
        writeScopeError(res, error);
        return;
      }
      if (!await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ACCESS_TOKEN_UPDATE,
        context: { token_id: id, scopes },
      })) return;
    }
    try {
      const token = await this.accessTokens.update(identity.userId, id, name, scopes);
      if (scopes === null) {
        await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'access_token.rename', {
          token_id: token.id,
          name: token.name,
        });
      } else {
        await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'access_token.update', {
          token_id: token.id,
          name: token.name,
          scopes,
          previous_scopes: previousScopes,
          token_ref: token.tokenHash,
        });
      }
      apiSuccess(res, accessTokenItem(token));
    } catch (error) {
      writeAccessTokenOperationError(req, res, error);
    }
  }

  @Delete('legacy')
  async revokeLegacy(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = browserIdentity(res);
    if (identity === null) return;
    if (legacyAccessTokensRetired(Math.floor(Date.now() / 1000))) {
      accessTokenNotFound(res);
      return;
    }
    let status: LegacyAccessTokenStatus | null;
    try {
      status = await this.accessTokens.legacyStatus(identity.userId);
    } catch (error) {
      writeAccessTokenOperationError(req, res, error);
      return;
    }
    if (status === null) {
      accessTokenNotFound(res);
      return;
    }
    if (!await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE,
      context: { legacy: true },
    })) return;
    try {
      const tokenRef = await this.accessTokens.revokeLegacy(identity.userId);
      if (tokenRef !== '') {
        await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'access_token.revoke', {
          legacy: true,
          token_ref: tokenRef,
        });
      }
      apiSuccess(res, null);
    } catch (error) {
      writeAccessTokenOperationError(req, res, error);
    }
  }

  @Delete(':id')
  async remove(@Param('id') rawId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = browserIdentity(res);
    if (identity === null) return;
    const id = positiveId(rawId);
    if (id === null) {
      accessTokenNotFound(res);
      return;
    }
    try {
      await this.accessTokens.get(identity.userId, id);
    } catch (error) {
      writeAccessTokenOperationError(req, res, error);
      return;
    }
    if (!await consumeSecurityProof(req, res, this.securityVerification, {
      scope: VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE,
      context: { token_id: id },
    })) return;
    try {
      const token = await this.accessTokens.remove(identity.userId, id);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'access_token.revoke', {
        token_id: token.id,
        name: token.name,
        token_ref: token.tokenHash,
      });
      apiSuccess(res, null);
    } catch (error) {
      writeAccessTokenOperationError(req, res, error);
    }
  }
}

class AccessTokenNameInvalidError extends Error {}
class AccessTokenExpiryInvalidError extends Error {}

function browserIdentity(res: Response): { userId: number } | null {
  const identity = getSessionAuthIdentity(res);
  if (identity !== null) return identity;
  apiErrorStatus(res, 403, newMessage('a dashboard login session is required'), { code: 'AUTH_SESSION_REQUIRED' });
  return null;
}

function decodeBody(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('invalid request body');
  return body as Record<string, unknown>;
}

function normalizeName(value: unknown): string {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new TypeError('invalid name');
  const name = typeof value === 'string' ? value.trim() : '';
  if ([...name].length === 0 || [...name].length > 64) throw new AccessTokenNameInvalidError();
  return name;
}

function expiryField(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new AccessTokenExpiryInvalidError();
  return value;
}

function positiveId(value: string): number | null {
  if (!/^[+-]?\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function accessTokenItem(token: UserAccessTokenView): Record<string, unknown> {
  return {
    id: token.id,
    name: token.name,
    token_ref: token.tokenHash,
    token_hint: token.tokenHint,
    scopes: token.scopes,
    expires_at: token.expiresAt,
    last_used_at: token.lastUsedAt,
    last_used_ip: token.lastUsedIp,
    created_at: token.createdAt,
  };
}

function legacyTokenItem(status: LegacyAccessTokenStatus & { retireAt: number }): Record<string, unknown> {
  return {
    token_hint: status.tokenHint,
    token_ref: status.tokenRef,
    created_at: status.createdAt > 0 ? status.createdAt : null,
    last_used_at: status.lastUsedAt > 0 ? status.lastUsedAt : null,
    last_used_ip: status.lastUsedIp,
    retire_at: status.retireAt,
  };
}

function accessTokenError(res: Response, status: number, code: string, message: string, params?: Record<string, unknown>): void {
  apiErrorStatus(res, status, newMessage(message, params), { code });
}

function accessTokenNotFound(res: Response): void {
  accessTokenError(res, 404, 'ACCESS_TOKEN_NOT_FOUND', 'access token not found');
}

function writeScopeError(res: Response, error: unknown): void {
  if (error instanceof AccessTokenScopeForbiddenError) {
    accessTokenError(res, 400, 'ACCESS_TOKEN_SCOPE_FORBIDDEN', 'You cannot grant one or more of these permissions.');
    return;
  }
  if (error instanceof AccessTokenScopeInvalidError) {
    accessTokenError(res, 400, 'ACCESS_TOKEN_SCOPE_INVALID', 'Select at least one valid permission.');
    return;
  }
  throw error;
}

function writeAccessTokenOperationError(req: Request, res: Response, error: unknown): void {
  if (error instanceof AccessTokenNotFoundError) {
    accessTokenNotFound(res);
    return;
  }
  if (error instanceof AccessTokenLimitError) {
    accessTokenError(res, 400, 'ACCESS_TOKEN_LIMIT', 'You can create at most {{count}} access tokens', {
      count: ACCESS_TOKEN_MAX_PER_USER,
    });
    return;
  }
  writeSecurityOperationError(req, res, error);
}
