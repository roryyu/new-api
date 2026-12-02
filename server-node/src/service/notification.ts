import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import Redis from 'ioredis';

import { marshal, unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { ROLE_ADMIN_USER, ROLE_ROOT_USER, USER_STATUS_ENABLED } from '../common/constants';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { translate } from '../i18n';
import {
  MsgChannelNotifyDisabledContent,
  MsgChannelNotifyDisabledSubject,
  MsgChannelNotifyEnabledContent,
  MsgChannelNotifyEnabledSubject,
} from '../i18n/keys';
import { fillNotifyContent, newNotify, type Notify } from '../relaykit/dto/notify';
import { unmarshalUserSetting, UserNotifyMethod, type UserSetting } from '../relaykit/dto/user-settings';
import { EmailService } from './email';
import { protectedFetch } from './outbound-http';

interface NoticeRender {
  (language: string): { subject: string; content: string };
}

interface NoticeLimit {
  count: number;
  startedAt: number;
}

function goQueryEscape(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

@Injectable()
export class NotificationService implements OnModuleInit, OnModuleDestroy {
  private redis: Redis | null = null;
  private readonly memoryLimits = new Map<string, NoticeLimit>();
  private cleanup: NodeJS.Timeout | null = null;

  constructor(
    private readonly database: DatabaseService,
    private readonly email: EmailService,
    @Optional() private readonly env: ServerEnv = loadEnv(),
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.env.cache.redisConnString === '') return;
    this.redis = new Redis(this.env.cache.redisConnString, {
      lazyConnect: true,
      connectTimeout: 5000,
      commandTimeout: 2000,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: (times: number) => Math.min(times * 200, 5000),
    });
    this.redis.on('error', (error: Error) => sysError(`Redis connection error: ${error.name}`));
    try {
      await this.redis.connect();
      await this.redis.ping();
    } catch (error) {
      sysError(`notification rate-limit Redis unavailable: ${error instanceof Error ? error.name : 'unknown error'}`);
      this.redis.disconnect();
      this.redis = null;
    }
  }

  onModuleDestroy(): void {
    if (this.cleanup !== null) clearInterval(this.cleanup);
    this.cleanup = null;
    this.redis?.disconnect();
    this.redis = null;
  }

  async notifyChannelWatchers(type: string, render: NoticeRender): Promise<number> {
    return this.notifyAdmins(type, (role, setting) => setting.channelNotifyEnabled ?? role === ROLE_ROOT_USER, render);
  }

  async notifyUpstreamModelUpdateWatchers(render: NoticeRender): Promise<number> {
    return this.notifyAdmins('channel_update', (_role, setting) => setting.upstreamModelUpdateNotifyEnabled === true, render);
  }

  async notifyChannel(channelId: number, name: string, status: number, reason = ''): Promise<void> {
    const type = `channel_update_${channelId}_${status}`;
    await this.notifyChannelWatchers(type, (language) => {
      if (status === 3) {
        const values = { Name: name, Id: channelId, Reason: reason };
        return {
          subject: translate(language, MsgChannelNotifyDisabledSubject, values),
          content: translate(language, MsgChannelNotifyDisabledContent, values),
        };
      }
      const values = { Name: name, Id: channelId };
      return {
        subject: translate(language, MsgChannelNotifyEnabledSubject, values),
        content: translate(language, MsgChannelNotifyEnabledContent, values),
      };
    });
  }

  private async notifyAdmins(
    type: string,
    receives: (role: number, setting: UserSetting) => boolean,
    render: NoticeRender,
  ): Promise<number> {
    let users: Array<{ id: number; email: string; role: number; setting: string }>;
    try {
      users = await this.database.main.user.findMany({
        where: { status: USER_STATUS_ENABLED, role: { gte: ROLE_ADMIN_USER }, deleted_at: null },
        select: { id: true, email: true, role: true, setting: true },
      });
    } catch (error) {
      sysError(`failed to query administrators to notify: ${error instanceof Error ? error.name : 'unknown error'}`);
      return 0;
    }
    let sent = 0;
    for (const user of users) {
      let setting: UserSetting;
      try {
        setting = unmarshalUserSetting(unmarshal(user.setting));
      } catch {
        setting = { gotifyPriority: 0 };
      }
      if (!receives(user.role, setting)) continue;
      const { subject, content } = render(setting.language ?? '');
      try {
        await this.notifyUser(user.id, user.email, setting, newNotify(type, subject, content, []));
        sent += 1;
      } catch (error) {
        sysError(`failed to send notice ${type} to user ${user.id}: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
    return sent;
  }

  async notifyUser(userId: number, userEmail: string, setting: UserSetting, data: Notify): Promise<void> {
    const method = setting.notifyType ?? UserNotifyMethod.Email;
    if (!await this.checkLimit(userId, data.type)) throw new Error(`notification limit exceeded for user ${userId} with type ${method}`);
    const content = fillNotifyContent(data.content, data.values);
    switch (method) {
      case UserNotifyMethod.Email:
        const receiver = setting.notificationEmail || userEmail;
        if (receiver.trim() === '') return;
        await this.email.send(data.title, receiver, content);
        return;
      case UserNotifyMethod.Webhook: {
        if (!setting.webhookUrl) return;
        const payload = Buffer.from(marshal({
          type: data.type,
          title: data.title,
          content,
          ...(data.values.length === 0 ? {} : { values: data.values }),
          timestamp: Math.floor(Date.now() / 1000),
        }, true));
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (setting.webhookSecret) {
          headers['X-Webhook-Signature'] = createHmac('sha256', setting.webhookSecret).update(payload).digest('hex');
        }
        const response = await protectedFetch({
          method: 'POST',
          url: setting.webhookUrl,
          headers,
          body: payload,
        });
        if (response.status < 200 || response.status >= 300) throw new Error(`webhook request failed with status code: ${response.status}`);
        return;
      }
      case UserNotifyMethod.Bark: {
        if (!setting.barkUrl) return;
        const url = setting.barkUrl
          .split('{{title}}').join(goQueryEscape(data.title))
          .split('{{content}}').join(goQueryEscape(content));
        const response = await protectedFetch({
          method: 'GET',
          url,
          headers: { 'User-Agent': 'OneAPI-Bark-Notify/1.0' },
        });
        if (response.status < 200 || response.status >= 300) throw new Error(`bark request failed with status code: ${response.status}`);
        return;
      }
      case UserNotifyMethod.Gotify: {
        if (!setting.gotifyUrl || !setting.gotifyToken) return;
        const priority = setting.gotifyPriority < 0 || setting.gotifyPriority > 10 ? 5 : setting.gotifyPriority;
        const response = await protectedFetch({
          method: 'POST',
          url: `${setting.gotifyUrl.replace(/\/$/, '')}/message?token=${encodeURIComponent(setting.gotifyToken)}`,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'User-Agent': 'NewAPI-Gotify-Notify/1.0',
          },
          body: Buffer.from(marshal({ title: data.title, message: content, priority }, true)),
        });
        if (response.status < 200 || response.status >= 300) throw new Error(`gotify request failed with status code: ${response.status}`);
      }
    }
  }

  private async checkLimit(userId: number, type: string): Promise<boolean> {
    const maximum = this.env.quota.notifyLimitCount;
    const durationMs = this.env.quota.notificationLimitDurationMinute * 60_000;
    if (this.redis?.status === 'ready') {
      const key = `notify_limit:${userId}:${type}`;
      const count = await this.redis.eval(
        "local created = redis.call('SETNX', KEYS[1], 0); if created == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end; return redis.call('INCR', KEYS[1])",
        1,
        key,
        String(Math.max(1, Math.ceil(durationMs / 1000))),
      );
      if (typeof count !== 'number') throw new Error('failed to increment notification count');
      return count <= maximum;
    }
    const key = `${userId}:${type}`;
    const now = Date.now();
    let current = this.memoryLimits.get(key);
    if (current === undefined || now - current.startedAt >= durationMs) current = { count: 0, startedAt: now };
    current.count += 1;
    this.memoryLimits.set(key, current);
    this.cleanExpired(now, durationMs);
    return current.count <= maximum;
  }

  private cleanExpired(now: number, durationMs: number): void {
    for (const [key, current] of this.memoryLimits) {
      if (now - current.startedAt >= durationMs) this.memoryLimits.delete(key);
    }
    if (this.cleanup === null) this.cleanup = setInterval(() => this.cleanExpired(Date.now(), durationMs), 60 * 60_000);
    this.cleanup.unref();
  }
}
