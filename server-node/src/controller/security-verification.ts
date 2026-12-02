import { Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorT, apiSuccess } from '../common/api-response';
import { unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysLog } from '../common/sys-log';
import { getStepUpIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import { AuditLogService } from '../service/audit-log';
import { SecurityVerificationService, type VerificationInput } from '../service/security-verification';
import { writeSecurityOperationError } from './auth-response';

@Controller('api/verify')
export class SecurityVerificationController {
  constructor(
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get('methods')
  async methods(@Req() req: Request, @Res() res: Response, @Query('scope') scope: unknown): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (!identity) {
      res.status(401).json({
        success: false,
        message: 'The current sign-in method does not support security verification',
      });
      return;
    }
    try {
      const requirements = await this.securityVerification.getVerificationRequirements(
        identity,
        typeof scope === 'string' ? scope : '',
      );
      apiSuccess(res, requirements);
    } catch (error) {
      writeSecurityOperationError(req, res, error);
    }
  }

  @Post()
  async verify(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (!identity) {
      res.status(401).json({
        success: false,
        message: 'The current sign-in method does not support security verification',
      });
      return;
    }
    let input: VerificationInput;
    try {
      input = decodeVerificationInput(req);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const proof = await this.securityVerification.verifySecurityInput(identity, input);
      sysLog(logText(
        'security verification succeeded (user_id=%d method=%s scope=%s)',
        identity.userId,
        proof.method,
        proof.scope,
      ));
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.security_verify', {
        method: proof.method,
        scope: proof.scope,
      });
      apiSuccess(res, proof);
    } catch (error) {
      writeSecurityOperationError(req, res, error);
    }
  }
}

function decodeVerificationInput(req: Request): VerificationInput {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new TypeError('invalid verification input');
  const body: unknown = unmarshal(req.body.toString('utf8'));
  if (body === null) throw new TypeError('invalid verification input');
  if (typeof body !== 'object' || Array.isArray(body)) throw new TypeError('invalid verification input');
  const fields = body as Record<string, unknown>;
  return {
    method: bodyString(fields, 'method'),
    scope: bodyString(fields, 'scope'),
    context: fields['context'],
    code: bodyString(fields, 'code'),
    password: bodyString(fields, 'password'),
    password_encrypted: bodyString(fields, 'password_encrypted'),
    encryption_key_id: bodyString(fields, 'encryption_key_id'),
  };
}

function bodyString(fields: Record<string, unknown>, key: string): string {
  const value = fields[key];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError('invalid verification input');
  return value;
}
