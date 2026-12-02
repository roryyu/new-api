import { Body, Controller, Delete, Get, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiError, apiErrorT, apiSuccess } from '../common/api-response';
import { AdminAuthGuard, RootAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { TaskPluginBindGuard } from '../middleware/permission.guard';
import { TaskPluginManagementService, taskPluginManagementError } from '../service/task-plugin-management';

@Controller('api/plugin/task')
@UseGuards(RootAuthGuard)
export class TaskPluginController {
  constructor(private readonly plugins: TaskPluginManagementService) {}

  @Get()
  async list(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.list()); }
    catch (error) { managementError(res, error); }
  }

  @Post()
  @Put()
  async upload(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.upload(body)); }
    catch (error) { managementError(res, error); }
  }

  @Get('runtime/status')
  async runtime(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.runtimeStatus()); }
    catch (error) { managementError(res, error); }
  }

  @Get('marketplace/sources')
  async marketplaceSources(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.marketplaceSources()); }
    catch (error) { managementError(res, error); }
  }

  @Put('marketplace/sources')
  async updateMarketplaceSources(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.updateMarketplaceSources(body)); }
    catch (error) { managementError(res, error); }
  }

  @Get(':key/icon')
  async icon(@Param('key') key: string, @Query('version') version: string | undefined, @Res() res: Response): Promise<void> {
    try {
      const icon = await this.plugins.icon(key, version ?? '');
      if (icon === null) {
        res.sendStatus(404);
        return;
      }
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      res.type(icon.mediaType).send(icon.data);
    } catch (error) {
      managementError(res, error);
    }
  }

  @Get(':key/versions')
  async versions(@Param('key') key: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.versions(key)); }
    catch (error) { managementError(res, error); }
  }

  @Post(':key/activate')
  async activate(@Param('key') key: string, @Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.activate(key, body)); }
    catch (error) { managementError(res, error); }
  }

  @Post(':key/status')
  async status(
    @Param('key') key: string,
    @Body() body: unknown,
    @Query('cascade') cascade: string | undefined,
    @Query('force') force: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.setStatus(key, body, cascade === 'true', force === 'true')); }
    catch (error) { managementError(res, error); }
  }

  @Post(':key/dryrun')
  async dryRun(@Param('key') key: string, @Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.dryRun(key, body)); }
    catch (error) { managementError(res, error); }
  }

  @Delete(':key/versions/:version')
  async deleteVersion(
    @Param('key') key: string,
    @Param('version') version: string,
    @Query('force') force: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.deleteVersion(key, version, force === 'true')); }
    catch (error) { managementError(res, error); }
  }

  @Get(':key')
  async detail(@Param('key') key: string, @Query('version') version: string | undefined, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.detail(key, version ?? '')); }
    catch (error) { managementError(res, error); }
  }
}

@Controller('api/task_plugin_options')
@UseGuards(AdminAuthGuard, TaskPluginBindGuard)
export class TaskPluginOptionsController {
  constructor(private readonly plugins: TaskPluginManagementService) {}

  @Get()
  async options(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try { apiSuccess(res, await this.plugins.options()); }
    catch (error) { managementError(res, error); }
  }
}

function managementError(res: Response, error: unknown): void {
  const mapped = taskPluginManagementError(error);
  if (mapped.unknownField !== undefined) {
    apiErrorT(res, 'Plugin metadata contains an unknown field "{{field}}". If this plugin was downloaded from the official marketplace, it may require a newer version of new-api. Try updating new-api and installing the plugin again.', { field: mapped.unknownField });
    return;
  }
  if (mapped.usage !== undefined) {
    res.status(200).json({ success: false, message: mapped.message, data: mapped.usage });
    return;
  }
  apiError(res, new Error(mapped.message));
}
