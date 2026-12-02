import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiError, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import type { Message } from '../common/message';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { ChannelOperateGuard } from '../middleware/permission.guard';
import { SYSTEM_TASK_CHANNEL_BALANCE, systemTaskResponse } from '../model/system-task';
import { ChannelBalanceService } from '../service/channel-balance';
import { SystemTaskService } from '../service/system-task';

@Controller('api/channel')
@UseGuards(AdminAuthGuard, ChannelOperateGuard)
export class ChannelBalanceController {
  constructor(
    private readonly channelBalance: ChannelBalanceService,
    private readonly systemTask: SystemTaskService,
  ) {}

  @Get('update_balance/:id')
  async updateOne(@Param('id') id: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const channelId = Number(id);
    if (!/^[+-]?\d+$/.test(id) || !Number.isSafeInteger(channelId)) {
      apiError(res, new Error('invalid channel id'));
      return;
    }
    try {
      const result = await this.channelBalance.query(channelId);
      if (result.rawResponse !== undefined) {
        res.json({ success: true, message: '', raw_response: result.rawResponse });
        return;
      }
      res.json({ success: true, message: '', balance: result.balance, balance_detail: result.detail });
    } catch (error) {
      apiError(res, error as Error | Message);
    }
  }

  @Get('update_balance')
  async updateAll(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const result = await this.systemTask.enqueueChannelBalance();
      const data = { started: result.created, task_id: result.task.task_id, status: result.task.status };
      if (!result.created) {
        apiSuccessT(res, 'A balance update is already running', data);
        return;
      }
      apiSuccessT(res, 'Balance update started in the background', data);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error('failed to start balance update'));
    }
  }

  @Get('update_balance/task/:task_id')
  async task(@Param('task_id') taskId: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const task = await this.systemTask.get(taskId);
      if (task === null || task.type !== SYSTEM_TASK_CHANNEL_BALANCE) {
        apiErrorT(res, 'Balance update task not found');
        return;
      }
      const response = systemTaskResponse(task);
      apiSuccess(res, {
        task_id: response['task_id'],
        status: response['status'],
        state: response['state'],
        error: response['error'],
      });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error('failed to read balance update task'));
    }
  }
}
