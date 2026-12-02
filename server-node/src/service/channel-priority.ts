import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

import type { Prisma } from '../../generated/sqlite';
import { marshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { lockForUpdate } from '../model/sql-lock';
import { NodeSyncService, SYNC_TOPIC_CHANNELS } from './node-sync';

const MAX_SORTABLE_PRIORITY = (1n << 53n) - 1n;

export interface ChannelPriorityItem {
  id: number;
  priority: number | null;
}

export interface ChannelPriorityChange {
  id: number;
  previous: number | null;
  priority: number | null;
}

export interface ChannelPriorityOrder {
  revision: string;
  items: ChannelPriorityItem[];
  changes: ChannelPriorityChange[];
}

export interface ChannelPriorityMove {
  revision: string;
  id: number;
  target_id: number;
  position: string;
  preview: boolean;
  restore?: ChannelPriorityChange[];
}

export class ChannelPriorityConflictError extends Error {
  constructor() {
    super('Channel priorities changed. Refresh and try again.');
    this.name = 'ChannelPriorityConflictError';
  }
}

export class ChannelPriorityInvalidError extends Error {
  constructor() {
    super('Invalid channel priority move');
    this.name = 'ChannelPriorityInvalidError';
  }
}

export class ChannelPriorityRangeError extends Error {
  constructor() {
    super('Channel priority is outside the sortable range');
    this.name = 'ChannelPriorityRangeError';
  }
}

@Injectable()
export class ChannelPriorityService {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
  ) {}

  async getOrder(): Promise<ChannelPriorityOrder> {
    const items = await this.readItems(this.database.main);
    return {
      revision: channelPriorityRevision(items),
      items,
      changes: [],
    };
  }

  async reorder(move: ChannelPriorityMove): Promise<ChannelPriorityOrder> {
    const result = await this.database.main.$transaction(async (tx) => {
      if (!move.preview) {
        await lockForUpdate(tx, this.database.mainSource.engine, 'channel', '1 = 1');
      }
      const items = await this.readItems(tx);
      if (move.revision === '' || move.revision !== channelPriorityRevision(items)) {
        throw new ChannelPriorityConflictError();
      }
      const changes = planChannelPriorityMove(items, move);
      const byID = new Map(items.map((item) => [item.id, item]));
      for (const change of changes) {
        const item = byID.get(change.id);
        if (item === undefined) throw new ChannelPriorityConflictError();
        item.priority = change.priority;
        if (move.preview) continue;
        const priority = change.priority === null ? null : BigInt(change.priority);
        await tx.channel.updateMany({
          where: { id: change.id },
          data: { priority },
        });
        await tx.ability.updateMany({
          where: { channel_id: change.id },
          data: { priority },
        });
      }
      return {
        revision: channelPriorityRevision(items),
        items,
        changes,
      };
    });
    if (!move.preview) {
      await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    }
    return result;
  }

  private async readItems(
    executor: Pick<Prisma.TransactionClient, 'channel'>,
  ): Promise<ChannelPriorityItem[]> {
    const rows = await executor.channel.findMany({
      select: { id: true, priority: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => ({
      id: row.id,
      priority: row.priority === null ? null : Number(row.priority),
    }));
  }
}

function channelPriorityRevision(items: readonly ChannelPriorityItem[]): string {
  return createHash('sha256').update(marshal(items)).digest('hex');
}

function planChannelPriorityMove(
  items: readonly ChannelPriorityItem[],
  move: ChannelPriorityMove,
): ChannelPriorityChange[] {
  const changes: ChannelPriorityChange[] = [];
  const byID = new Map<number, ChannelPriorityItem>();
  for (const item of items) {
    const value = priorityValue(item);
    if (value < -MAX_SORTABLE_PRIORITY || value > MAX_SORTABLE_PRIORITY) {
      throw new ChannelPriorityRangeError();
    }
    byID.set(item.id, item);
  }

  if (move.restore && move.restore.length > 0) {
    if (move.id !== 0 || move.target_id !== 0 || move.position !== '') {
      throw new ChannelPriorityInvalidError();
    }
    const seen = new Set<number>();
    for (const change of move.restore) {
      const item = byID.get(change.id);
      if (
        item === undefined ||
        seen.has(change.id) ||
        !isSortablePriority(change.priority)
      ) {
        throw new ChannelPriorityInvalidError();
      }
      if (!equalPriority(item.priority, change.previous)) {
        throw new ChannelPriorityConflictError();
      }
      seen.add(change.id);
      if (!equalPriority(item.priority, change.priority)) {
        changes.push({
          id: change.id,
          previous: change.previous,
          priority: change.priority,
        });
      }
    }
    return changes;
  }

  const item = byID.get(move.id);
  const target = byID.get(move.target_id);
  if (
    item === undefined ||
    target === undefined ||
    move.id === move.target_id ||
    (move.position !== 'before' && move.position !== 'after' && move.position !== 'same')
  ) {
    throw new ChannelPriorityInvalidError();
  }

  const values = new Map<number, bigint>();
  for (const entry of items) values.set(entry.id, priorityValue(entry));
  const itemValue = priorityValue(item);
  if (move.position === 'same') {
    values.set(item.id, priorityValue(target));
  } else {
    const counts = new Map<bigint, number>();
    for (const entry of items) {
      if (entry.id === item.id) continue;
      const value = priorityValue(entry);
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    const levels = [...counts.keys()].sort((left, right) => left > right ? -1 : left < right ? 1 : 0);
    let index = levels.indexOf(priorityValue(target));
    if (move.position === 'after') index += 1;

    let hi = MAX_SORTABLE_PRIORITY + 1n;
    let lo = -MAX_SORTABLE_PRIORITY - 1n;
    if (index > 0) hi = levels[index - 1];
    if (index < levels.length) lo = levels[index];

    if (itemValue < hi && itemValue > lo) return changes;
    if (hi - lo < 2n) {
      let up = index - 1;
      let down = index;
      let upCost = 0;
      let downCost = 0;
      while (up >= 0) {
        upCost += counts.get(levels[up]) ?? 0;
        if (
          (up === 0 && levels[up] < MAX_SORTABLE_PRIORITY) ||
          (up > 0 && levels[up - 1] - levels[up] > 1n)
        ) {
          break;
        }
        up -= 1;
      }
      while (down < levels.length) {
        downCost += counts.get(levels[down]) ?? 0;
        if (
          (down === levels.length - 1 && levels[down] > -MAX_SORTABLE_PRIORITY) ||
          (down + 1 < levels.length && levels[down] - levels[down + 1] > 1n)
        ) {
          break;
        }
        down += 1;
      }
      const canUp = up >= 0 && index > 0;
      const canDown = down < levels.length && index < levels.length;
      if (!canUp && !canDown) throw new ChannelPriorityRangeError();
      if (canUp && (!canDown || upCost < downCost)) {
        for (const [id, value] of values) {
          if (id !== item.id && value >= levels[index - 1] && value <= levels[up]) {
            values.set(id, value + 1n);
          }
        }
        hi += 1n;
      } else {
        for (const [id, value] of values) {
          if (id !== item.id && value <= levels[index] && value >= levels[down]) {
            values.set(id, value - 1n);
          }
        }
        lo -= 1n;
      }
    }

    let value = lo + (hi - lo) / 2n;
    if (index === 0) {
      const top = lo + 10n;
      value = top > MAX_SORTABLE_PRIORITY ? MAX_SORTABLE_PRIORITY : top;
    } else if (index === levels.length) {
      const bottom = hi - 10n;
      value = bottom < -MAX_SORTABLE_PRIORITY ? -MAX_SORTABLE_PRIORITY : bottom;
    }
    values.set(item.id, value);
  }

  for (const entry of items) {
    const value = values.get(entry.id);
    if (value === undefined || value === priorityValue(entry)) continue;
    changes.push({
      id: entry.id,
      previous: entry.priority,
      priority: Number(value),
    });
  }
  return changes;
}

function priorityValue(item: ChannelPriorityItem): bigint {
  return item.priority === null ? 0n : BigInt(item.priority);
}

function equalPriority(left: number | null, right: number | null): boolean {
  return left === right;
}

function isSortablePriority(value: number | null): boolean {
  return value === null || Number.isSafeInteger(value);
}
