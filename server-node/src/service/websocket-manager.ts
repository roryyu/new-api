import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';

import { marshal, unmarshal } from '../common/json';
import { sysError, sysLog } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';

const DEFAULT_CLOSE_REASON = 'channel disabled or deleted';
const CLOSE_TOPIC = 'new-api:wsmanager:channel-close';

interface WebSocketEntry {
  id: number;
  channelId: number;
  kind: string;
  close: (reason: string) => void;
  closed: boolean;
}

interface CloseEvent {
  channel_ids: number[];
  reason: string;
  origin: string;
}

@Injectable()
export class WebSocketManagerService implements OnModuleInit, OnModuleDestroy {
  private readonly entries = new Map<number, Map<number, WebSocketEntry>>();
  private readonly origin = `${loadEnv().server.nodeName}-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  private nextId = 0;
  private publisher: Redis | null = null;
  private subscriber: Redis | null = null;
  private topic = '';

  constructor(@Optional() env?: ServerEnv) {
    const config = env ?? loadEnv();
    if (config.cache.redisConnString === '') return;
    const options = {
      lazyConnect: true,
      connectTimeout: 5000,
      commandTimeout: 2000,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: (times: number) => Math.min(times * 200, 5000),
    };
    this.publisher = new Redis(config.cache.redisConnString, options);
    this.publisher.on('error', (error: Error) => sysError(`Redis connection error: ${error.name}`));
  }

  async onModuleInit(): Promise<void> {
    if (this.publisher === null) return;
    try {
      await this.publisher.connect();
      await this.publisher.ping();
      this.subscriber = this.publisher.duplicate();
      this.subscriber.on('error', (error: Error) => sysError(`Redis connection error: ${error.name}`));
      await this.subscriber.connect();
      this.topic = `${CLOSE_TOPIC}:db:${this.publisher.options.db ?? 0}`;
      this.subscriber.on('message', (channel, payload) => {
        if (channel === this.topic) this.receive(payload);
      });
      await this.subscriber.subscribe(this.topic);
    } catch (error) {
      sysError(`websocket close broadcaster Redis unavailable: ${error instanceof Error ? error.name : 'unknown error'}`);
      this.subscriber?.disconnect();
      this.subscriber = null;
      this.publisher.disconnect();
      this.publisher = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.subscriber !== null) {
      try {
        await this.subscriber.quit();
      } catch {
        this.subscriber.disconnect();
      }
    }
    if (this.publisher !== null) {
      try {
        await this.publisher.quit();
      } catch {
        this.publisher.disconnect();
      }
    }
    this.subscriber = null;
    this.publisher = null;
  }

  register(channelId: number, kind: string, close: (reason: string) => void): () => void {
    if (!Number.isSafeInteger(channelId) || channelId <= 0 || kind === '') return () => {};
    const id = ++this.nextId;
    let channelEntries = this.entries.get(channelId);
    if (channelEntries === undefined) {
      channelEntries = new Map();
      this.entries.set(channelId, channelEntries);
    }
    channelEntries.set(id, { id, channelId, kind, close, closed: false });
    let unregistered = false;
    return () => {
      if (unregistered) return;
      unregistered = true;
      const current = this.entries.get(channelId);
      current?.delete(id);
      if (current?.size === 0) this.entries.delete(channelId);
    };
  }

  async closeChannelsAndBroadcast(channelIds: number[], reason = ''): Promise<number> {
    const ids = [...new Set(channelIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    const normalizedReason = reason === '' ? DEFAULT_CLOSE_REASON : reason;
    const closed = this.closeLocal(ids, normalizedReason);
    if (ids.length === 0 || this.publisher === null || this.publisher.status !== 'ready') return closed;
    try {
      await this.publisher.publish(this.topic, marshal({
        channel_ids: ids,
        reason: normalizedReason,
        origin: this.origin,
      } satisfies CloseEvent));
    } catch (error) {
      sysError(`failed to publish websocket close event: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
    return closed;
  }

  private receive(payload: string): void {
    let event: CloseEvent;
    try {
      const value = unmarshal(payload);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
      event = value as CloseEvent;
    } catch {
      sysError('failed to unmarshal websocket close event');
      return;
    }
    if (event.origin === this.origin || !Array.isArray(event.channel_ids)) return;
    const ids = event.channel_ids.filter((id) => Number.isSafeInteger(id) && id > 0);
    if (ids.length === 0) return;
    const reason = typeof event.reason === 'string' && event.reason !== '' ? event.reason : DEFAULT_CLOSE_REASON;
    this.closeLocal(ids, reason);
  }

  private closeLocal(channelIds: number[], reason: string): number {
    const entries = this.takeEntries(channelIds);
    const kinds: Record<string, number> = {};
    for (const entry of entries) {
      kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
      if (entry.closed) continue;
      entry.closed = true;
      try {
        entry.close(reason);
      } catch (error) {
        sysError(`failed to close channel websocket: channel_id=${entry.channelId}, error=${error instanceof Error ? error.name : 'unknown error'}`);
      }
    }
    if (entries.length > 0) {
      sysLog(`closed ${entries.length} active websocket connection(s), channels=${channelIds.join(',')}, kinds=${JSON.stringify(kinds)}, reason=${reason}`);
    }
    return entries.length;
  }

  private takeEntries(channelIds: number[]): WebSocketEntry[] {
    const entries: WebSocketEntry[] = [];
    for (const channelId of channelIds) {
      const channelEntries = this.entries.get(channelId);
      if (channelEntries === undefined) continue;
      entries.push(...channelEntries.values());
      this.entries.delete(channelId);
    }
    return entries;
  }
}
