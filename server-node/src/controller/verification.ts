/**
 * `controller/verification.ts` — the anonymous account-entry routes of
 * and `:79`:
 *
 * - `GET /api/verification` → `controller.SendEmailVerification`
 * - `GET /api/reset_password` → `controller.SendPasswordResetEmail`
 * - `POST /api/user/reset` → `controller.ResetPassword`
 * - `POST /api/user/register` → `controller.Register`
 *
 * The rate limiting and Turnstile checks that the original implementation attaches to each of these
 * routes are mounted in `verification.module.ts`, so this file stays about the
 * request contract. No handler here reveals whether an address is registered:
 * both mail endpoints answer `success: true` either way.
 */

import { Controller, Get, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiSuccess } from '../common/api-response';
import type { Message } from '../common/message';
import { CONTEXT_KEY_LANGUAGE } from '../constant/context';
import { statedLang } from '../i18n';
import { RegistrationService, type RegisterInput } from '../service/registration';
import { writeOAuthFlowError } from './oauth-flow';

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isMessage(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && typeof (value as Message).key === 'string';
}

@Controller()
export class VerificationController {
  constructor(private readonly registration: RegistrationService) {}

  /** `GET /api/verification?email=…` — a registration code, sent to the address. */
  @Get('api/verification')
  async sendEmailVerification(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      await this.registration.sendEmailVerification(asString(req.query.email), this.lang(req, res));
      apiSuccess(res, null);
    } catch (error) {
      this.writeError(req, res, error);
    }
  }

  /** `GET /api/reset_password?email=…` — always succeeds, whether or not the account exists. */
  @Get('api/reset_password')
  async sendPasswordResetEmail(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      await this.registration.sendPasswordResetEmail(asString(req.query.email), this.lang(req, res));
    } catch (error) {
      // The original implementation returns 200 here too; a malformed address must not be a probe.
      if (!isMessage(error)) this.writeError(req, res, error);
      return;
    }
    apiSuccess(res, null);
  }

  /** `POST /api/user/reset` — `{ email, token }`, answering with the new password. */
  @Post('api/user/reset')
  async resetPassword(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body = (req.body ?? {}) as { email?: unknown; token?: unknown };
    try {
      const password = await this.registration.resetPassword(asString(body.email), asString(body.token));
      apiSuccess(res, password);
    } catch (error) {
      this.writeError(req, res, error);
    }
  }

  /** `POST /api/user/register` — password sign-up, gated by the registration options. */
  @Post('api/user/register')
  async register(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const input: RegisterInput = {
      username: asString(body.username),
      password: asString(body.password),
      display_name: asString(body.display_name),
      email: asString(body.email),
      remark: asString(body.remark),
      aff_code: asString(body.aff_code),
      verification_code: asString(body.verification_code),
    };
    try {
      await this.registration.register(input, this.lang(req, res));
      apiSuccess(res, null);
    } catch (error) {
      this.writeError(req, res, error);
    }
  }

  private lang(req: Request, res: Response): string {
    return statedLang({
      userSettingLoaded: false,
      language: res.locals[CONTEXT_KEY_LANGUAGE] as string | undefined,
      acceptLanguage: req.headers['accept-language'] as string | undefined,
    });
  }

  /** `common.ApiErrorT` for the fixed messages, the original implementation's security-error shape for the rest. */
  private writeError(req: Request, res: Response, error: unknown): void {
    if (isMessage(error)) {
      apiError(res, error);
      return;
    }
    writeOAuthFlowError(req, res, error);
  }
}
