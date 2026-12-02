import { Injectable } from '@nestjs/common';

import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const VERIFY_TIMEOUT_MS = 5000;

export class TurnstileTokenEmptyError extends Error {
  constructor() {
    super('Turnstile token is empty');
    this.name = 'TurnstileTokenEmptyError';
  }
}

export class TurnstileServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnstileServiceError';
  }
}

@Injectable()
export class TurnstileService {
  constructor(private readonly database: DatabaseService) {}

  async verify(token: string, clientIp: string): Promise<boolean> {
    const rows = await this.database.main.option.findMany({
      where: { key: { in: ['TurnstileCheckEnabled', 'TurnstileSecretKey'] } },
      select: { key: true, value: true },
    });
    const settings = new Map(rows.map((row) => [row.key, row.value]));
    if (settings.get('TurnstileCheckEnabled') !== 'true') return true;
    if (token === '') throw new TurnstileTokenEmptyError();

    try {
      const response = await fetch(SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          secret: settings.get('TurnstileSecretKey') ?? '',
          response: token,
          remoteip: clientIp,
        }).toString(),
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      });
      const result = await response.json() as unknown;
      return result !== null && typeof result === 'object' &&
        (result as { success?: unknown }).success === true;
    } catch (error) {
      sysError(logText(
        'Turnstile verification request failed (error_type=%s)',
        error instanceof Error ? error.name : 'unknown',
      ));
      throw new TurnstileServiceError('Turnstile verification service is unavailable');
    }
  }
}
