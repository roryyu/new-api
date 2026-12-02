import { Body, Controller, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorStatus, apiSuccess } from '../common/api-response';
import { newMessage } from '../common/message';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { getAuthIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import { ChannelOperateGuard, ChannelWriteGuard } from '../middleware/permission.guard';
import { AuditLogService } from '../service/audit-log';
import { ChannelUpstreamUpdateService } from '../service/channel-upstream-update';
import { SystemTaskService } from '../service/system-task';

interface UpstreamUpdateBody {
  id?: unknown;
  add_models?: unknown;
  ignore_models?: unknown;
  remove_models?: unknown;
}

@Controller('api/channel/upstream_updates')
@UseGuards(AdminAuthGuard)
export class ChannelUpstreamUpdateController {
  constructor(
    private readonly upstreamUpdates: ChannelUpstreamUpdateService,
    private readonly systemTask: SystemTaskService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Post('detect')
  @UseGuards(ChannelOperateGuard)
  async detect(@Body() body: UpstreamUpdateBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = bodyId(body);
    if (id === null) {
      apiError(res, new Error('invalid channel id'));
      return;
    }
    const controller = requestAbort(req, res);
    try {
      apiSuccess(res, await this.upstreamUpdates.detect(id, controller.signal));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error('failed to detect upstream model updates'));
    } finally {
      controller.dispose();
    }
  }

  @Post('apply')
  @UseGuards(ChannelWriteGuard)
  async apply(@Body() body: UpstreamUpdateBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = bodyId(body);
    if (id === null) {
      apiError(res, new Error('invalid channel id'));
      return;
    }
    try {
      const result = await this.upstreamUpdates.apply(
        id,
        stringList(body.add_models),
        stringList(body.ignore_models),
        stringList(body.remove_models),
      );
      const identity = getAuthIdentity(res);
      if (identity) {
        await this.auditLog.recordManageAudit(req, res, identity.userId, 0, 'channel.upstream_apply', { id });
      }
      apiSuccess(res, result);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error('failed to apply upstream model updates'));
    }
  }

  @Post('apply_all')
  @UseGuards(ChannelWriteGuard)
  async applyAll(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const result = await this.upstreamUpdates.applyAll();
      const identity = getAuthIdentity(res);
      if (identity) {
        await this.auditLog.recordManageAudit(req, res, identity.userId, 0, 'channel.upstream_apply_all', {
          count: result.processed_channels,
        });
      }
      apiSuccess(res, result);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error('failed to apply upstream model updates'));
    }
  }

  @Post('detect_all')
  @UseGuards(ChannelOperateGuard)
  async detectAll(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const result = await this.systemTask.enqueueModelUpdate();
      if (!result.created) {
        apiErrorStatus(res, 409, newMessage('A model update task is already running or queued. Cannot start this manual task'), {
          data: {
            task_id: result.task.task_id,
            status: result.task.status,
            type: result.task.type,
          },
        });
        return;
      }
      const identity = getAuthIdentity(res);
      if (identity) {
        await this.auditLog.recordManageAudit(req, res, identity.userId, 0, 'channel.upstream_detect_all', {
          task_id: result.task.task_id,
        });
      }
      apiSuccess(res, { task_id: result.task.task_id, status: result.task.status });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error('failed to start model update task'));
    }
  }
}

function bodyId(body: UpstreamUpdateBody): number | null {
  if (body === null || typeof body !== 'object') return null;
  const id = body.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  return id;
}

function stringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('invalid model list');
  }
  return value;
}

function requestAbort(req: Request, res: Response): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  req.once('aborted', abort);
  res.once('close', abort);
  return {
    signal: controller.signal,
    dispose: () => {
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
    },
  };
}
