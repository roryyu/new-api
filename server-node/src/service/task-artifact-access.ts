import { createHmac, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import { cryptoSecret } from '../common/crypto';
import { DatabaseService } from '../db/database';

export const TASK_ARTIFACT_ACCESS_QUERY = 'access';
export const TASK_ARTIFACT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;
const MAX_TASK_ID_BYTES = 191;
const MAX_ARTIFACT_KEY_BYTES = 128;
const SIGNATURE_BYTES = 32;

@Injectable()
export class TaskArtifactAccessService {
  constructor(private readonly database: DatabaseService) {}

  issue(taskId: string, artifactKey: string): string {
    taskId = taskId.trim();
    artifactKey = artifactKey.trim();
    this.validateBinding(taskId, artifactKey);
    if (cryptoSecret.value === '') throw new Error('task artifact access is invalid');
    return createHmac('sha256', cryptoSecret.value)
      .update(`v1\x00${taskId}\x00${artifactKey}`, 'utf8')
      .digest('base64url');
  }

  verify(access: string, taskId: string, artifactKey: string): boolean {
    taskId = taskId.trim();
    artifactKey = artifactKey.trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(access)) return false;
    try {
      this.validateBinding(taskId, artifactKey);
      if (cryptoSecret.value === '') return false;
      const supplied = Buffer.from(access, 'base64url');
      const expected = createHmac('sha256', cryptoSecret.value)
        .update(`v1\x00${taskId}\x00${artifactKey}`, 'utf8')
        .digest();
      return supplied.length === SIGNATURE_BYTES && supplied.toString('base64url') === access && timingSafeEqual(supplied, expected);
    } catch {
      return false;
    }
  }

  async contentUrl(taskId: string, artifactKey: string): Promise<string> {
    taskId = taskId.trim();
    artifactKey = artifactKey.trim();
    this.validateBinding(taskId, artifactKey);
    const rows = await this.database.main.option.findMany({
      where: { key: { in: ['TaskPublicAddress', 'ServerAddress'] } },
      select: { key: true, value: true },
    });
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const raw = (values.get('TaskPublicAddress') ?? '').trim() || (values.get('ServerAddress') ?? '').trim();
    const base = validateArtifactBaseUrl(raw);
    const access = this.issue(taskId, artifactKey);
    const suffix = `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactKey)}/content`;
    base.pathname = `${base.pathname.replace(/\/+$/, '')}${suffix}`;
    base.searchParams.set(TASK_ARTIFACT_ACCESS_QUERY, access);
    return base.toString();
  }

  private validateBinding(taskId: string, artifactKey: string): void {
    if (taskId.trim() === '' || Buffer.byteLength(taskId) > MAX_TASK_ID_BYTES ||
        artifactKey.trim() === '' || Buffer.byteLength(artifactKey) > MAX_ARTIFACT_KEY_BYTES) {
      throw new Error('task artifact access is invalid');
    }
  }
}

export function validateArtifactBaseUrl(raw: string): URL {
  if (raw === '' || raw.trim() !== raw) throw new Error('task artifact base URL is empty or has surrounding whitespace');
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('task artifact base URL must use HTTP(S)');
  // The original implementation checks parsed.Opaque here; a WHATWG URL with a special scheme always has an
  // authority (or fails to parse), so host/username/password cover that case.
  if (url.host === '' || url.username !== '' || url.password !== '') {
    throw new Error('task artifact base URL is invalid');
  }
  if (url.search !== '' || url.hash !== '' || raw.includes('#')) {
    throw new Error('task artifact base URL must not contain a query or fragment');
  }
  return url;
}
