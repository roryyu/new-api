import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER } from '../common/constants';
import { authHelper, writeDashboardAuthError } from './dashboard-auth';
import { AccessTokenService } from '../service/access-token';
import { AuthSessionService } from '../service/auth-session';

@Injectable()
export class DashboardAuthGuard implements CanActivate {
  constructor(
    private readonly authSession: AuthSessionService,
    private readonly accessTokens: AccessTokenService,
    private readonly minRole: number,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    let allowed = false;
    try {
      await authHelper(this.authSession, this.accessTokens, this.minRole, req, res, () => { allowed = true; });
      return allowed;
    } catch (error) {
      writeDashboardAuthError(res, error);
      return false;
    }
  }
}

@Injectable()
export class UserAuthGuard extends DashboardAuthGuard {
  constructor(authSession: AuthSessionService, accessTokens: AccessTokenService) {
    super(authSession, accessTokens, ROLE_COMMON_USER);
  }
}

@Injectable()
export class AdminAuthGuard extends DashboardAuthGuard {
  constructor(authSession: AuthSessionService, accessTokens: AccessTokenService) {
    super(authSession, accessTokens, ROLE_ADMIN_USER);
  }
}

@Injectable()
export class RootAuthGuard extends DashboardAuthGuard {
  constructor(authSession: AuthSessionService, accessTokens: AccessTokenService) {
    super(authSession, accessTokens, ROLE_ROOT_USER);
  }
}
