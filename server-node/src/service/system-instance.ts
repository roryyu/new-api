import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { statfsSync } from 'node:fs';
import { arch, cpus, freemem, hostname, loadavg, platform, totalmem } from 'node:os';

import { marshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { loadEnv, VERSION } from '../config/env';
import { DatabaseService } from '../db/database';
import { NodeSyncService } from './node-sync';

const REPORT_INTERVAL_MS = 30_000;

@Injectable()
export class SystemInstanceService implements OnModuleInit, OnModuleDestroy {
  private readonly env = loadEnv();
  private readonly startedAt = Math.floor(Date.now() / 1000);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
  ) {}

  onModuleInit(): void {
    void this.report();
    this.timer = setInterval(() => {
      void this.report();
    }, REPORT_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  async report(): Promise<void> {
    try {
      const now = Math.floor(Date.now() / 1000);
      const manuallyConfigured = (process.env['NODE_NAME'] ?? '') !== '';
      const memoryTotal = totalmem();
      const memoryFree = freemem();
      const cpuCount = Math.max(1, cpus().length);
      const storage = statfsSync(process.cwd(), { bigint: true });
      const storageTotal = storage.blocks * storage.bsize;
      const storageFree = storage.bfree * storage.bsize;
      const storageUsed = storageTotal - storageFree;
      const info = {
        schema_version: 1,
        node: {
          name: this.env.server.nodeName,
          source: manuallyConfigured ? 'manual' : 'hostname',
          manually_configured: manuallyConfigured,
          should_configure_manually: !manuallyConfigured,
        },
        role: { is_master: this.env.server.isMasterNode },
        runtime: {
          version: VERSION,
          goos: platform(),
          goarch: arch() === 'x64' ? 'amd64' : arch(),
          started_at: this.startedAt,
        },
        host: { hostname: hostname() },
        resources: {
          cpu: { usage_percent: Math.min(100, Math.max(0, loadavg()[0] / cpuCount * 100)) },
          memory: {
            usage_percent: memoryTotal === 0 ? 0 : (memoryTotal - memoryFree) / memoryTotal * 100,
          },
          storage: {
            total_bytes: Number(storageTotal),
            used_bytes: Number(storageUsed),
            free_bytes: Number(storageFree),
            used_percent: storageTotal === 0n ? 0 : Number(storageUsed) / Number(storageTotal) * 100,
          },
        },
        sync: this.nodeSync.topicStates(),
      };
      await this.database.main.systemInstance.upsert({
        where: { node_name: this.env.server.nodeName },
        create: {
          node_name: this.env.server.nodeName,
          info: marshal(info),
          started_at: BigInt(this.startedAt),
          last_seen_at: BigInt(now),
          created_at: BigInt(now),
          updated_at: BigInt(now),
        },
        update: {
          info: marshal(info),
          started_at: BigInt(this.startedAt),
          last_seen_at: BigInt(now),
          updated_at: BigInt(now),
        },
      });
    } catch (error) {
      sysError(`system instance report failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
