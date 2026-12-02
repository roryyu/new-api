import { Injectable } from '@nestjs/common';

import { Prisma, type SubscriptionPlan, type Task, type UserSubscription } from '../../generated/sqlite';
import type { BillingSnapshot } from '../billingexpr/types';
import { TOKEN_STATUS_ENABLED, USER_STATUS_ENABLED } from '../common/constants';
import { clampAuditMap, MAX_QUOTA, MAX_WALLET_QUOTA, MIN_QUOTA, quotaFromFloatChecked, quotaRound, validateWalletQuota, type QuotaClamp } from '../common/quota-math';
import { marshal, unmarshal } from '../common/json';
import { messageText, newMessage, type Message } from '../common/message';
import { sysError, sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { BatchUpdateService } from './batch-update';
import { lockForUpdate } from '../model/sql-lock';
import {
  TASK_REFUND_LEGACY_CUTOFF,
  TaskStatus,
  taskPrivateData as parseTaskPrivateData,
  taskPrivateDataEqual,
  taskPrivateDataFilter,
  taskPrivateDataJson,
  type TaskBillingContext,
  type TaskPrivateData,
} from '../model/task';
import { MAX_IMAGE_N } from '../relaykit/dto/openai-image';
import { accessDenied, pricingError, RelayError } from '../relay/errors';
import type { RelayAccess } from './relay-access';
import { QuotaDataService } from './quota-data';

const LOG_TYPE_CONSUME = 2n;
const LOG_TYPE_REFUND = 6n;
const RESERVED_PUBLIC_KEYS = new Set([
  'admin_info',
  'root_info',
  'audit_info',
  'channel_id',
  'channel_name',
  'channel_type',
  'reject_reason',
]);

type TaskRecord = Pick<Task,
  'id' | 'task_id' | 'user_id' | 'channel_id' | 'quota' | 'status' | 'group' | 'properties' | 'private_data'>;

export type TaskBillingPrivateData = TaskPrivateData;
export type { TaskBillingContext };

export interface TaskBillingLogParams {
  task: TaskRecord;
  type: 'consume' | 'refund';
  quota: number;
  content?: Message[];
  publicInfo?: Record<string, unknown>;
  adminInfo?: Record<string, unknown>;
  rootInfo?: Record<string, unknown>;
  auditInfo?: Record<string, unknown>;
  nodeName?: string;
}

interface TaskBillingLogOther {
  public: Record<string, unknown>;
  admin: Record<string, unknown>;
  root: Record<string, unknown>;
  audit: Record<string, unknown>;
}

export interface TaskReservation {
  userId: number;
  quota: number;
  tokenQuota: number;
  requestId: string;
  privateData: TaskPrivateData;
}

export interface TaskUsageSettlement {
  settled: boolean;
  quota: number;
  clamp: QuotaClamp | null;
  snapshot: BillingSnapshot | null;
  facts: Record<string, unknown> | null;
}

export interface TaskSettlementResult {
  settled: boolean;
  pending: boolean;
  quota: number;
}

@Injectable()
export class TaskBillingService {
  private readonly reservations = new Map<string, TaskReservation>();
  private readonly reservationIncreases = new Map<string, Promise<TaskReservation>>();
  private readonly settlementRetries = new Map<number, number>();
  private readonly refundRetries = new Map<number, number>();

  constructor(
    private readonly database: DatabaseService,
    private readonly quotaData: QuotaDataService,
    private readonly batchUpdate: BatchUpdateService,
  ) {}

  async reserve(access: RelayAccess, taskId: string, quota: number): Promise<TaskReservation> {
    if (!Number.isSafeInteger(quota) || quota < 0) throw pricingError('Invalid task quota');
    const existing = this.reservations.get(taskId);
    if (existing !== undefined) {
      if (existing.userId !== access.user.id) throw accessDenied('Task reservation belongs to another user', 'access_denied');
      if (existing.privateData.token_id !== access.token.id) throw accessDenied('Task reservation belongs to another token', 'access_denied');
      if (existing.quota === quota) return existing;
      return this.increaseReservation(access, existing, quota);
    }
    const preference = billingPreference(access.user.setting);
    const active = await this.database.main.userSubscription.findMany({
      where: { user_id: BigInt(access.user.id), status: 'active', end_time: { gt: BigInt(Math.floor(Date.now() / 1000)) } },
      orderBy: [{ end_time: 'asc' }, { id: 'asc' }],
    });
    const tryWallet = async (): Promise<TaskReservation> => {
      const reservedToken = await this.database.main.$transaction(async (tx) => {
        const updated = await tx.user.updateMany({
          where: { id: access.user.id, deleted_at: null, status: USER_STATUS_ENABLED, ...(quota > 0 ? { quota: { gte: BigInt(quota) } } : {}) },
          data: {
            ...(quota > 0 ? { quota: { decrement: BigInt(quota) }, used_quota: { increment: BigInt(quota) } } : {}),
          },
        });
        if (updated.count !== 1) throw quota > 0 ? accessDenied('Insufficient quota', 'insufficient_quota') : accessDenied('User or token is disabled', 'account_disabled');
        return this.reconcileTokenReservationIn(tx, access.token.id, 0, quota);
      });
      const reservation: TaskReservation = {
        userId: access.user.id,
        quota,
        tokenQuota: reservedToken.quota,
        requestId: taskId,
        privateData: { billing_source: 'wallet', token_id: access.token.id, token_unlimited_quota: reservedToken.unlimited, token_consumed_quota: reservedToken.quota },
      };
      this.reservations.set(taskId, reservation);
      return reservation;
    };
    const trySubscription = async (): Promise<TaskReservation> => {
      const amount = Math.max(1, quota);
      const reserved = await this.database.main.$transaction(async (tx) => {
        const existing = await tx.subscriptionPreConsumeRecord.findUnique({ where: { request_id: taskId } });
        if (existing !== null) {
          if (existing.status === 'refunded' || existing.user_id !== BigInt(access.user.id)) {
            throw accessDenied('Subscription reservation was refunded', 'insufficient_quota');
          }
          const preConsumed = Number(existing.pre_consumed);
          if (!Number.isSafeInteger(preConsumed) || preConsumed < 0) {
            throw pricingError('Invalid subscription reservation');
          }
          // The pre-consume record only persists the subscription side. The token side is
          // derived from the token row with the same rule a fresh reservation uses, so a
          // resumed reservation never debits the token twice.
          const resumedToken = await tx.token.findFirst({
            where: { id: access.token.id, deleted_at: null },
            select: { unlimited_quota: true },
          });
          if (resumedToken === null) throw accessDenied('User or token is disabled', 'account_disabled');
          return {
            subscriptionId: Number(existing.user_subscription_id),
            preConsumed,
            tokenQuota: resumedToken.unlimited_quota ? 0 : preConsumed,
            tokenUnlimited: resumedToken.unlimited_quota,
          };
        }
        const candidates = await tx.userSubscription.findMany({
          where: { user_id: BigInt(access.user.id), status: 'active', end_time: { gt: BigInt(Math.floor(Date.now() / 1000)) } },
          orderBy: [{ end_time: 'asc' }, { id: 'asc' }],
        });
        for (const candidate of candidates) {
          const locked = await lockForUpdate(tx, this.database.mainSource.engine, 'user_subscriptions', 'id = ?', [candidate.id]);
          if (locked === 0) continue;
          const stored = await tx.userSubscription.findUnique({ where: { id: candidate.id } });
          if (stored === null || stored.status !== 'active' || stored.end_time <= BigInt(Math.floor(Date.now() / 1000))) continue;
          const now = BigInt(Math.floor(Date.now() / 1000));
          const plan = await tx.subscriptionPlan.findUnique({ where: { id: Number(stored.plan_id) } });
          if (plan === null) throw new Error('task subscription plan not found');
          const subscription = await resetTaskSubscription(tx, stored, plan, Number(now));
          if (subscription.amount_total > 0n && subscription.amount_total - subscription.amount_used < BigInt(amount)) continue;
          const tokenReservation = await this.reconcileTokenReservationIn(tx, access.token.id, 0, amount);
          await tx.subscriptionPreConsumeRecord.create({ data: {
            request_id: taskId,
            user_id: BigInt(access.user.id),
            user_subscription_id: BigInt(candidate.id),
            pre_consumed: BigInt(amount),
            status: 'consumed',
            created_at: now,
            updated_at: now,
          } });
          await tx.userSubscription.update({ where: { id: candidate.id }, data: { amount_used: { increment: BigInt(amount) } } });
          return {
            subscriptionId: candidate.id,
            preConsumed: amount,
            tokenQuota: tokenReservation.quota,
            tokenUnlimited: tokenReservation.unlimited,
          };
        }
        throw accessDenied('Insufficient subscription quota', 'insufficient_quota');
      });
      const privateData: TaskPrivateData = {
        billing_source: 'subscription',
        subscription_id: reserved.subscriptionId,
        token_id: access.token.id,
        token_unlimited_quota: reserved.tokenUnlimited,
        token_consumed_quota: reserved.tokenQuota,
      };
      const reservation: TaskReservation = {
        userId: access.user.id,
        quota: reserved.preConsumed,
        tokenQuota: reserved.tokenQuota,
        requestId: taskId,
        privateData,
      };
      this.reservations.set(taskId, reservation);
      return reservation;
    };
    if (preference === 'subscription_only') return trySubscription();
    if (preference === 'wallet_only') return tryWallet();
    if (preference === 'wallet_first') {
      try { return await tryWallet(); } catch (error) {
        if (!isRelayError(error, 'insufficient_quota')) throw error;
        return trySubscription();
      }
    }
    if (active.length > 0) {
      try { return await trySubscription(); } catch (error) {
        if (!isRelayError(error, 'insufficient_quota')) throw error;
        const overflow = active.some((subscription) => subscription.allow_wallet_overflow);
        if (!overflow) throw error;
      }
    }
    return tryWallet();
  }

  commitReservation(reservation: TaskReservation): void {
    this.reservations.delete(reservation.requestId);
  }

  async refundReservation(reservation: TaskReservation, userId: number): Promise<void> {
    if (reservation.privateData.billing_source === 'subscription') {
      await this.database.main.$transaction(async (tx) => {
        const refunded = await this.refundSubscriptionReservationIn(tx, reservation.requestId);
        if (refunded) await this.adjustTokenIn(tx, reservation.privateData.token_id ?? 0, -reservation.tokenQuota);
      });
    } else if (reservation.quota > 0 || reservation.tokenQuota > 0) {
      await this.database.main.$transaction(async (tx) => {
        if (reservation.quota > 0) {
          const updated = await tx.user.updateMany({
            where: { id: userId, deleted_at: null, quota: { lte: BigInt(MAX_WALLET_QUOTA - reservation.quota) } },
            data: { quota: { increment: BigInt(reservation.quota) }, used_quota: { decrement: BigInt(reservation.quota) } },
          });
          if (updated.count !== 1) throw new Error('wallet quota limit exceeded');
        }
        await this.adjustTokenIn(tx, reservation.privateData.token_id ?? 0, -reservation.tokenQuota);
      });
    }
    this.reservations.delete(reservation.requestId);
  }

  async refund(task: TaskRecord, reason: string): Promise<boolean> {
    let refundedQuota: number | null;
    try {
      refundedQuota = await this.database.main.$transaction(async (tx) => {
        const locked = await lockForUpdate(tx, this.database.mainSource.engine, 'tasks', 'id = ?', [task.id]);
        if (locked === 0) return null;
        const current = await tx.task.findUnique({ where: { id: task.id } });
        if (current === null) return null;
        const quota = checkedQuota(current.quota);
        const privateData = taskPrivateData(current.private_data);
        if (quota === 0) {
          if (current.status !== TaskStatus.Failure || privateData.settlement_state !== 'pending') return 0;
          const updated = await tx.task.updateMany({
            where: {
              id: current.id,
              status: TaskStatus.Failure,
              quota: 0,
              private_data: taskPrivateDataFilter(current.private_data),
            },
            data: { private_data: taskPrivateDataJson(settledTaskPrivateData(privateData, 0)) },
          });
          if (updated.count !== 1) throw new Error('task refund ownership conflict');
          return 0;
        }
        if (current.status !== TaskStatus.Failure) throw new Error('only failed tasks can be refunded');
        const updated = await tx.task.updateMany({
          where: {
            id: current.id,
            status: TaskStatus.Failure,
            quota,
            private_data: taskPrivateDataFilter(current.private_data),
          },
          data: {
            quota: 0,
            private_data: taskPrivateDataJson(settledTaskPrivateData(privateData, 0)),
          },
        });
        if (updated.count !== 1) throw new Error('task refund ownership conflict');
        await this.adjustFundingIn(tx, current.user_id, privateData, -quota);
        await this.adjustTokenIn(tx, privateData.token_id ?? 0, -(privateData.token_unlimited_quota === true ? 0 : privateData.token_consumed_quota ?? quota));
        await tx.user.updateMany({
          where: { id: current.user_id },
          data: { used_quota: { decrement: BigInt(quota) } },
        });
        await tx.channel.updateMany({
          where: { id: current.channel_id },
          data: { used_quota: { decrement: BigInt(quota) } },
        });
        return quota;
      });
    } catch (error) {
      sysError(`failed to refund task: task_id=${task.task_id}, error=${errorText(error)}`);
      return false;
    }
    if (refundedQuota === null) return false;
    if (refundedQuota === 0) return true;
    try {
      const current = await this.database.main.task.findUnique({ where: { id: task.id } });
      await this.record({
        task: current ?? { ...task, quota: 0 },
        type: 'refund',
        quota: refundedQuota,
        publicInfo: { task_id: task.task_id, reason },
      });
    } catch (error) {
      sysError(`task refund committed but billing log failed: task_id=${task.task_id}, error=${errorText(error)}`);
    }
    return true;
  }

  async recalculate(
    task: TaskRecord,
    actualQuota: number,
    reason: Message,
    clamps: QuotaClamp[] = [],
  ): Promise<boolean> {
    if (!Number.isSafeInteger(actualQuota) || actualQuota < 0) return false;
    const previous = checkedQuota(task.quota);
    const delta = actualQuota - previous;
    const privateData = taskPrivateData(task.private_data);
    const settledPrivateData = taskPrivateDataJson(settledTaskPrivateData(privateData, actualQuota));
    if (delta === 0) {
      if (privateData.settlement_state !== 'pending') return true;
      const updated = await this.database.main.task.updateMany({
        where: {
          id: task.id,
          status: task.status,
          quota: previous,
          private_data: taskPrivateDataFilter(task.private_data),
        },
        data: { private_data: settledPrivateData },
      });
      return updated.count === 1;
    }
    const tokenConsumed = privateData.token_consumed_quota ?? (privateData.token_unlimited_quota === true ? 0 : previous);
    const targetTokenConsumed = privateData.token_unlimited_quota === true ? 0 : actualQuota;
    try {
      await this.database.main.$transaction(async (tx) => {
        const locked = await lockForUpdate(tx, this.database.mainSource.engine, 'tasks', 'id = ?', [task.id]);
        if (locked === 0) throw new Error('task settlement ownership conflict');
        const current = await tx.task.findUnique({ where: { id: task.id } });
        if (current === null || current.status !== task.status || current.quota !== previous ||
          !taskPrivateDataEqual(current.private_data, task.private_data)) {
          throw new Error('task settlement ownership conflict');
        }
        const updated = await tx.task.updateMany({
          where: {
            id: task.id,
            status: task.status,
            quota: previous,
            private_data: taskPrivateDataFilter(task.private_data),
          },
          data: { quota: actualQuota, private_data: settledPrivateData },
        });
        if (updated.count !== 1) throw new Error('task settlement ownership conflict');
        await this.adjustFundingIn(tx, task.user_id, privateData, delta);
        await this.adjustTokenIn(tx, privateData.token_id ?? 0, targetTokenConsumed - tokenConsumed);
        if (this.batchUpdate.batchEnabled()) {
          this.batchUpdate.recordUserUsedQuota(task.user_id, delta);
          this.batchUpdate.recordChannelUsedQuota(task.channel_id, delta);
        } else {
          await tx.user.updateMany({
            where: { id: task.user_id },
            data: { used_quota: { increment: BigInt(delta) } },
          });
          await tx.channel.updateMany({
            where: { id: task.channel_id },
            data: { used_quota: { increment: BigInt(delta) } },
          });
        }
      });
    } catch (error) {
      sysError(`failed to settle task billing: task_id=${task.task_id}, error=${errorText(error)}`);
      return false;
    }
    const publicInfo: Record<string, unknown> = {
      task_id: task.task_id,
      pre_consumed_quota: previous,
      actual_quota: actualQuota,
    };
    const adminInfo: Record<string, unknown> = {};
    for (const clamp of clamps) {
      const audit = taskClampAudit(clamp);
      if (audit !== null) adminInfo['quota_saturation'] = audit;
    }
    try {
      await this.record({
        task,
        type: delta > 0 ? 'consume' : 'refund',
        quota: Math.abs(delta),
        content: [reason],
        publicInfo,
        adminInfo,
        nodeName: privateData.node_name,
      });
    } catch (error) {
      sysError(`task settlement committed but billing log failed: task_id=${task.task_id}, error=${errorText(error)}`);
    }
    return true;
  }

  async settle(
    task: TaskRecord,
    actualQuota: number,
    reason: Message,
    clamps: QuotaClamp[] = [],
    usage?: Record<string, unknown>,
    expectedPrivateData: Prisma.JsonValue | null = task.private_data,
  ): Promise<TaskSettlementResult> {
    if (!Number.isSafeInteger(actualQuota) || actualQuota < 0 ||
      task.status === TaskStatus.Failure && actualQuota !== 0) {
      return { settled: false, pending: false, quota: checkedQuota(task.quota) };
    }
    const previous = checkedQuota(task.quota);
    const privateData = taskPrivateData(task.private_data);
    if (actualQuota === previous && privateData.settlement_state !== 'pending' &&
      taskPrivateDataEqual(task.private_data, expectedPrivateData)) {
      return { settled: true, pending: false, quota: actualQuota };
    }
    const pendingPrivateData: TaskPrivateData = {
      ...privateData,
      settlement_state: 'pending',
      settlement_quota: actualQuota,
      settlement_reason: messageText(reason),
      ...(usage === undefined ? {} : { settlement_usage: boundedSettlementUsage(usage) }),
      settlement_clamps: clamps.map((clamp) => ({ ...clamp, original: String(clamp.original) })),
    };
    try {
      const updated = await this.database.main.task.updateMany({
        where: {
          id: task.id,
          status: task.status,
          quota: previous,
          private_data: taskPrivateDataFilter(expectedPrivateData),
        },
        data: { private_data: taskPrivateDataJson(pendingPrivateData) },
      });
      if (updated.count !== 1) {
        const current = await this.database.main.task.findUnique({ where: { id: task.id } });
        if (current !== null && current.quota !== previous) {
          return { settled: true, pending: false, quota: checkedQuota(current.quota) };
        }
        if (current !== null && taskPrivateData(current.private_data).settlement_state === 'pending') {
          return { settled: false, pending: true, quota: checkedQuota(current.quota) };
        }
        sysError(`task settlement ownership conflict: task_id=${task.task_id}`);
        return { settled: false, pending: false, quota: previous };
      }
    } catch (error) {
      sysError(`failed to persist pending task settlement: task_id=${task.task_id}, error=${errorText(error)}`);
      return { settled: false, pending: false, quota: previous };
    }
    const pendingTask: TaskRecord = {
      ...task,
      private_data: unmarshal(marshal(pendingPrivateData)) as Prisma.JsonValue,
    };
    const settled = await this.recalculate(pendingTask, actualQuota, reason, clamps);
    if (settled) return { settled: true, pending: false, quota: actualQuota };
    const current = await this.database.main.task.findUnique({ where: { id: task.id } });
    if (current === null) return { settled: false, pending: false, quota: previous };
    const currentPrivateData = taskPrivateData(current.private_data);
    const completedElsewhere = currentPrivateData.settlement_state !== 'pending' &&
      taskPrivateDataEqual(current.private_data, taskPrivateDataJson(settledTaskPrivateData(pendingPrivateData, actualQuota)));
    return {
      settled: current.quota !== previous || completedElsewhere,
      pending: currentPrivateData.settlement_state === 'pending',
      quota: checkedQuota(current.quota),
    };
  }

  async recoverPendingSettlements(signal: AbortSignal): Promise<Task[]> {
    // The private_data filter is a pre-selector: Prisma expects the JSON key path as
    // a dot string and renders json_extract/#> per dialect. settlement_state is
    // re-checked in memory below, so only rows matching on the database are candidates.
    const recovered: Task[] = [];
    const now = Date.now();
    let cursor = 0;
    while (true) {
      signal.throwIfAborted();
      const tasks = await this.database.main.task.findMany({
        where: {
          id: { gt: cursor },
          status: { in: [TaskStatus.Success, TaskStatus.Failure] },
          private_data: { path: 'settlement_state', equals: 'pending' },
        },
        orderBy: [{ id: 'asc' }],
        take: 200,
      });
      for (const task of tasks) {
        signal.throwIfAborted();
        cursor = task.id;
        const privateData = taskPrivateData(task.private_data);
        if (privateData.settlement_state !== 'pending') continue;
        if ((this.settlementRetries.get(task.id) ?? 0) > now) continue;
        const quota = privateData.settlement_quota;
        if (task.status !== TaskStatus.Failure && (!Number.isSafeInteger(quota) || (quota ?? -1) < 0)) continue;
        const targetQuota = task.status === TaskStatus.Failure ? 0 : quota as number;
        const clamps = settlementClamps(privateData.settlement_clamps);
        const settled = await this.recalculate(task, targetQuota, newMessage(privateData.settlement_reason ?? 'Task billing settled'), clamps);
        if (settled) {
          this.settlementRetries.delete(task.id);
          recovered.push({
            ...task,
            quota: targetQuota,
            private_data: unmarshal(marshal(settledTaskPrivateData(privateData, targetQuota))) as Prisma.JsonValue,
          });
        } else this.settlementRetries.set(task.id, now + 60_000);
      }
      if (tasks.length < 200) return recovered;
    }
  }

  async recoverFailedRefunds(signal: AbortSignal): Promise<Task[]> {
    const recovered: Task[] = [];
    const now = Date.now();
    let cursor = 0;
    while (true) {
      signal.throwIfAborted();
      const tasks = await this.database.main.task.findMany({
        where: {
          id: { gt: cursor },
          status: TaskStatus.Failure,
          quota: { gt: 0 },
          submit_time: { gte: TASK_REFUND_LEGACY_CUTOFF },
        },
        orderBy: [{ id: 'asc' }],
        take: 200,
      });
      for (const task of tasks) {
        signal.throwIfAborted();
        cursor = task.id;
        if ((this.refundRetries.get(task.id) ?? 0) > now) continue;
        const refunded = await this.refund(task, task.fail_reason);
        if (!refunded) {
          this.refundRetries.set(task.id, now + 60_000);
          continue;
        }
        this.refundRetries.delete(task.id);
        const current = await this.database.main.task.findUnique({ where: { id: task.id } });
        recovered.push(current ?? { ...task, quota: 0 });
      }
      if (tasks.length < 200) return recovered;
    }
  }

  async record(params: TaskBillingLogParams): Promise<void> {
    if (params.type === 'consume' && !this.quotaData.consumeLogEnabled()) return;
    const quota = checkedQuota(params.quota);
    const privateData = taskPrivateData(params.task.private_data);
    const tokenId = privateData.token_id ?? 0;
    const [user, token] = await Promise.all([
      this.database.main.user.findUnique({ where: { id: params.task.user_id }, select: { username: true } }),
      tokenId > 0
        ? this.database.main.token.findFirst({ where: { id: tokenId, deleted_at: null }, select: { name: true } })
        : Promise.resolve(null),
    ]);
    const createdAt = BigInt(Math.floor(Date.now() / 1000));
    const modelName = taskModelName(params.task);
    const username = user?.username ?? '';
    const content = params.content ?? [];
    const scopes = taskBillingOther(params.task);
    mergePublic(scopes.public, params.publicInfo);
    mergeMap(scopes.admin, params.adminInfo);
    mergeMap(scopes.root, params.rootInfo);
    mergeMap(scopes.audit, params.auditInfo);
    if (content.length > 0) scopes.public['content_parts'] = content;
    const other = {
      ...scopes.public,
      ...(Object.keys(scopes.admin).length > 0 ? { admin_info: scopes.admin } : {}),
      ...(Object.keys(scopes.audit).length > 0 ? { audit_info: scopes.audit } : {}),
      ...(Object.keys(scopes.root).length > 0 ? { root_info: scopes.root } : {}),
    };
    const row = {
      user_id: BigInt(params.task.user_id),
      created_at: createdAt,
      type: params.type === 'consume' ? LOG_TYPE_CONSUME : LOG_TYPE_REFUND,
      content: content.map(messageText).join(', '),
      username,
      token_name: token?.name ?? '',
      model_name: modelName,
      quota: BigInt(quota),
      prompt_tokens: 0n,
      completion_tokens: 0n,
      use_time: 0n,
      is_stream: false,
      channel_id: BigInt(params.task.channel_id),
      token_id: BigInt(tokenId),
      group: params.task.group,
      ip: '',
      request_id: '',
      upstream_request_id: '',
      other: marshal(other),
    };
    try {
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
            other: unmarshal(row.other) as Record<string, unknown>,
          }],
        });
      } else if (this.database.separateLogDatabase) {
        if (this.database.log === null) throw new Error('log database is unavailable');
        await this.database.log.log.create({ data: row });
      } else {
        await this.database.main.log.create({ data: row });
      }
    } catch (error) {
      sysError(`failed to record task billing log: ${errorText(error)}`);
    }
    if (params.type === 'consume') {
      this.quotaData.record({
        userId: params.task.user_id,
        username,
        modelName,
        quota,
        createdAt,
        group: params.task.group,
        tokenId,
        channelId: params.task.channel_id,
        nodeName: params.nodeName,
      });
    }
  }

  private increaseReservation(access: RelayAccess, reservation: TaskReservation, quota: number): Promise<TaskReservation> {
    const previous = this.reservationIncreases.get(reservation.requestId);
    const operation = (previous ?? Promise.resolve()).catch(() => {}).then(() =>
      this.applyReservationIncrease(access, reservation, quota));
    this.reservationIncreases.set(reservation.requestId, operation);
    return operation.finally(() => {
      if (this.reservationIncreases.get(reservation.requestId) === operation) {
        this.reservationIncreases.delete(reservation.requestId);
      }
    });
  }

  private async applyReservationIncrease(access: RelayAccess, reservation: TaskReservation, quota: number): Promise<TaskReservation> {
    if (reservation.userId !== access.user.id || reservation.privateData.token_id !== access.token.id) {
      throw accessDenied('Task reservation belongs to another identity', 'access_denied');
    }
    const delta = quota - reservation.quota;
    if (delta <= 0) return reservation;
    let tokenReservation: { quota: number; unlimited: boolean };
    if (reservation.privateData.billing_source === 'subscription') {
      tokenReservation = await this.database.main.$transaction(async (tx) => {
        const lockedRecord = await lockForUpdate(tx, this.database.mainSource.engine, 'subscription_pre_consume_records', 'request_id = ?', [reservation.requestId]);
        if (lockedRecord === 0) throw accessDenied('Subscription reservation is not active', 'insufficient_quota');
        const record = await tx.subscriptionPreConsumeRecord.findUnique({ where: { request_id: reservation.requestId } });
        if (record === null || record.status !== 'consumed' || record.user_id !== BigInt(access.user.id) ||
          record.pre_consumed !== BigInt(reservation.quota)) {
          throw accessDenied('Subscription reservation is not active', 'insufficient_quota');
        }
        const locked = await lockForUpdate(tx, this.database.mainSource.engine, 'user_subscriptions', 'id = ?', [Number(record.user_subscription_id)]);
        if (locked === 0) throw accessDenied('Insufficient subscription quota', 'insufficient_quota');
        const subscription = await tx.userSubscription.findUnique({ where: { id: Number(record.user_subscription_id) } });
        if (subscription === null || subscription.status !== 'active' || subscription.end_time <= BigInt(Math.floor(Date.now() / 1000))) {
          throw accessDenied('Insufficient subscription quota', 'insufficient_quota');
        }
        if (subscription.amount_total > 0n && subscription.amount_total - subscription.amount_used < BigInt(delta)) {
          throw accessDenied('Insufficient subscription quota', 'insufficient_quota');
        }
        await tx.userSubscription.update({ where: { id: subscription.id }, data: { amount_used: { increment: BigInt(delta) } } });
        const reconciled = await this.reconcileTokenReservationIn(tx, access.token.id, reservation.tokenQuota, quota);
        await tx.subscriptionPreConsumeRecord.update({
          where: { request_id: reservation.requestId },
          data: {
            pre_consumed: BigInt(quota),
            updated_at: BigInt(Math.floor(Date.now() / 1000)),
          },
        });
        return reconciled;
      });
    } else {
      tokenReservation = await this.database.main.$transaction(async (tx) => {
        const updated = await tx.user.updateMany({
          where: { id: access.user.id, deleted_at: null, status: USER_STATUS_ENABLED, quota: { gte: BigInt(delta) } },
          data: { quota: { decrement: BigInt(delta) }, used_quota: { increment: BigInt(delta) } },
        });
        if (updated.count !== 1) throw accessDenied('Insufficient quota', 'insufficient_quota');
        return this.reconcileTokenReservationIn(tx, access.token.id, reservation.tokenQuota, quota);
      });
    }
    reservation.quota = quota;
    reservation.tokenQuota = tokenReservation.quota;
    reservation.privateData.token_unlimited_quota = tokenReservation.unlimited;
    reservation.privateData.token_consumed_quota = tokenReservation.quota;
    return reservation;
  }

  private async reconcileTokenReservationIn(
    tx: Prisma.TransactionClient,
    tokenId: number,
    previousQuota: number,
    targetQuota: number,
  ): Promise<{ quota: number; unlimited: boolean }> {
    if (!Number.isSafeInteger(previousQuota) || previousQuota < 0 ||
      !Number.isSafeInteger(targetQuota) || targetQuota < 0) {
      throw pricingError('Invalid task quota');
    }
    const locked = await lockForUpdate(tx, this.database.mainSource.engine, 'tokens', 'id = ?', [tokenId]);
    if (locked === 0) throw accessDenied('User or token is disabled', 'account_disabled');
    const token = await tx.token.findFirst({
      where: { id: tokenId, deleted_at: null, status: TOKEN_STATUS_ENABLED },
      select: { unlimited_quota: true },
    });
    if (token === null) throw accessDenied('User or token is disabled', 'account_disabled');
    const reservedQuota = token.unlimited_quota ? 0 : targetQuota;
    const delta = reservedQuota - previousQuota;
    if (delta > 0) await this.reserveTokenIn(tx, tokenId, delta);
    else if (delta < 0) await this.releaseTokenIn(tx, tokenId, -delta);
    return { quota: reservedQuota, unlimited: token.unlimited_quota };
  }

  private async reserveTokenIn(tx: Prisma.TransactionClient, tokenId: number, quota: number): Promise<void> {
    if (quota === 0) return;
    const updated = await tx.token.updateMany({
      where: { id: tokenId, deleted_at: null, status: TOKEN_STATUS_ENABLED, remain_quota: { gte: BigInt(quota) } },
      data: { remain_quota: { decrement: BigInt(quota) }, used_quota: { increment: BigInt(quota) }, accessed_time: BigInt(Math.floor(Date.now() / 1000)) },
    });
    if (updated.count !== 1) throw accessDenied('Insufficient token quota', 'insufficient_quota');
  }

  private async releaseTokenIn(tx: Prisma.TransactionClient, tokenId: number, quota: number): Promise<void> {
    if (quota === 0) return;
    validateWalletQuota(quota);
    const updated = await tx.token.updateMany({
      where: {
        id: tokenId,
        deleted_at: null,
        status: TOKEN_STATUS_ENABLED,
        remain_quota: { lte: BigInt(MAX_WALLET_QUOTA - quota) },
        used_quota: { gte: BigInt(quota) },
      },
      data: {
        remain_quota: { increment: BigInt(quota) },
        used_quota: { decrement: BigInt(quota) },
        accessed_time: BigInt(Math.floor(Date.now() / 1000)),
      },
    });
    if (updated.count !== 1) throw new Error('task token quota ownership conflict');
  }

  private async refundSubscriptionReservationIn(tx: Prisma.TransactionClient, requestId: string): Promise<boolean> {
    const locked = await lockForUpdate(tx, this.database.mainSource.engine, 'subscription_pre_consume_records', 'request_id = ?', [requestId]);
    if (locked === 0) throw new Error('task subscription reservation not found');
    const record = await tx.subscriptionPreConsumeRecord.findUnique({ where: { request_id: requestId } });
    if (record === null) throw new Error('task subscription reservation not found');
    if (record.status === 'refunded') return false;
    const refundAmount = record.pre_consumed;
    if (refundAmount > 0n) {
      const lockedSubscription = await lockForUpdate(tx, this.database.mainSource.engine, 'user_subscriptions', 'id = ?', [record.user_subscription_id]);
      if (lockedSubscription === 0) throw new Error('task subscription not found');
      const subscription = await tx.userSubscription.findUnique({ where: { id: Number(record.user_subscription_id) } });
      if (subscription === null) throw new Error('task subscription not found');
      const used = subscription.amount_used > refundAmount ? subscription.amount_used - refundAmount : 0n;
      if (subscription.amount_total > 0n && used > subscription.amount_total) throw new Error('task subscription used quota exceeds total');
      await tx.userSubscription.update({ where: { id: Number(record.user_subscription_id) }, data: { amount_used: used } });
    }
    const remaining = record.pre_consumed - refundAmount;
    await tx.subscriptionPreConsumeRecord.update({
      where: { request_id: requestId },
      data: { pre_consumed: remaining, status: remaining === 0n ? 'refunded' : 'consumed', updated_at: BigInt(Math.floor(Date.now() / 1000)) },
    });
    return refundAmount > 0n;
  }

  private async adjustFundingIn(tx: Prisma.TransactionClient, userId: number, privateData: TaskBillingPrivateData, delta: number): Promise<void> {
    if (delta === 0) return;
    if (privateData.billing_source === 'subscription' && (privateData.subscription_id ?? 0) > 0) {
      const subscriptionId = privateData.subscription_id as number;
      const locked = await lockForUpdate(tx, this.database.mainSource.engine, 'user_subscriptions', 'id = ?', [subscriptionId]);
      if (locked === 0) throw new Error('task subscription not found');
      const subscription = await tx.userSubscription.findUnique({ where: { id: subscriptionId } });
      if (subscription === null) throw new Error('task subscription not found');
      const used = subscription.amount_used + BigInt(delta);
      const newUsed = used > 0n ? used : 0n;
      if (subscription.amount_total > 0n && newUsed > subscription.amount_total) {
        throw new Error('task subscription used quota exceeds total');
      }
      await tx.userSubscription.update({ where: { id: subscriptionId }, data: { amount_used: newUsed } });
      return;
    }
    if (delta > 0) {
      const updated = await tx.user.updateMany({
        where: { id: userId, deleted_at: null, status: USER_STATUS_ENABLED, quota: { gte: BigInt(delta) } },
        data: { quota: { decrement: BigInt(delta) } },
      });
      if (updated.count !== 1) throw new Error('task user quota is insufficient');
      return;
    }
    const quota = -delta;
    validateWalletQuota(quota);
    const updated = await tx.user.updateMany({
      where: { id: userId, quota: { lte: BigInt(MAX_WALLET_QUOTA - quota) } },
      data: { quota: { increment: BigInt(quota) } },
    });
    if (updated.count === 1) return;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (user === null) throw new Error('task user not found');
    throw new Error('wallet quota limit exceeded');
  }

  private async adjustTokenIn(tx: Prisma.TransactionClient, tokenId: number, delta: number): Promise<void> {
    if (tokenId <= 0 || delta === 0) return;
    const token = await tx.token.findFirst({
      where: { id: tokenId, deleted_at: null },
      select: { remain_quota: true, used_quota: true },
    });
    if (token === null) return;
    const appliedDelta = delta < 0
      ? -Number(token.used_quota < BigInt(-delta) ? token.used_quota : BigInt(-delta))
      : delta;
    if (appliedDelta === 0) return;
    const updated = await tx.token.updateMany({
      where: {
        id: tokenId,
        deleted_at: null,
        ...(appliedDelta > 0
          ? { remain_quota: { gte: BigInt(appliedDelta) } }
          : { used_quota: { gte: BigInt(-appliedDelta) } }),
      },
      data: {
        remain_quota: appliedDelta > 0
          ? { decrement: BigInt(appliedDelta) }
          : { increment: BigInt(-appliedDelta) },
        used_quota: appliedDelta > 0
          ? { increment: BigInt(appliedDelta) }
          : { decrement: BigInt(-appliedDelta) },
        accessed_time: BigInt(Math.floor(Date.now() / 1000)),
      },
    });
    if (updated.count !== 1) throw new Error('task token quota ownership conflict');
  }
}

export function taskPrivateData(value: unknown): TaskBillingPrivateData {
  return parseTaskPrivateData(value);
}

function settledTaskPrivateData(privateData: TaskPrivateData, actualQuota: number): TaskPrivateData {
  return {
    ...privateData,
    token_consumed_quota: privateData.token_unlimited_quota === true ? 0 : actualQuota,
    settlement_state: undefined,
    settlement_quota: undefined,
    settlement_reason: undefined,
    settlement_usage: undefined,
    settlement_clamps: undefined,
  };
}

function taskClampAudit(clamp: QuotaClamp): Record<string, unknown> {
  const audit = clampAuditMap(clamp) as Record<string, unknown>;
  if (!Number.isFinite(clamp.original)) audit['original'] = String(clamp.original);
  return audit;
}

function boundedSettlementUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (usage === undefined) return undefined;
  return boundedSettlementValue(usage, 0) as Record<string, unknown>;
}

function boundedSettlementValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.slice(0, 4096);
  if (depth >= 4 || typeof value !== 'object') return null;
  if (Array.isArray(value)) return value.slice(0, 64).map((item) => boundedSettlementValue(item, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key.length <= 256)
    .slice(0, 128)
    .map(([key, item]) => [key, boundedSettlementValue(item, depth + 1)]));
}

function settlementClamps(value: unknown): QuotaClamp[] {
  if (!Array.isArray(value)) return [];
  const result: QuotaClamp[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const clamp = item as Record<string, unknown>;
    const op = clamp['op'];
    const kind = clamp['kind'];
    const clamped = clamp['clamped'];
    if (typeof op !== 'string' || op.length === 0 || op.length > 64 ||
      typeof kind !== 'string' || !['overflow', 'underflow', 'nan'].includes(kind) ||
      typeof clamped !== 'number' || !Number.isSafeInteger(clamped) || clamped < MIN_QUOTA || clamped > MAX_QUOTA ||
      (kind === 'underflow' ? clamped >= 0 : clamped < 0)) continue;
    const rawOriginal = clamp['original'];
    const original = typeof rawOriginal === 'number' ? rawOriginal
      : typeof rawOriginal === 'string' && rawOriginal.trim() !== '' ? Number(rawOriginal)
        : Number.NaN;
    if (!Number.isFinite(original)) {
      if (!['NaN', 'Infinity', '-Infinity'].includes(String(rawOriginal))) continue;
    } else if (typeof rawOriginal === 'string' && String(original) !== rawOriginal) continue;
    result.push({ op, kind: kind as QuotaClamp['kind'], original, clamped });
  }
  return result;
}

export function taskModelName(task: TaskRecord): string {
  const context = taskPrivateData(task.private_data).billing_context;
  if (typeof context?.origin_model_name === 'string' && context.origin_model_name !== '') return context.origin_model_name;
  const properties = jsonObject(task.properties);
  const origin = properties['origin_model_name'];
  return typeof origin === 'string' ? origin : '';
}

export function settleTaskUsage(
  task: Pick<TaskRecord, 'task_id' | 'quota' | 'private_data'>,
  facts: Record<string, unknown> | null,
  compute: (snapshot: BillingSnapshot, facts: Record<string, unknown>) => {
    quota: number;
    matchedTier: string;
    facts: Record<string, unknown>;
    clamp: QuotaClamp | null;
  },
): TaskUsageSettlement {
  const snapshot = taskPrivateData(task.private_data).billing_context?.tiered_snapshot;
  if (snapshot === undefined || snapshot === null) {
    return { settled: false, quota: 0, clamp: null, snapshot: null, facts: null };
  }
  try {
    const result = compute(snapshot, facts ?? {});
    if (!Number.isSafeInteger(result.quota) || result.quota < 0) throw new Error('invalid task usage quota');
    return {
      settled: true,
      quota: result.quota,
      clamp: result.clamp,
      snapshot: { ...snapshot, estimatedTier: result.matchedTier, usageFacts: result.facts },
      facts: result.facts,
    };
  } catch (error) {
    sysLog(`task expression settlement failed, keeping pre-consumed quota: task_id=${task.task_id}, error=${errorText(error)}`);
    return {
      settled: true,
      quota: checkedQuota(task.quota),
      clamp: null,
      snapshot,
      facts: snapshot.usageFacts ?? null,
    };
  }
}

export function taskOtherRatioMultiplier(ratios: Record<string, number> | undefined): number {
  let multiplier = 1;
  for (const value of Object.values(ratios ?? {})) {
    if (typeof value === 'number' && value > 0 && Number.isFinite(value) && value !== 1) multiplier *= value;
  }
  return multiplier;
}

export function taskUsageSettlementReason(totalTokens: number, modelRatio: number, groupRatio: number, multiplier: number): Message {
  return newMessage('Recalculated from tokens: tokens {{tokens}}, model ratio {{model_ratio}}, group ratio {{group_ratio}}, other multiplier {{other_multiplier}}', {
    tokens: totalTokens,
    model_ratio: modelRatio.toFixed(2),
    group_ratio: groupRatio.toFixed(2),
    other_multiplier: multiplier.toFixed(4),
  });
}

function taskBillingOther(task: TaskRecord): TaskBillingLogOther {
  const privateData = taskPrivateData(task.private_data);
  const context = privateData.billing_context;
  const scopes: TaskBillingLogOther = { public: {}, admin: {}, root: {}, audit: {} };
  const output = scopes.public;
  setPublic(output, 'is_task', true);
  if (context !== undefined && context !== null) {
    setPublic(output, 'model_price', context.model_price ?? 0);
    if ((context.model_ratio ?? 0) > 0) setPublic(output, 'model_ratio', context.model_ratio);
    setPublic(output, 'group_ratio', context.group_ratio ?? 0);
    const ratios = validOtherRatios(context.other_ratios);
    for (const [key, value] of Object.entries(ratios)) {
      if (!setPublic(output, key, value)) sysError(`task billing other ratio key rejected: ${key}`);
    }
    const snapshot = context.tiered_snapshot;
    if (snapshot !== undefined && snapshot !== null) {
      setPublic(output, 'billing_mode', 'tiered_expr');
      setPublic(output, 'expr_b64', Buffer.from(snapshot.exprString, 'utf8').toString('base64'));
      setPublic(output, 'matched_tier', snapshot.estimatedTier);
      if (snapshot.usageFacts !== undefined && snapshot.usageFacts !== null && Object.keys(snapshot.usageFacts).length > 0) {
        setPublic(output, 'usage_facts', snapshot.usageFacts);
      }
      setTaskImageCount(output, snapshot.usageFacts?.['image_count']);
    } else {
      setTaskImageCount(output, ratios['image_count']);
    }
  }
  const properties = jsonObject(task.properties);
  const upstream = properties['upstream_model_name'];
  const origin = properties['origin_model_name'];
  if (typeof upstream === 'string' && upstream !== '' && upstream !== origin) {
    setPublic(output, 'is_model_mapped', true);
    setPublic(output, 'upstream_model_name', upstream);
  }
  if (task.task_id !== '') setPublic(output, 'task_id', task.task_id);
  if (privateData.result_discarded === true) setPublic(output, 'result_discarded', true);
  appendTaskPluginAudit(scopes, privateData.execution?.task_plugin);
  if (privateData.upstream_task_id) scopes.root['upstream_task_id'] = privateData.upstream_task_id;
  if (privateData.node_name) scopes.root['node_name'] = privateData.node_name;
  return scopes;
}

function appendTaskPluginAudit(scopes: TaskBillingLogOther, value: Record<string, unknown> | null | undefined): void {
  if (value === null || value === undefined) return;
  const key = typeof value['key'] === 'string' ? value['key'] : '';
  if (key === '') return;
  const name = typeof value['name'] === 'string' ? value['name'] : '';
  const version = typeof value['version'] === 'string' ? value['version'] : '';
  const admin: Record<string, unknown> = { key, name, version };
  const author = value['author'];
  if (author !== null && typeof author === 'object' && !Array.isArray(author)) {
    const record = author as Record<string, unknown>;
    const authorName = typeof record['name'] === 'string' ? record['name'] : '';
    if (authorName !== '') {
      const authorInfo: Record<string, unknown> = { name: authorName };
      const url = typeof record['url'] === 'string' ? record['url'] : '';
      if (url !== '') authorInfo['url'] = url;
      admin['author'] = authorInfo;
    }
  }
  scopes.admin['task_plugin'] = admin;
  scopes.root['task_plugin'] = {
    key,
    version,
    api_version: value['api_version'] ?? '',
    generation: value['generation'] ?? 0,
  };
}

function validOtherRatios(ratios: Record<string, number> | undefined): Record<string, number> {
  const valid: Record<string, number> = {};
  for (const [key, value] of Object.entries(ratios ?? {})) {
    if (typeof value === 'number' && value > 0 && Number.isFinite(value)) valid[key] = value;
  }
  return valid;
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function setPublic(output: Record<string, unknown>, key: string, value: unknown): boolean {
  if (key === '' || RESERVED_PUBLIC_KEYS.has(key)) return false;
  output[key] = value;
  return true;
}

function mergePublic(output: Record<string, unknown>, values: Record<string, unknown> | undefined): void {
  for (const [key, value] of Object.entries(values ?? {})) setPublic(output, key, value);
}

function mergeMap(target: Record<string, unknown>, values: Record<string, unknown> | undefined): void {
  for (const [key, value] of Object.entries(values ?? {})) {
    if (key !== '') target[key] = value;
  }
}

function setTaskImageCount(other: Record<string, unknown>, value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_IMAGE_N) return;
  other['image_count'] = quotaRound(value);
}

function checkedQuota(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid persisted task quota');
  return value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function billingPreference(setting: unknown): string {
  let parsed: unknown = setting;
  if (typeof setting === 'string') {
    try { parsed = unmarshal(setting); } catch { return 'subscription_first'; }
  }
  const value = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)['billing_source']
    : undefined;
  return value === 'subscription_only' || value === 'wallet_only' || value === 'wallet_first'
    ? value
    : 'subscription_first';
}

function isRelayError(error: unknown, code: string): boolean {
  return error instanceof RelayError && error.code === code;
}

async function resetTaskSubscription(
  tx: Prisma.TransactionClient,
  subscription: UserSubscription,
  plan: SubscriptionPlan,
  now: number,
): Promise<UserSubscription> {
  if (subscription.next_reset_time > 0 && subscription.next_reset_time > BigInt(now)) return subscription;
  const period = ['daily', 'weekly', 'monthly', 'custom'].includes(plan.quota_reset_period)
    ? plan.quota_reset_period
    : 'never';
  if (period === 'never') return subscription;
  const base = subscription.last_reset_time > 0n ? subscription.last_reset_time : subscription.start_time;
  const nextFrom = (value: bigint): bigint => {
    if (period === 'custom') return value + BigInt(plan.quota_reset_custom_seconds);
    const date = new Date(Number(value) * 1000);
    if (period === 'daily') date.setHours(0, 0, 0, 0);
    if (period === 'daily') date.setDate(date.getDate() + 1);
    if (period === 'weekly') {
      date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() + ((8 - date.getDay()) % 7 || 7));
    }
    if (period === 'monthly') {
      date.setHours(0, 0, 0, 0);
      date.setDate(1);
      date.setMonth(date.getMonth() + 1);
    }
    const next = BigInt(Math.floor(date.getTime() / 1000));
    return subscription.end_time > 0n && next > subscription.end_time ? 0n : next;
  };
  let advancedBase = base;
  let next = nextFrom(advancedBase);
  let due = false;
  while (next > 0n && next <= BigInt(now)) {
    advancedBase = next;
    next = nextFrom(advancedBase);
    due = true;
  }
  if (!due) {
    if (subscription.next_reset_time === 0n && next > 0n) {
      return tx.userSubscription.update({
        where: { id: subscription.id },
        data: { last_reset_time: advancedBase, next_reset_time: next },
      });
    }
    return subscription;
  }
  return tx.userSubscription.update({
    where: { id: subscription.id },
    data: { amount_used: 0n, last_reset_time: advancedBase, next_reset_time: next },
  });
}
