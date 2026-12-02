import { Controller, Get, Param, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorStatus } from '../common/api-response';
import { newMessage } from '../common/message';
import { parseGoBool } from '../setting/config/config-manager';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { ChannelOperateGuard } from '../middleware/permission.guard';
import { getAuthIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import { ChannelTestService } from '../service/channel-test';
import { SystemTaskService } from '../service/system-task';

@Controller('api/channel')
@UseGuards(AdminAuthGuard, ChannelOperateGuard)
export class ChannelTestController {
  constructor(
    private readonly channelTest: ChannelTestService,
    private readonly systemTask: SystemTaskService,
  ) {}

  @Get('test')
  async testAll(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const result = await this.systemTask.enqueueChannelTest();
      if (!result.created) {
        apiErrorStatus(res, 409, newMessage('A channel test task is already running or queued. Cannot start this manual task'), {
          data: {
            task_id: result.task.task_id,
            status: result.task.status,
            type: result.task.type,
          },
        });
        return;
      }
      res.status(200).json({
        success: true,
        message: '',
        data: { task_id: result.task.task_id, status: result.task.status },
      });
    } catch (error) {
      apiErrorStatus(res, 200, error instanceof Error ? error : new Error('failed to start channel test task'));
    }
  }

  @Get('test/:id')
  async testOne(
    @Param('id') id: string,
    @Query('model') model: unknown,
    @Query('endpoint_type') endpointType: unknown,
    @Query('stream') stream: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    setAuthNoStore(res);
    const channelId = Number(id);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      apiErrorStatus(res, 200, new Error('invalid channel id'));
      return;
    }
    const identity = getAuthIdentity(res);
    if (!identity) {
      apiErrorStatus(res, 401, newMessage('Unauthorized, not logged in and no access token provided'));
      return;
    }
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      const result = await this.channelTest.test(
        channelId,
        identity.userId,
        queryString(model),
        queryString(endpointType),
        parseGoBool(queryString(stream)) ?? false,
        controller.signal,
      );
      res.status(200).json(result);
    } catch (error) {
      apiErrorStatus(res, 200, error instanceof Error ? error : new Error('channel test failed'));
    } finally {
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
    }
  }
}

function queryString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
