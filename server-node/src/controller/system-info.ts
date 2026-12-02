/**
 * Port of `controller/system_info.go`: instance registry reads and stale-node
 * cleanup, plus `service/node_sync.go:GetNodeSyncStatus` for the per-node
 * sync-topic report.
 */

import { Controller, Delete, Get, Param, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiSuccess, apiErrorMsg } from '../common/api-response';
import { unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { NodeSyncService } from '../service/node-sync';
import { RootAuthGuard } from '../middleware/dashboard-auth.guard';

/** `common.SystemInstanceStaleAfterSeconds`. */
const STALE_AFTER_SECONDS = 90;

function asObject(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** `model.decodeSystemInstanceInfo`. */
function decodeInstanceInfo(data: string): unknown {
  if (data === '') return null;
  try {
    return unmarshal(data);
  } catch {
    return data;
  }
}

function instanceResponse(row: { node_name: string; info: string; started_at: bigint; last_seen_at: bigint }, now: number) {
  const lastSeen = Number(row.last_seen_at);
  return {
    node_name: row.node_name,
    status: now - lastSeen > STALE_AFTER_SECONDS ? 'stale' : 'online',
    stale_after_seconds: STALE_AFTER_SECONDS,
    started_at: Number(row.started_at),
    last_seen_at: lastSeen,
    info: decodeInstanceInfo(row.info),
  };
}

/** One node's `sync` map from its heartbeat info, `{topic: {applied_at, revision, ...}}`. */
function instanceSyncStates(info: string): Record<string, unknown> {
  const decoded = decodeInstanceInfo(info);
  const sync = asObject(decoded)?.['sync'];
  return asObject(sync) ?? {};
}

function taskPayloadNode(payload: string | null): string {
  if (payload === null || payload === '') return '';
  try {
    const parsed = unmarshal(payload);
    const node = asObject(parsed)?.['node'];
    return typeof node === 'string' ? node : '';
  } catch {
    return '';
  }
}

/** `service.GetNodeSyncStatus`. */
async function buildNodeSyncStatus(database: DatabaseService, nodeSync: NodeSyncService): Promise<unknown> {
  const rows = await database.main.systemInstance.findMany({ orderBy: { last_seen_at: 'desc' } });
  const now = Math.floor(Date.now() / 1000);
  const states = rows.map((row) => instanceSyncStates(row.info));
  // Kept topics: this process's reloads, plus every topic an online node applied.
  const kept = new Set<string>(nodeSync.keptTopics());
  for (const [index, row] of rows.entries()) {
    if (now - Number(row.last_seen_at) <= STALE_AFTER_SECONDS) {
      for (const topic of Object.keys(states[index])) kept.add(topic);
    }
  }
  const topics = [...kept].sort();
  const topicItems: Record<string, unknown>[] = [];
  const revisions = new Map<string, number>();
  for (const topic of topics) {
    // `sync_<topic>` system tasks record each published revision.
    const latest = await database.main.systemTask.findFirst({
      where: { type: `sync_${topic}` },
      orderBy: { id: 'desc' },
    });
    const revision = latest === null ? 0 : Number(latest.id);
    revisions.set(topic, revision);
    topicItems.push({
      topic,
      revision,
      updated_at: latest === null ? 0 : Number(latest.created_at),
      updated_by: latest === null ? '' : taskPayloadNode(latest.payload),
    });
  }
  const nodes: Record<string, unknown>[] = [];
  for (const [index, row] of rows.entries()) {
    const nodeStates = states[index];
    const nodeTopics: Record<string, unknown> = {};
    for (const topic of topics) {
      const state = asObject(nodeStates[topic]) ?? {};
      const appliedAt = typeof state['applied_at'] === 'number' ? state['applied_at'] : 0;
      const revision = typeof state['revision'] === 'number' ? state['revision'] : 0;
      let synced: boolean;
      if (kept.has(topic)) {
        synced = appliedAt !== 0 && revision >= (revisions.get(topic) ?? 0);
      } else {
        // Nodes stopped reloading this topic; only report whether they applied it before.
        synced = Object.keys(nodeStates).length > 0;
      }
      nodeTopics[topic] = {
        synced,
        applied_at: appliedAt,
        error: typeof state['error'] === 'string' ? state['error'] : '',
        errors: asObject(state['errors']) ?? {},
      };
    }
    nodes.push({
      node_name: row.node_name,
      online: now - Number(row.last_seen_at) <= STALE_AFTER_SECONDS,
      topics: nodeTopics,
    });
  }
  nodes.sort((a, b) => {
    const aName = String(a['node_name']);
    const bName = String(b['node_name']);
    return aName < bName ? -1 : aName > bName ? 1 : 0;
  });
  return { topics: topicItems, nodes };
}

@Controller()
@UseGuards(RootAuthGuard)
export class SystemInfoController {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
  ) {}

  /** GET /api/system-info/instances — `controller.GetSystemInstances`. */
  @Get(['api/system-info/instances', 'api/system-info/instances/'])
  async getInstances(@Res() res: Response): Promise<void> {
    const rows = await this.database.main.systemInstance.findMany({ orderBy: { last_seen_at: 'desc' } });
    const now = Math.floor(Date.now() / 1000);
    res.status(200).json({ success: true, message: '', data: rows.map((row) => instanceResponse(row, now)) });
  }

  /** GET /api/system-info/sync — `controller.GetNodeSyncStatus`. */
  @Get('api/system-info/sync')
  async getNodeSyncStatus(@Res() res: Response): Promise<void> {
    apiSuccess(res, await buildNodeSyncStatus(this.database, this.nodeSync));
  }

  /** DELETE /api/system-info/stale-instances — `controller.DeleteStaleSystemInstance`. */
  @Delete('api/system-info/stale-instances')
  async deleteStaleInstances(@Res() res: Response): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.database.main.systemInstance.deleteMany({
      where: { last_seen_at: { lt: BigInt(now - STALE_AFTER_SECONDS) } },
    });
    apiSuccess(res, { deleted_count: Number(result.count) });
  }

  /** DELETE /api/system-info/instances/:node_name — `controller.DeleteSystemInstance`. */
  @Delete('api/system-info/instances/:node_name')
  async deleteInstance(@Param('node_name') nodeName: string, @Res() res: Response): Promise<void> {
    if (nodeName.trim() === '') {
      apiErrorMsg(res, 'node name is required');
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const result = await this.database.main.systemInstance.deleteMany({
      where: { node_name: nodeName, last_seen_at: { lt: BigInt(now - STALE_AFTER_SECONDS) } },
    });
    if (Number(result.count) === 0) {
      apiErrorMsg(res, 'instance is not stale or no longer exists');
      return;
    }
    apiSuccess(res, { deleted_count: Number(result.count) });
  }
}
