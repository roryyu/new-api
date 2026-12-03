/**
 *the original implementation reads `runtime.MemStats` and the
 * disk-cache subsystem; the Node runtime has neither, so the response keeps the
 * The original implementation field layout with the substitutions noted inline.
 */

import { readdirSync, statSync, unlinkSync, statfsSync } from 'node:fs';
import { join } from 'node:path';

import { Controller, Delete, Get, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiError, apiErrorStatus, apiErrorMsg, apiSuccess, apiSuccessT } from '../common/api-response';
import { logDir } from '../common/constants';
import { logText } from '../common/log-text';
import { newMessage } from '../common/message';
import { sysLog } from '../common/sys-log';
import { isRunningInContainer } from '../common/system-info';
import { getCurrentLogPath } from '../logger/logger';
import { RootAuthGuard } from '../middleware/dashboard-auth.guard';

interface LogFileInfo {
  name: string;
  size: number;
  mod_time: string;
}

/** `controller.GetLogFiles`' filter: rotated `oneapi-*.log` files, newest first. */
function listLogFiles(): LogFileInfo[] {
  if (logDir.value === '') return [];
  const files: LogFileInfo[] = [];
  for (const entry of readdirSync(logDir.value, { withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.name.startsWith('oneapi-') || !entry.name.endsWith('.log')) continue;
    try {
      const info = statSync(join(logDir.value, entry.name));
      files.push({ name: entry.name, size: info.size, mod_time: info.mtime.toISOString() });
    } catch {
      // The file vanished between the directory read and the stat call.
    }
  }
  files.sort((a, b) => (a.name > b.name ? -1 : a.name < b.name ? 1 : 0));
  return files;
}

function activeResourcesCount(): number {
  const resources = (process as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo;
  return typeof resources === 'function' ? resources.call(process).length : 0;
}

@Controller()
@UseGuards(RootAuthGuard)
export class PerformanceController {
  /** GET /api/performance/stats. */
  @Get('api/performance/stats')
  getStats(@Res() res: Response): void {
    const memory = process.memoryUsage();
    let diskSpace = { total: 0, free: 0, used: 0, used_percent: 0 };
    try {
      const statfs = statfsSync(process.cwd(), { bigint: true });
      const total = statfs.blocks * statfs.bsize;
      const free = statfs.bfree * statfs.bsize;
      const used = total - free;
      diskSpace = {
        total: Number(total),
        free: Number(free),
        used: Number(used),
        used_percent: total === 0n ? 0 : Number((used * 10000n) / total) / 100,
      };
    } catch {
      // Keep zeros when the working filesystem cannot be stat'ed.
    }
    res.status(200).json({
      success: true,
      // runtime.MemStats → Node memory metrics; num_gc/num_goroutine are
      // approximated (0 / active libuv resources).
      data: {
        cache_stats: {
          active_disk_files: 0,
          current_disk_usage_bytes: 0,
          active_memory_buffers: 0,
          current_memory_usage_bytes: 0,
          disk_cache_hits: 0,
          memory_cache_hits: 0,
          disk_cache_max_bytes: 0,
          disk_cache_threshold_bytes: 0,
        },
        memory_stats: {
          alloc: memory.heapUsed,
          total_alloc: memory.heapTotal,
          sys: memory.rss,
          num_gc: 0,
          num_goroutine: activeResourcesCount(),
        },
        disk_cache_info: { path: '', exists: false, file_count: 0, total_size: 0 },
        disk_space_info: diskSpace,
        config: {
          disk_cache_enabled: false,
          disk_cache_threshold_mb: 0,
          disk_cache_max_size_mb: 0,
          disk_cache_path: '',
          is_running_in_container: isRunningInContainer(),
          monitor_enabled: false,
          monitor_cpu_threshold: 0,
          monitor_memory_threshold: 0,
          monitor_disk_threshold: 0,
        },
      },
    });
  }

  /** DELETE /api/performance/disk_cache — no disk cache exists on the Node runtime. */
  @Delete('api/performance/disk_cache')
  clearDiskCache(@Res() res: Response): void {
    apiSuccessT(res, 'Inactive disk cache cleared', null);
  }

  /** POST /api/performance/reset_stats — the counters above are not retained. */
  @Post('api/performance/reset_stats')
  resetStats(@Res() res: Response): void {
    apiSuccessT(res, 'Statistics reset', null);
  }

  /** POST /api/performance/gc. */
  @Post('api/performance/gc')
  forceGC(@Res() res: Response): void {
    const gc = (globalThis as { gc?: () => void }).gc;
    if (typeof gc === 'function') gc();
    apiSuccessT(res, 'GC executed', null);
  }

  /** GET /api/performance/logs. */
  @Get('api/performance/logs')
  getLogFiles(@Res() res: Response): void {
    if (logDir.value === '') {
      apiSuccess(res, { log_dir: '', enabled: false, file_count: 0, total_size: 0, files: null });
      return;
    }
    let files: LogFileInfo[];
    try {
      files = listLogFiles();
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let totalSize = 0;
    let oldest = Number.POSITIVE_INFINITY;
    let newest = Number.NEGATIVE_INFINITY;
    for (const file of files) {
      const modTime = Date.parse(file.mod_time);
      totalSize += file.size;
      if (modTime < oldest) oldest = modTime;
      if (modTime > newest) newest = modTime;
    }
    const response: Record<string, unknown> = {
      log_dir: logDir.value,
      enabled: true,
      file_count: files.length,
      total_size: totalSize,
      files,
    };
    if (files.length > 0) {
      response['oldest_time'] = new Date(oldest).toISOString();
      response['newest_time'] = new Date(newest).toISOString();
    }
    apiSuccess(res, response);
  }

  /** DELETE /api/performance/logs — `controller.CleanupLogFiles`. */
  @Delete('api/performance/logs')
  cleanupLogFiles(@Query() query: Record<string, unknown>, @Res() res: Response): void {
    const mode = typeof query['mode'] === 'string' ? query['mode'] : '';
    const valueStr = typeof query['value'] === 'string' ? query['value'] : '';
    if (mode !== 'by_count' && mode !== 'by_days') {
      apiErrorMsg(res, 'invalid mode, must be by_count or by_days');
      return;
    }
    const value = /^[-+]?\d+$/.test(valueStr) ? Number(valueStr) : NaN;
    if (!Number.isSafeInteger(value) || value < 1) {
      apiErrorMsg(res, 'invalid value, must be a positive integer');
      return;
    }
    if (logDir.value === '') {
      apiErrorMsg(res, 'log directory not configured');
      return;
    }
    let files: LogFileInfo[];
    try {
      files = listLogFiles();
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const activeLogPath = getCurrentLogPath();
    const toDelete: LogFileInfo[] = [];
    if (mode === 'by_count') {
      files.forEach((file, index) => {
        if (index < value) return;
        if (join(logDir.value, file.name) === activeLogPath) return;
        toDelete.push(file);
      });
    } else {
      // The original implementation adds calendar days; this port uses fixed 24-hour days.
      const cutoff = Date.now() - value * 24 * 60 * 60 * 1000;
      for (const file of files) {
        if (Date.parse(file.mod_time) >= cutoff) continue;
        if (join(logDir.value, file.name) === activeLogPath) continue;
        toDelete.push(file);
      }
    }
    let deletedCount = 0;
    let freedBytes = 0;
    const failedFiles: string[] = [];
    for (const file of toDelete) {
      try {
        unlinkSync(join(logDir.value, file.name));
        deletedCount++;
        freedBytes += file.size;
      } catch {
        failedFiles.push(file.name);
      }
    }
    const result = { deleted_count: deletedCount, freed_bytes: freedBytes, failed_files: failedFiles };
    if (failedFiles.length > 0) {
      apiErrorStatus(
        res,
        200,
        newMessage('Some files could not be deleted ({{failed}}/{{total}})', {
          failed: failedFiles.length,
          total: toDelete.length,
        }),
        { data: result },
      );
      return;
    }
    sysLog(
      logText(
        'log cleanup deleted %d files freed %d bytes mode=%s value=%d',
        deletedCount,
        freedBytes,
        mode,
        value,
      ),
    );
    res.status(200).json({ success: true, message: '', data: result });
  }
}
