import { Injectable } from '@nestjs/common';

import type { Midjourney, Prisma } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { MAX_WALLET_QUOTA, quotaFromFloatStrict, validateWalletQuota } from '../common/quota-math';
import { sysError, sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';

export type MidjourneyBillingTask = Pick<Midjourney,
  'id' | 'user_id' | 'channel_id' | 'mj_id' | 'action' | 'quota' | 'token_id' | 'billing_channel_id'>;

export interface MidjourneyRelayInfo {
  userId: number;
  tokenId: number;
  billingSource?: string | null;
  channelId: number;
  channelMeta?: unknown;
  isPlayground?: boolean;
}

export interface MidjourneySettlementResult {
  applied: boolean;
  error: Error | null;
}

@Injectable()
export class MidjourneyBillingService {
  constructor(private readonly database: DatabaseService) {}

  covertMjpActionToModelName(action: string): string {
    if (action === 'SWAP_FACE') return 'swap_face';
    return `mj_${action.toLowerCase()}`;
  }

  prepareMidjourneyTaskBilling(
    relayInfo: MidjourneyRelayInfo | null | undefined,
    task: MidjourneyBillingTask | null | undefined,
    quota: number,
    shouldBill: boolean,
  ): boolean {
    if (task === null || task === undefined) throw new Error('Midjourney task is nil');
    task.quota = 0;
    task.token_id = 0;
    task.billing_channel_id = 0;
    if (!shouldBill) return false;
    if (relayInfo === null || relayInfo === undefined) throw new Error('relay info is nil');

    const checkedQuota = checkedTaskQuota(quota);
    if (relayInfo.billingSource === 'subscription') {
      throw new Error('legacy Midjourney billing does not support subscriptions');
    }

    task.quota = checkedQuota;
    task.billing_channel_id = task.channel_id;
    if (relayInfo.channelMeta !== null && relayInfo.channelMeta !== undefined && relayInfo.channelId > 0) {
      task.billing_channel_id = relayInfo.channelId;
    }
    return true;
  }

  async settleMidjourneyTaskBilling(
    relayInfo: MidjourneyRelayInfo | null | undefined,
    task: MidjourneyBillingTask | null | undefined,
    prepared: boolean,
  ): Promise<MidjourneySettlementResult> {
    if (!prepared) return { applied: false, error: null };
    if (relayInfo === null || relayInfo === undefined) return { applied: false, error: new Error('relay info is nil') };
    if (task === null || task === undefined || task.id === 0) {
      return { applied: false, error: new Error('Midjourney task must be persisted before billing') };
    }

    let quota: number;
    try {
      quota = checkedTaskQuota(task.quota);
    } catch (error) {
      return { applied: false, error: asError(error) };
    }

    let fundingError: Error | null = null;
    try {
      if (relayInfo.billingSource === 'subscription') {
        throw new Error('legacy Midjourney billing does not support subscriptions');
      }
      if (quota > 0) {
        await this.database.main.user.updateMany({
          where: { id: relayInfo.userId },
          data: { quota: { decrement: BigInt(quota) } },
        });
      } else {
        await this.increaseUserQuota(relayInfo.userId, quota);
      }
    } catch (error) {
      fundingError = asError(error);
    }

    if (fundingError !== null) {
      task.quota = 0;
      task.token_id = 0;
      task.billing_channel_id = 0;
      try {
        await this.updateBillingState(task);
      } catch (error) {
        fundingError = joinErrors(fundingError, new Error(`clear Midjourney billing state: ${errorText(error)}`));
      }
      return { applied: false, error: fundingError };
    }

    let tokenError: Error | null = null;
    let tokenApplied = false;
    if (relayInfo.isPlayground !== true) {
      try {
        await this.database.main.token.updateMany({
          where: { id: relayInfo.tokenId, deleted_at: null },
          data: {
            remain_quota: { decrement: BigInt(quota) },
            used_quota: { increment: BigInt(quota) },
            accessed_time: BigInt(Math.floor(Date.now() / 1000)),
          },
        });
        tokenApplied = true;
      } catch (error) {
        tokenError = asError(error);
      }
    }
    task.token_id = tokenApplied ? relayInfo.tokenId : 0;

    let stateError: Error | null = null;
    try {
      await this.updateBillingState(task);
    } catch (error) {
      stateError = new Error(`update Midjourney billing state: ${errorText(error)}`);
    }

    return { applied: true, error: joinErrors(tokenError, stateError) };
  }

  async refundMidjourneyQuota(task: MidjourneyBillingTask, reason: string): Promise<boolean> {
    if (task.quota === 0) return true;
    let quota: number;
    try {
      quota = checkedTaskQuota(task.quota);
      validateWalletQuota(quota);
    } catch (error) {
      sysError(`failed to refund Midjourney user quota, task ${task.mj_id}: ${errorText(error)}`);
      return false;
    }

    try {
      await this.increaseUserQuota(task.user_id, quota);
    } catch (error) {
      sysError(`failed to refund Midjourney user quota, task ${task.mj_id}: ${errorText(error)}`);
      return false;
    }

    if (task.token_id > 0) {
      try {
        await this.database.main.token.updateMany({
          where: { id: task.token_id, deleted_at: null },
          data: {
            remain_quota: { increment: BigInt(quota) },
            used_quota: { decrement: BigInt(quota) },
            accessed_time: BigInt(Math.floor(Date.now() / 1000)),
          },
        });
      } catch (error) {
        sysLog(`failed to refund Midjourney token quota, task ${task.mj_id}: ${errorText(error)}`);
      }
    }

    const billingChannelId = task.billing_channel_id > 0 ? task.billing_channel_id : task.channel_id;
    try {
      await this.database.main.user.updateMany({
        where: { id: task.user_id },
        data: { used_quota: { decrement: BigInt(quota) } },
      });
    } catch (error) {
      sysLog(`failed to update user used quota for Midjourney refund, task ${task.mj_id}: ${errorText(error)}`);
    }
    try {
      await this.database.main.channel.updateMany({
        where: { id: billingChannelId },
        data: { used_quota: { decrement: BigInt(quota) } },
      });
    } catch (error) {
      sysLog(`failed to update channel used quota for Midjourney refund, channel ${billingChannelId}: ${errorText(error)}`);
    }

    await this.recordRefundLog(task, billingChannelId, quota, reason);
    task.quota = 0;
    try {
      await this.updateBillingState(task);
    } catch (error) {
      sysError(`Midjourney refund succeeded but clearing the quota failed, task ${task.mj_id}: ${errorText(error)}`);
    }
    return true;
  }

  private async increaseUserQuota(userId: number, quota: number): Promise<void> {
    validateWalletQuota(quota);
    if (quota === 0) {
      const user = await this.database.main.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (user === null) throw new Error('user not found');
      return;
    }

    const updated = await this.database.main.user.updateMany({
      where: { id: userId, quota: { lte: BigInt(MAX_WALLET_QUOTA - quota) } },
      data: { quota: { increment: BigInt(quota) } },
    });
    if (updated.count === 1) return;
    const count = await this.database.main.user.count({ where: { id: userId } });
    if (count === 0) throw new Error('user not found');
    throw new Error('wallet quota limit exceeded');
  }

  private async updateBillingState(task: MidjourneyBillingTask): Promise<void> {
    await this.database.main.midjourney.updateMany({
      where: { id: task.id },
      data: { quota: task.quota, token_id: task.token_id, billing_channel_id: task.billing_channel_id },
    });
  }

  private async recordRefundLog(
    task: MidjourneyBillingTask,
    billingChannelId: number,
    quota: number,
    reason: string,
  ): Promise<void> {
    try {
      const user = await this.database.main.user.findUnique({
        where: { id: task.user_id },
        select: { username: true },
      }).catch(() => null);
      const token = task.token_id > 0
        ? await this.database.main.token.findUnique({
          where: { id: task.token_id, deleted_at: null },
          select: { name: true },
        }).catch(() => null)
        : null;
      const now = BigInt(Math.floor(Date.now() / 1000));
      const other = marshal({ task_id: task.mj_id, reason }, true);
      const row: Prisma.LogUncheckedCreateInput = {
        user_id: BigInt(task.user_id),
        created_at: now,
        type: 6n,
        content: '',
        username: user?.username ?? '',
        token_name: token?.name ?? '',
        model_name: this.covertMjpActionToModelName(task.action),
        quota: BigInt(quota),
        prompt_tokens: 0n,
        completion_tokens: 0n,
        use_time: 0n,
        is_stream: false,
        channel_id: BigInt(billingChannelId),
        token_id: BigInt(task.token_id),
        group: '',
        ip: '',
        request_id: '',
        upstream_request_id: '',
        other,
      };

      if (this.database.clickHouseLog !== null) {
        await this.database.clickHouseLog.insert({
          table: 'logs',
          format: 'JSONEachRow',
          values: [{
            ...row,
            user_id: Number(row.user_id),
            created_at: Number(row.created_at),
            type: Number(row.type),
            quota: Number(row.quota),
            prompt_tokens: 0,
            completion_tokens: 0,
            use_time: 0,
            is_stream: 0,
            channel_id: Number(row.channel_id),
            token_id: Number(row.token_id),
            other: unmarshal(other) as Record<string, unknown>,
          }],
        });
      } else if (this.database.separateLogDatabase) {
        if (this.database.log === null) throw new Error('log database is unavailable');
        await this.database.log.log.create({ data: row });
      } else {
        await this.database.main.log.create({ data: row });
      }
    } catch (error) {
      sysLog(`failed to record Midjourney refund log, task ${task.mj_id}: ${errorText(error)}`);
    }
  }
}

function checkedTaskQuota(quota: number): number {
  if (!Number.isSafeInteger(quota)) throw new Error('quota must be a safe integer');
  if (quota < 0) throw new Error('quota cannot be negative');
  return quotaFromFloatStrict(quota);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function errorText(error: unknown): string {
  return asError(error).message;
}

function joinErrors(primary: Error | null, secondary: Error | null): Error | null {
  if (primary === null) return secondary;
  if (secondary === null) return primary;
  return new Error(`${primary.message}; ${secondary.message}`, { cause: primary });
}
