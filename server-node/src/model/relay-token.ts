import type { Prisma, Token } from '../../generated/sqlite';

import { TOKEN_STATUS_ENABLED, TOKEN_STATUS_EXPIRED, TOKEN_STATUS_EXHAUSTED } from '../common/constants';
import { isIpInCidrList } from '../relaykit/kit/net-ip';

export class RelayTokenInvalidError extends Error {
  constructor(
    readonly tokenId?: number,
    readonly terminalStatus?: typeof TOKEN_STATUS_EXPIRED | typeof TOKEN_STATUS_EXHAUSTED,
    readonly observedValue?: bigint,
  ) {
    super('invalid relay token');
    this.name = 'RelayTokenInvalidError';
  }
}

export class RelayTokenIpForbiddenError extends Error {
  constructor() {
    super('relay token IP address is not allowed');
    this.name = 'RelayTokenIpForbiddenError';
  }
}

export type RelayTokenRecord = Omit<Token, 'key'>;

export async function validateRelayToken(
  executor: Prisma.TransactionClient,
  key: string,
  clientIp: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<RelayTokenRecord> {
  if (key === '') throw new RelayTokenInvalidError();
  const token = await executor.token.findFirst({
    where: { key, deleted_at: null },
    select: {
      id: true,
      user_id: true,
      status: true,
      name: true,
      created_time: true,
      accessed_time: true,
      expired_time: true,
      remain_quota: true,
      unlimited_quota: true,
      model_limits_enabled: true,
      model_limits: true,
      allow_ips: true,
      used_quota: true,
      group: true,
      cross_group_retry: true,
      auto_groups: true,
      allow_user_quota_query: true,
      deleted_at: true,
    },
  });
  if (token === null || token.status !== TOKEN_STATUS_ENABLED) throw new RelayTokenInvalidError();
  if (token.expired_time !== -1n && token.expired_time < BigInt(nowSeconds)) {
    throw new RelayTokenInvalidError(token.id, TOKEN_STATUS_EXPIRED, token.expired_time);
  }
  if (!token.unlimited_quota && token.remain_quota <= 0n) {
    throw new RelayTokenInvalidError(token.id, TOKEN_STATUS_EXHAUSTED, token.remain_quota);
  }
  const allowedIps = tokenIpLimits(token.allow_ips);
  if (allowedIps.length > 0 && !isIpInCidrList(clientIp, allowedIps)) {
    throw new RelayTokenIpForbiddenError();
  }
  return token;
}

export function tokenIpLimits(value: string | null): string[] {
  if (value === null) return [];
  return value
    .replaceAll(' ', '')
    .split('\n')
    .map((entry) => entry.trim().replaceAll(',', ''))
    .filter((entry) => entry !== '');
}
