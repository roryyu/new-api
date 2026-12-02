import { Body, Controller, Get, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { RootAuthGuard } from '../middleware/dashboard-auth.guard';
import { RatioSyncService } from '../service/ratio-sync';

/**
 * `controller/ratio_sync.go`'s two routes under the root-auth group of
 * `router/api-router.go`. Fetching only previews upstream prices; nothing here
 * writes settings.
 */
@Controller('api/ratio_sync')
@UseGuards(RootAuthGuard)
export class RatioSyncController {
  constructor(private readonly ratioSync: RatioSyncService) {}

  @Get('channels')
  async channels(@Res() res: Response): Promise<void> {
    await this.ratioSync.getSyncableChannels(res);
  }

  @Post('fetch')
  async fetchUpstreamRatios(@Body() body: unknown, @Res() res: Response): Promise<void> {
    await this.ratioSync.fetchUpstreamRatios(body, res);
  }
}
