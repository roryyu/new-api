import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { marshal, unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { SystemTaskStore } from '../model/system-task';

export const SYNC_TOPIC_OPTIONS = 'options';
export const SYNC_TOPIC_CHANNELS = 'channels';
export const SYNC_TOPIC_AUTHZ = 'authz';
export const SYNC_TOPIC_PLUGINS = 'plugins';
export const SYNC_TOPIC_OAUTH_PROVIDERS = 'oauth_providers';
export const SYNC_TOPIC_MODELS = 'models';
export const SYNC_TOPIC_SUBSCRIPTION_PLANS = 'subscription_plans';

const SYNC_TASK_PREFIX = 'sync_';
const NODE_SYNC_INTERVAL_MS = 3000;
const SYSTEM_INSTANCE_STALE_SECONDS = 90;

export interface NodeSyncTopicState {
  revision: number;
  applied_at: number;
  error?: string;
  errors?: Record<string, string>;
}

interface AppliedSyncState {
  revision?: unknown;
  applied_at?: unknown;
  error?: unknown;
  errors?: unknown;
}

@Injectable()
export class NodeSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly database: DatabaseService;
  private readonly env = loadEnv();
  private readonly store: SystemTaskStore;
  private readonly reloads = new Map<string, () => Promise<void>>();
  private readonly states = new Map<string, NodeSyncTopicState>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private destroyed = false;

  constructor(database: DatabaseService) {
    this.database = database;
    this.store = new SystemTaskStore(database);
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.sync();
    }, NODE_SYNC_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  register(topic: string, reload: () => Promise<void>): void {
    if (topic === '') return;
    this.reloads.set(topic, reload);
    if (!this.states.has(topic)) this.states.set(topic, { revision: 0, applied_at: 0 });
  }

  /**
   * `service/node_sync.go` reads `nodeSync.reloads` to learn which topics this
   * process keeps; the sync-status endpoint answers per node against that set.
   */
  keptTopics(): string[] {
    return [...this.reloads.keys()];
  }

  async bump(topic: string): Promise<void> {
    try {
      await this.store.create(SYNC_TASK_PREFIX + topic, { node: this.env.server.nodeName }, null, false);
    } catch (error) {
      sysError(`failed to bump sync topic ${topic}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  setTopicErrors(topic: string, errors: Record<string, string>): void {
    const state = this.states.get(topic) ?? { revision: 0, applied_at: 0 };
    const copied = Object.fromEntries(Object.entries(errors));
    this.states.set(topic, { ...state, errors: Object.keys(copied).length === 0 ? undefined : copied });
  }

  topicStates(): Record<string, NodeSyncTopicState> {
    return Object.fromEntries([...this.states].map(([topic, state]) => [
      topic,
      { ...state, ...(state.errors === undefined ? {} : { errors: { ...state.errors } }) },
    ]));
  }

  async sync(): Promise<void> {
    if (this.running || this.destroyed) return;
    this.running = true;
    try {
      const topics = [...this.reloads.keys()].sort();
      if (topics.length === 0) return;
      const rows = await this.database.main.systemTask.groupBy({
        by: ['type'],
        where: { type: { in: topics.map((topic) => SYNC_TASK_PREFIX + topic) } },
        _max: { id: true },
      });
      const revisions = new Map(rows.map((row) => [row.type, row._max.id ?? 0]));
      for (const topic of topics) {
        const state = this.states.get(topic) ?? { revision: 0, applied_at: 0 };
        const revision = revisions.get(SYNC_TASK_PREFIX + topic) ?? 0;
        if (state.applied_at !== 0 && revision <= state.revision) continue;
        try {
          await this.reloads.get(topic)?.();
          this.states.set(topic, {
            ...state,
            revision,
            applied_at: Math.floor(Date.now() / 1000),
            error: undefined,
          });
        } catch (error) {
          const message = capSyncMessage(error instanceof Error ? error.message : String(error));
          this.states.set(topic, { ...state, error: message });
          if (state.error !== message) sysError(`failed to reload sync topic ${topic}: ${message}`);
        }
      }
      if (this.env.server.isMasterNode) await this.finishAppliedSyncTasks();
    } catch (error) {
      sysError(`failed to read sync topics: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async finishAppliedSyncTasks(): Promise<void> {
    const pending = await this.database.main.systemTask.findMany({
      where: { status: 'pending', type: { startsWith: SYNC_TASK_PREFIX } },
      distinct: ['type'],
      select: { type: true },
    });
    if (pending.length === 0) return;
    const instances = await this.database.main.systemInstance.findMany();
    const now = Math.floor(Date.now() / 1000);
    const online = instances.filter((instance) => now - Number(instance.last_seen_at) <= SYSTEM_INSTANCE_STALE_SECONDS);
    for (const item of pending) {
      const latest = await this.database.main.systemTask.findFirst({
        where: { type: item.type },
        orderBy: { id: 'desc' },
      });
      if (latest === null) continue;
      const topic = item.type.slice(SYNC_TASK_PREFIX.length);
      const revisions: number[] = [];
      const failures: string[] = [];
      for (const instance of online) {
        const sync = instanceSyncStates(instance.info)[topic];
        if (sync === undefined) continue;
        const revision = typeof sync.revision === 'number' && Number.isSafeInteger(sync.revision)
          ? Math.max(0, sync.revision)
          : 0;
        revisions.push(revision);
        if (typeof sync.error === 'string' && sync.error !== '' && revision < latest.id) {
          failures.push(`${instance.node_name}: ${sync.error}`);
        }
      }
      const total = revisions.length;
      const throughId = total > 0 ? Math.min(...revisions) : latest.id;
      if (throughId > 0) {
        await this.database.main.systemTask.updateMany({
          where: { type: item.type, status: 'pending', id: { lte: throughId } },
          data: {
            status: 'succeeded',
            state: marshal({ total, processed: total, progress: 100 }),
            error: '',
            updated_at: BigInt(now),
          },
        });
      }
      if (latest.status !== 'pending' || latest.id <= throughId) continue;
      const processed = revisions.filter((revision) => revision >= latest.id).length;
      const state = { total, processed, progress: total === 0 ? 100 : Math.floor(processed * 100 / total) };
      const error = failures.join('; ');
      if (latest.state === marshal(state) && latest.error === error) continue;
      await this.database.main.systemTask.updateMany({
        where: { id: latest.id, status: 'pending' },
        data: { state: marshal(state), error, updated_at: BigInt(now) },
      });
    }
  }
}

function instanceSyncStates(info: string): Record<string, AppliedSyncState> {
  try {
    const value = unmarshal(info);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    const sync = (value as Record<string, unknown>)['sync'];
    if (sync === null || typeof sync !== 'object' || Array.isArray(sync)) return {};
    return sync as Record<string, AppliedSyncState>;
  } catch {
    return {};
  }
}

function capSyncMessage(message: string): string {
  const runes = [...message];
  return runes.length <= 300 ? message : runes.slice(0, 300).join('');
}
