import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Response } from 'express';

import { newMessage } from '../common/message';
import { CHANNEL_OPERATE, CHANNEL_READ, CHANNEL_SENSITIVE_WRITE, CHANNEL_WRITE, TASK_PLUGIN_BIND, type Permission, AuthorizationService } from '../service/authorization';
import { abortWithWebMessage, getAuthIdentity } from './dashboard-auth';
import { setAuthNoStore } from './disable-cache';

export abstract class PermissionGuard implements CanActivate {
  constructor(
    protected readonly authorization: AuthorizationService,
    protected readonly permission: Permission,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const res = context.switchToHttp().getResponse<Response>();
    setAuthNoStore(res);
    const identity = getAuthIdentity(res);
    const role = res.locals['role'];
    const allowed = identity !== null &&
      typeof role === 'number' &&
      this.authorization.can(identity.userId, role, this.permission);
    if (allowed) return true;
    abortWithWebMessage(res, 403, '', newMessage('Unauthorized, insufficient privileges'));
    return false;
  }
}

@Injectable()
export class ChannelReadGuard extends PermissionGuard {
  constructor(authorization: AuthorizationService) {
    super(authorization, CHANNEL_READ);
  }
}

@Injectable()
export class ChannelSensitiveWriteGuard extends PermissionGuard {
  constructor(authorization: AuthorizationService) {
    super(authorization, CHANNEL_SENSITIVE_WRITE);
  }
}

@Injectable()
export class ChannelOperateGuard extends PermissionGuard {
  constructor(authorization: AuthorizationService) {
    super(authorization, CHANNEL_OPERATE);
  }
}

@Injectable()
export class ChannelWriteGuard extends PermissionGuard {
  constructor(authorization: AuthorizationService) {
    super(authorization, CHANNEL_WRITE);
  }
}

@Injectable()
export class TaskPluginBindGuard extends PermissionGuard {
  constructor(authorization: AuthorizationService) {
    super(authorization, TASK_PLUGIN_BIND);
  }
}
