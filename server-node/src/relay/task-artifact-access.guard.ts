import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import { loadEnv } from '../config/env';
import { RelayError } from './errors';
import { RelayAuthGuard } from './relay-auth.guard';
import { TASK_ARTIFACT_ACCESS_QUERY, TaskArtifactAccessService } from '../service/task-artifact-access';

const CAPABILITY_KEY = 'task_artifact_capability';

@Injectable()
export class TaskArtifactAccessGuard implements CanActivate {
  private readonly config = loadEnv().tasks;
  private readonly invalidRates = new Map<string, { startedAt: number; count: number }>();
  private global = 0;
  private readonly byIp = new Map<string, number>();
  private readonly byObject = new Map<string, number>();

  constructor(
    private readonly access: TaskArtifactAccessService,
    private readonly relayAuth: RelayAuthGuard,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    res.locals['route_tag'] = 'relay';
    res.setHeader('Cache-Control', 'private, no-store');
    const extracted = popAccess(req);
    if (!extracted.present) return this.relayAuth.canActivate(context);
    const taskId = routeParam(req, 'key');
    const artifactKey = routeParam(req, 'artifact_key');
    if (extracted.invalid || !this.access.verify(extracted.value, taskId, artifactKey)) {
      this.invalidAttempt(req.ip || req.socket.remoteAddress || 'unknown', res);
      throw artifactNotFound();
    }
    const release = this.acquire(req.ip || req.socket.remoteAddress || 'unknown', taskId, artifactKey, res);
    res.locals[CAPABILITY_KEY] = true;
    res.once('finish', release);
    res.once('close', release);
    return true;
  }

  private invalidAttempt(ip: string, res: Response): void {
    const now = Date.now();
    for (const [key, entry] of this.invalidRates) {
      if (now - entry.startedAt >= 60_000) this.invalidRates.delete(key);
    }
    const entry = this.invalidRates.get(ip) ?? { startedAt: now, count: 0 };
    entry.count += 1;
    this.invalidRates.set(ip, entry);
    if (entry.count > positiveLimit(this.config.taskArtifactInvalidRateLimitPerMinute, 60)) {
      res.setHeader('Retry-After', '60');
      throw new RelayError(429, {
        message: 'Artifact access limit exceeded', type: 'rate_limit_error', param: '', code: 'artifact_access_limited',
      });
    }
  }

  private acquire(ip: string, taskId: string, artifactKey: string, res: Response): () => void {
    const objectKey = `${taskId}\x00${artifactKey}`;
    if (this.global >= positiveLimit(this.config.taskArtifactGlobalConcurrency, 128) ||
        (this.byIp.get(ip) ?? 0) >= positiveLimit(this.config.taskArtifactIpConcurrency, 64) ||
        (this.byObject.get(objectKey) ?? 0) >= positiveLimit(this.config.taskArtifactObjectConcurrency, 16)) {
      res.setHeader('Retry-After', '60');
      throw new RelayError(429, {
        message: 'Artifact access limit exceeded', type: 'rate_limit_error', param: '', code: 'artifact_access_limited',
      });
    }
    this.global += 1;
    this.byIp.set(ip, (this.byIp.get(ip) ?? 0) + 1);
    this.byObject.set(objectKey, (this.byObject.get(objectKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.global -= 1;
      this.decrement(this.byIp, ip);
      this.decrement(this.byObject, objectKey);
    };
  }

  private decrement(values: Map<string, number>, key: string): void {
    const remaining = (values.get(key) ?? 1) - 1;
    if (remaining <= 0) values.delete(key);
    else values.set(key, remaining);
  }
}

function positiveLimit(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** Express types route params as `string | string[]`; anything but a plain string is treated as absent. */
function routeParam(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

export function usesTaskArtifactCapability(res: Response): boolean {
  return res.locals[CAPABILITY_KEY] === true;
}

export function artifactNotFound(): RelayError {
  return new RelayError(404, {
    message: 'Task or artifact not found', type: 'artifact_not_found', param: '', code: 'artifact_not_found',
  });
}

function popAccess(req: Request): { value: string; present: boolean; invalid: boolean } {
  const raw = req.url;
  const question = raw.indexOf('?');
  if (question < 0) return { value: '', present: false, invalid: false };
  const parts = raw.slice(question + 1).split('&');
  const kept: string[] = [];
  let value = '';
  let count = 0;
  let invalid = false;
  for (const part of parts) {
    const equals = part.indexOf('=');
    const rawKey = equals < 0 ? part : part.slice(0, equals);
    const rawValue = equals < 0 ? '' : part.slice(equals + 1);
    let key: string;
    try { key = decodeQueryPart(rawKey); } catch { kept.push(part); continue; }
    if (key !== TASK_ARTIFACT_ACCESS_QUERY) { kept.push(part); continue; }
    count += 1;
    if (rawValue.length > 128) { invalid = true; continue; }
    if (count === 1) {
      try { value = decodeQueryPart(rawValue); } catch { invalid = true; }
    }
  }
  invalid = invalid || count !== 1;
  const suffix = kept.length === 0 ? '' : `?${kept.join('&')}`;
  req.url = raw.slice(0, question) + suffix;
  req.originalUrl = req.url;
  return { value, present: count > 0, invalid };
}

function decodeQueryPart(value: string): string {
  return decodeURIComponent(value.replaceAll('+', ' '));
}
