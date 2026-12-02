import { Controller, Delete, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorStatus, apiSuccess } from '../common/api-response';
import { newMessage } from '../common/message';
import { RootAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { systemTaskResponse } from '../model/system-task';
import { SystemTaskService, type SystemTaskFilter } from '../service/system-task';

@Controller('api/system-task')
@UseGuards(RootAuthGuard)
export class SystemTaskController {
  constructor(private readonly systemTask: SystemTaskService) {}

  @Post('log-cleanup')
  async createLogCleanup(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const targetTimestamp = parseTargetTimestamp(req.query['target_timestamp']);
    if (targetTimestamp === 0) {
      res.status(200).json({ success: false, message: 'target timestamp is required' });
      return;
    }
    try {
      const task = await this.systemTask.startLogCleanup(targetTimestamp);
      apiSuccess(res, systemTaskResponse(task));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  @Get('current')
  async current(@Query('type') type: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const taskType = queryString(type);
    if (taskType === '') {
      res.status(200).json({ success: false, message: 'type is required' });
      return;
    }
    try {
      const task = await this.systemTask.current(taskType);
      apiSuccess(res, task === null ? null : systemTaskResponse(task));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  @Get('list')
  async list(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const filter = parseFilter(req.query);
    if (filter === null) {
      apiErrorStatus(res, 400, newMessage('invalid system task filters'));
      return;
    }
    const offset = parseInteger(req.query['offset'], 0);
    const limit = parseInteger(req.query['limit'], 0);
    if (offset === null || offset < 0 || limit === null) {
      apiErrorStatus(res, 400, newMessage('invalid system task filters'));
      return;
    }
    try {
      const result = await this.systemTask.list(filter, offset, limit);
      res.status(200).json({
        success: true,
        message: '',
        data: result.tasks.map(systemTaskResponse),
        total: result.total,
      });
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  @Delete('history')
  async deleteHistory(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const filter = parseFilter(req.query);
    if (filter === null) {
      apiErrorStatus(res, 400, newMessage('invalid system task filters'));
      return;
    }
    try {
      const deleted = await this.systemTask.deleteHistory(filter);
      apiSuccess(res, { deleted_count: deleted });
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  @Get(':task_id')
  async get(@Param('task_id') taskId: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    if (taskId === '') {
      res.status(200).json({ success: false, message: 'task id is required' });
      return;
    }
    try {
      const task = await this.systemTask.get(taskId);
      if (task === null) {
        apiErrorStatus(res, 404, newMessage('task not found'));
        return;
      }
      apiSuccess(res, systemTaskResponse(task));
    } catch (error) {
      apiError(res, asError(error));
    }
  }
}

function parseFilter(query: Request['query']): SystemTaskFilter | null {
  const scope = queryString(query['scope']);
  const type = queryString(query['type']);
  const status = queryString(query['status']);
  if (scope !== '' && scope !== 'active' && scope !== 'history') return null;
  if (type.length > 64) return null;
  if (status !== '' && status !== 'pending' && status !== 'running' && status !== 'succeeded' && status !== 'failed') return null;
  return { scope, type, status };
}

function parseInteger(value: unknown, fallback: number): number | null {
  const text = queryString(value);
  if (text === '') return fallback;
  if (!/^-?\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function queryString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseTargetTimestamp(value: unknown): number {
  const text = queryString(value);
  if (!/^[+-]?\d+$/.test(text)) return 0;
  const parsed = BigInt(text);
  if (parsed < -(2n ** 63n)) return Number.MIN_SAFE_INTEGER;
  if (parsed >= 2n ** 63n) return Number.MAX_SAFE_INTEGER;
  const asNumber = Number(parsed);
  return Number.isSafeInteger(asNumber) ? asNumber : parsed > 0 ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('system task operation failed');
}
