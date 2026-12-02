/**
 * The daily check-in endpoints of `controller/checkin.go`, with the model layer
 * of `model/checkin.go` (`UserCheckin`, `GetUserCheckinStats`) inlined — they
 * exist only for this controller. The receipt row is `model/log.go:149`
 * `RecordLog(userId, LogTypeSystem, …)` with the shared log-database routing.
 *
 * `selfRoute.Use(DisableCache(), UserAuth())` from `router/api-router.go` is
 * applied by `PublicInfoModule`; the POST route adds `TurnstileCheck()` after
 * the user auth, as Go does.
 */

import { Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import type { Prisma } from '../../generated/sqlite';
import type { Request, Response } from 'express';

import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { DatabaseService } from '../db/database';
import { formatQuota } from '../logger/logger';
import { messageText, newMessage, type Message } from '../common/message';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { marshal } from '../common/json';
import { getCheckinSetting } from '../setting/operation-setting/checkin-setting';

const LOG_TYPE_SYSTEM = 4;

@Controller('api/user')
export class CheckinController {
  constructor(private readonly database: DatabaseService) {}

  /** `controller.GetCheckinStatus`. */
  @Get('checkin')
  async getCheckinStatus(@Query('month') monthParam: string | undefined, @Req() _req: Request, @Res() res: Response): Promise<void> {
    const setting = getCheckinSetting();
    if (!setting.enabled) {
      res.status(200).json({ success: false, message: 'Check-in feature is not enabled' });
      return;
    }
    const userId = Number(res.locals[CONTEXT_KEY_USER_ID] ?? 0);
    const month = monthParam !== undefined && monthParam !== '' ? monthParam : localMonth();
    try {
      const stats = await getUserCheckinStats(this.database, userId, month);
      res.status(200).json({
        success: true,
        data: {
          enabled: setting.enabled,
          min_quota: setting.minQuota,
          max_quota: setting.maxQuota,
          stats,
        },
      });
    } catch (error) {
      res.status(200).json({
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** `controller.DoCheckin`, behind `TurnstileCheck`. */
  @Post('checkin')
  async doCheckin(@Req() _req: Request, @Res() res: Response): Promise<void> {
    const setting = getCheckinSetting();
    if (!setting.enabled) {
      res.status(200).json({ success: false, message: 'Check-in feature is not enabled' });
      return;
    }
    const userId = Number(res.locals[CONTEXT_KEY_USER_ID] ?? 0);
    let checkin: { checkinDate: string; quotaAwarded: number };
    try {
      checkin = await userCheckin(this.database, setting, userId);
    } catch (error) {
      res.status(200).json({
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const message = newMessage('Daily check-in, received {{quota}}', {
      quota: formatQuota(checkin.quotaAwarded),
    });
    await writeCheckinLog(this.database, userId, message);
    res.status(200).json({
      success: true,
      message: messageText(newMessage('Check-in successful')),
      data: {
        quota_awarded: checkin.quotaAwarded,
        checkin_date: checkin.checkinDate,
      },
    });
  }
}

/** `model.UserCheckin` — the create plus quota increment of one check-in. */
async function userCheckin(
  database: DatabaseService,
  setting: { minQuota: number; maxQuota: number },
  userId: number,
): Promise<{ checkinDate: string; quotaAwarded: number }> {
  const now = new Date();
  const today = localDate(now);
  const hasChecked = await database.main.checkin.count({ where: { user_id: userId, checkin_date: today } });
  if (hasChecked > 0) {
    throw new Error('Already checked in today');
  }

  const quotaAwarded = setting.maxQuota > setting.minQuota
    ? setting.minQuota + Math.floor(Math.random() * (setting.maxQuota - setting.minQuota + 1))
    : setting.minQuota;

  const row = { user_id: userId, checkin_date: today, quota_awarded: quotaAwarded, created_at: currentSeconds() };
  // SQLite gets the same sequential write + manual rollback Go uses; the other
  // engines take the atomic transaction.
  if (database.mainSource.engine === 'sqlite') {
    try {
      await database.main.checkin.create({ data: row });
    } catch {
      throw new Error('Check-in failed, please try again later');
    }
    try {
      await database.main.user.update({ where: { id: userId }, data: { quota: { increment: BigInt(quotaAwarded) } } });
    } catch {
      await database.main.checkin.deleteMany({ where: { user_id: userId, checkin_date: today } });
      throw new Error('Check-in failed: quota update error');
    }
    return { checkinDate: today, quotaAwarded };
  }

  try {
    await database.main.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.checkin.create({ data: row });
      await tx.user.update({ where: { id: userId }, data: { quota: { increment: BigInt(quotaAwarded) } } });
    });
  } catch {
    throw new Error('Check-in failed, please try again later');
  }
  return { checkinDate: today, quotaAwarded };
}

/** `model.GetUserCheckinStats`. */
async function getUserCheckinStats(database: DatabaseService, userId: number, month: string): Promise<Record<string, unknown>> {
  const startDate = `${month}-01`;
  const endDate = `${month}-31`;
  const records = await database.main.checkin.findMany({
    where: { user_id: userId, checkin_date: { gte: startDate, lte: endDate } },
    orderBy: { checkin_date: 'desc' },
    select: { checkin_date: true, quota_awarded: true },
  });

  const today = localDate(new Date());
  let checkedInToday = false;
  try {
    checkedInToday = (await database.main.checkin.count({ where: { user_id: userId, checkin_date: today } })) > 0;
  } catch (error) {
    sysError(logText('checkin status count failed: %s', error instanceof Error ? error.name : 'unknown'));
  }

  const aggregate = await database.main.checkin.aggregate({
    where: { user_id: userId },
    _count: true,
    _sum: { quota_awarded: true },
  });

  return {
    total_quota: Number(aggregate._sum.quota_awarded ?? 0),
    total_checkins: Number(aggregate._count),
    checkin_count: records.length,
    checked_in_today: checkedInToday,
    records: records.map((record) => ({
      checkin_date: record.checkin_date,
      quota_awarded: Number(record.quota_awarded),
    })),
  };
}

/**
 * `model.RecordLog(userId, LogTypeSystem, …)` — the receipt row with the same
 * log-database routing the top-up record uses.
 */
async function writeCheckinLog(database: DatabaseService, userId: number, message: Message): Promise<void> {
  let username = '';
  try {
    const user = await database.main.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { username: true },
    });
    username = user?.username ?? '';
  } catch (error) {
    sysError(logText('failed to record log: %s', error instanceof Error ? error.message : String(error)));
    return;
  }
  const row = {
    user_id: BigInt(userId),
    created_at: currentSeconds(),
    type: BigInt(LOG_TYPE_SYSTEM),
    content: messageText(message),
    username,
    token_name: '',
    model_name: '',
    quota: 0n,
    prompt_tokens: 0n,
    completion_tokens: 0n,
    use_time: 0n,
    is_stream: false,
    channel_id: 0n,
    token_id: 0n,
    group: '',
    ip: '',
    request_id: '',
    upstream_request_id: '',
    other: marshal({ content_parts: [message] }),
  };
  try {
    if (database.clickHouseLog !== null) {
      await database.clickHouseLog.insert({
        table: 'logs',
        format: 'JSONEachRow',
        values: [{
          user_id: Number(row.user_id),
          created_at: Number(row.created_at),
          type: LOG_TYPE_SYSTEM,
          content: row.content,
          username,
          token_name: '',
          model_name: '',
          quota: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
          use_time: 0,
          is_stream: 0,
          channel_id: 0,
          token_id: 0,
          group: '',
          ip: '',
          request_id: '',
          upstream_request_id: '',
          other: { content_parts: [message] },
        }],
      });
    } else if (database.separateLogDatabase) {
      if (database.log === null) throw new Error('log database is unavailable');
      await database.log.log.create({ data: row });
    } else {
      await database.main.log.create({ data: row });
    }
  } catch (error) {
    sysError(logText('failed to record log: %s', error instanceof Error ? error.message : String(error)));
  }
}

function currentSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/** `time.Now().Format("2006-01")` — the server's local month. */
function localMonth(): string {
  const now = new Date();
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/** `time.Now().Format("2006-01-02")` — the server's local date. */
function localDate(now: Date): string {
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
