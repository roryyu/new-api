import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import { ROUTE_TAG_KEY } from '../constant/context';
import { RelayAccessService, type RelayAccess } from '../service/relay-access';
import { invalidApiKey } from './errors';

const RELAY_ACCESS_KEY = 'relay_access';

@Injectable()
export class RelayAuthGuard implements CanActivate {
  constructor(private readonly relayAccess: RelayAccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    response.locals[ROUTE_TAG_KEY] = 'relay';
    const clientIp = request.ip || request.socket.remoteAddress || '';
    if (clientIp === '') throw invalidApiKey();
    const access = await this.relayAccess.authenticate(authorizationForRequest(request), clientIp);
    response.locals[RELAY_ACCESS_KEY] = access;
    return true;
  }
}

export function getRelayAccess(response: Response): RelayAccess {
  return response.locals[RELAY_ACCESS_KEY] as RelayAccess;
}

/** Attaches a caller-built access record, e.g. the playground temp token. */
export function setRelayAccess(response: Response, access: RelayAccess): void {
  response.locals[RELAY_ACCESS_KEY] = access;
}

function authorizationForRequest(request: Request): string | undefined {
  let authorization = request.headers.authorization;
  const path = request.path;
  const anthropicKey = stringHeader(request, 'x-api-key');
  if (anthropicKey !== undefined && (path.includes('/v1/messages') || path.includes('/v1/models'))) {
    authorization = `Bearer ${anthropicKey}`;
  }
  const acceptsModelCredential =
    path === '/v1/models' ||
    path.startsWith('/v1/models/') ||
    path.startsWith('/v1beta/models') ||
    path.startsWith('/v1beta/openai/models') ||
    /^\/v1\/engines\/[^/]+\/embeddings\/?$/.test(path);
  if (!acceptsModelCredential) return authorization;
  const queryKey = request.query['key'];
  if (typeof queryKey === 'string' && queryKey !== '') authorization = `Bearer ${queryKey}`;
  const googleKey = stringHeader(request, 'x-goog-api-key');
  if (googleKey !== undefined) authorization = `Bearer ${googleKey}`;
  return authorization;
}

function stringHeader(request: Request, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}
