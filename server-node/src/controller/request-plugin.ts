import { Body, Controller, Get, Post, Put, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiError, apiErrorStatus, apiSuccess } from '../common/api-response';
import { ROLE_ROOT_USER } from '../common/constants';
import { newMessage } from '../common/message';
import { AdminAuthGuard, RootAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { TaskPluginBindGuard } from '../middleware/permission.guard';
import { RequestPluginInputError, RequestPluginService } from '../service/request-plugin';

@Controller('api/request_plugin')
@UseGuards(AdminAuthGuard, TaskPluginBindGuard)
export class RequestPluginController {
  constructor(private readonly requestPlugins: RequestPluginService) {}

  @Get('instances')
  async list(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      apiSuccess(res, await this.requestPlugins.listInstances(res.locals['role'] >= ROLE_ROOT_USER));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Put('instances')
  @UseGuards(RootAuthGuard)
  async update(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    if (!record(body) || body['instances'] !== undefined && body['instances'] !== null && !Array.isArray(body['instances'])) {
      apiErrorStatus(res, 400, newMessage('Invalid parameters'));
      return;
    }
    try {
      apiSuccess(res, await this.requestPlugins.updateInstances(body['instances'] ?? []));
    } catch (error) {
      requestPluginError(res, error);
    }
  }

  @Post('dry_run')
  @UseGuards(RootAuthGuard)
  async dryRun(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    if (!record(body)) {
      apiErrorStatus(res, 400, newMessage('Invalid parameters'));
      return;
    }
    try {
      apiSuccess(res, await this.requestPlugins.dryRun({
        format: body['format'] as string,
        path: body['path'] as string | undefined,
        model: body['model'] as string,
        group: body['group'] as string | undefined,
        channel_id: body['channel_id'] as number | undefined,
        body: body['body'],
        reply: body['reply'] as string | null | undefined,
        instance: body['instance'],
        user: { id: res.locals['id'], username: res.locals['username'] },
      }));
    } catch (error) {
      requestPluginError(res, error);
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requestPluginError(res: Response, error: unknown): void {
  if (error instanceof RequestPluginInputError) {
    apiErrorStatus(res, 400, newMessage(error.message));
    return;
  }
  apiError(res, error instanceof Error ? error : new Error(String(error)));
}
