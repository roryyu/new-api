/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * Port of the read half of `model/usedata.go` and of `model/usedata_flow.go` —
 * the dashboard aggregates behind `/api/data`.
 *
 * These rows come from `quota_data`, which the gateway already buckets to the
 * hour when it writes them (`LogQuotaData` truncates `created_at` to a 3600
 * second step), so no date function runs in SQL and the same aggregate works
 * unchanged on SQLite, MySQL and PostgreSQL. Each query groups exactly the
 * columns Go selects and leaves the rest of the view at its Go zero value;
 * that difference is visible in the JSON, because `QuotaData` has no `omitempty`.
 */

import { Injectable } from '@nestjs/common';

import { ROLE_ADMIN_USER, ROLE_ROOT_USER } from '../common/constants';
import { DatabaseService } from '../db/database';

/** `model/usedata.go:13` `QuotaData` — every key always present, Go's field order. */
export interface QuotaDataView {
  id: number;
  user_id: number;
  username: string;
  model_name: string;
  created_at: number;
  use_group: string;
  token_id: number;
  channel_id: number;
  node_name: string;
  token_used: number;
  count: number;
  quota: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

/**
 * `model/usedata_flow.go:10` `FlowQuotaData`. Unlike `QuotaData` these fields do
 * carry `omitempty`, so a column the role's query never selected disappears from
 * the object instead of reading as a zero. `use_group` and `model_name` are the
 * two exceptions and stay present.
 */
export interface FlowQuotaDataView {
  user_id?: number;
  username?: string;
  node_name?: string;
  token_id?: number;
  token_name?: string;
  use_group: string;
  channel_id?: number;
  channel_name?: string;
  model_name: string;
  token_used: number;
  count: number;
  quota: number;
}

/** The seven sums every `quota_data` aggregate reads. */
const QUOTA_DATA_SUMS = {
  count: true,
  quota: true,
  token_used: true,
  cache_read_tokens: true,
  cache_creation_tokens: true,
} as const;

/** One grouped row: the grouped columns plus `_sum`, from any of the three engines. */
type QuotaDataRow = Record<string, unknown> & {
  _sum?: Partial<Record<keyof typeof QUOTA_DATA_SUMS, bigint | number | null>>;
};

@Injectable()
export class QuotaDataQueryService {
  constructor(private readonly database: DatabaseService) {}

  /**
   * `model/usedata.go:183` `GetAllQuotaDates` — model buckets, or one user's
   * model buckets once an administrator names a username.
   */
  async allQuotaDates(startTimestamp: number, endTimestamp: number, username: string): Promise<QuotaDataView[]> {
    if (username !== '') return this.quotaDatesGrouped(['user_id', 'username', 'model_name', 'created_at'], { ...rangeOf(startTimestamp, endTimestamp), username });
    // Go selects only `model_name` and `created_at` here, so every other column
    // of the struct keeps its zero value in the answer.
    return this.quotaDatesGrouped(['model_name', 'created_at'], rangeOf(startTimestamp, endTimestamp));
  }

  /** `model/usedata.go:173` `GetQuotaDataGroupByUser` — username buckets for the whole deployment. */
  async quotaDatesByUser(startTimestamp: number, endTimestamp: number): Promise<QuotaDataView[]> {
    return this.quotaDatesGrouped(['username', 'created_at'], rangeOf(startTimestamp, endTimestamp));
  }

  /** `model/usedata.go:162` `GetQuotaDataByUserId` — one account's own buckets. */
  async quotaDatesForUser(userId: number, startTimestamp: number, endTimestamp: number): Promise<QuotaDataView[]> {
    return this.quotaDatesGrouped(
      ['user_id', 'username', 'model_name', 'created_at'],
      { ...rangeOf(startTimestamp, endTimestamp), user_id: BigInt(userId) },
    );
  }

  /**
   * `model/usedata_flow.go:25` `GetFlowQuotaData` — who spent what, grouped at the
   * detail the caller's role may see: root gets nodes and tokens, an administrator
   * gets channels, and an account only ever gets its own token buckets.
   */
  async flowQuotaData(
    startTimestamp: number,
    endTimestamp: number,
    username: string,
    userId: number,
    role: number,
  ): Promise<FlowQuotaDataView[]> {
    const where: Record<string, unknown> = { ...rangeOf(startTimestamp, endTimestamp), use_group: { not: '' } };
    if (role >= ROLE_ADMIN_USER && username !== '') where['username'] = username;
    if (role < ROLE_ADMIN_USER) where['user_id'] = BigInt(userId);

    let by: readonly QuotaDataColumn[];
    if (role >= ROLE_ROOT_USER) {
      by = ['user_id', 'username', 'node_name', 'token_id', 'use_group', 'model_name', 'channel_id'];
    } else if (role >= ROLE_ADMIN_USER) {
      by = ['user_id', 'username', 'use_group', 'model_name', 'channel_id'];
    } else {
      by = ['token_id', 'use_group', 'model_name'];
    }
    const rows = await this.group(by, where, FLOW_ORDER);

    const items = rows.map((row) => flowQuotaView(row, by));
    if (role >= ROLE_ROOT_USER || role < ROLE_ADMIN_USER) await this.fillTokenNames(items);
    if (role >= ROLE_ADMIN_USER) await this.fillChannelNames(items);
    return items;
  }

  /** A `quota_data` bucket query: group, sum, then project onto Go's struct. */
  private async quotaDatesGrouped(by: readonly QuotaDataColumn[], where: Record<string, unknown>): Promise<QuotaDataView[]> {
    const rows = await this.group(by, where);
    return rows.map((row) => quotaDataView(row, by));
  }

  /** One `quota_data` aggregate; `rangeOf` keeps Go's always-applied time bounds. */
  private async group(
    by: readonly QuotaDataColumn[],
    where: Record<string, unknown>,
    orderBy: readonly Record<string, unknown>[] = [],
  ): Promise<QuotaDataRow[]> {
    const client = this.database.main.quotaData;
    const rows = await client.groupBy({
      by: [...by],
      where: where as never,
      _sum: { ...QUOTA_DATA_SUMS },
      ...(orderBy.length === 0 ? {} : { orderBy: orderBy as never }),
    } as never);
    return rows as unknown as QuotaDataRow[];
  }

  /** `model/usedata_flow.go:94` `fillFlowTokenNames` — a deleted token stays unnamed. */
  private async fillTokenNames(rows: FlowQuotaDataView[]): Promise<void> {
    const ids = [...new Set(rows.map((row) => row.token_id ?? 0).filter((id) => id !== 0))];
    if (ids.length === 0) return;
    // Go reads through the soft-delete scope, so a removed token resolves to no
    // name and the console shows its localized "deleted" label instead.
    const tokens = await this.database.main.token.findMany({
      where: { id: { in: ids }, deleted_at: null },
      select: { id: true, name: true },
    });
    const names = new Map(tokens.map((token) => [Number(token.id), token.name]));
    for (const row of rows) {
      const name = names.get(row.token_id ?? 0);
      if (name !== undefined && name !== '') row.token_name = name;
    }
  }

  /** `model/usedata_flow.go:132` `fillFlowChannelNames` — an unknown id still gets a label. */
  private async fillChannelNames(rows: FlowQuotaDataView[]): Promise<void> {
    const ids = [...new Set(rows.map((row) => row.channel_id ?? 0).filter((id) => id !== 0))];
    if (ids.length === 0) return;
    const channels = await this.database.main.channel.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    const names = new Map(channels.map((channel) => [Number(channel.id), channel.name]));
    for (const row of rows) {
      const channelId = row.channel_id ?? 0;
      const name = names.get(channelId);
      if (name !== undefined && name !== '') {
        row.channel_name = name;
        continue;
      }
      if (channelId > 0) row.channel_name = `channel-${channelId}`;
    }
  }
}

/** `model/usedata_flow.go` — every flow query orders by the summed quota. */
const FLOW_ORDER: readonly Record<string, unknown>[] = [{ _sum: { quota: 'desc' } }];

/** Go's `created_at >= ? and created_at <= ?`, applied even when a bound is zero. */
function rangeOf(startTimestamp: number, endTimestamp: number): Record<string, unknown> {
  return { created_at: { gte: BigInt(Math.trunc(startTimestamp)), lte: BigInt(Math.trunc(endTimestamp)) } };
}

/**
 * The view over the columns one query actually selected: `QuotaData` answers with
 * a zero for a column it did not read, `FlowQuotaData` leaves it out.
 */
const QUOTA_DATA_COLUMNS = ['user_id', 'username', 'model_name', 'created_at', 'use_group', 'token_id', 'channel_id', 'node_name'] as const;

/** `model/usedata.go` — a `quota_data` column a query may group by. */
type QuotaDataColumn = 'id' | (typeof QUOTA_DATA_COLUMNS)[number];

/**
 * The selected columns of `row` over the zero-valued rest of `QuotaData`, where
 * `by` is the group list that produced it.
 */
function quotaDataView(row: QuotaDataRow, by: readonly QuotaDataColumn[]): QuotaDataView {
  const selected = (column: QuotaDataColumn): boolean => by.includes(column);
  return {
    id: 0,
    user_id: selected('user_id') ? number(row['user_id']) : 0,
    username: selected('username') ? text(row['username']) : '',
    model_name: selected('model_name') ? text(row['model_name']) : '',
    created_at: number(row['created_at']),
    use_group: selected('use_group') ? text(row['use_group']) : '',
    token_id: selected('token_id') ? number(row['token_id']) : 0,
    channel_id: selected('channel_id') ? number(row['channel_id']) : 0,
    node_name: selected('node_name') ? text(row['node_name']) : '',
    token_used: sum(row, 'token_used'),
    count: sum(row, 'count'),
    quota: sum(row, 'quota'),
    cache_read_tokens: sum(row, 'cache_read_tokens'),
    cache_creation_tokens: sum(row, 'cache_creation_tokens'),
  };
}

/** The flow view, where a column `by` did not group is absent rather than zero. */
function flowQuotaView(row: QuotaDataRow, by: readonly QuotaDataColumn[]): FlowQuotaDataView {
  const view: FlowQuotaDataView = {
    use_group: text(row['use_group'] ?? ''),
    model_name: text(row['model_name'] ?? ''),
    token_used: sum(row, 'token_used'),
    count: sum(row, 'count'),
    quota: sum(row, 'quota'),
  };
  const optional = (column: QuotaDataColumn, key: keyof FlowQuotaDataView, empty: number | string): void => {
    if (!by.includes(column)) return;
    const value = typeof empty === 'number' ? number(row[column]) : text(row[column]);
    if (value !== empty) (view as unknown as Record<string, unknown>)[key] = value;
  };
  optional('user_id', 'user_id', 0);
  optional('username', 'username', '');
  optional('node_name', 'node_name', '');
  optional('token_id', 'token_id', 0);
  optional('channel_id', 'channel_id', 0);
  return view;
}

/** A grouped scalar column as the console's number or text. */
function number(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  return Number(value) || 0;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function sum(row: QuotaDataRow, field: keyof typeof QUOTA_DATA_SUMS): number {
  return number(row['_sum']?.[field] ?? 0);
}
