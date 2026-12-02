import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorStatus, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { CHANNEL_STATUS_ENABLED, CHANNEL_STATUS_MANUALLY_DISABLED } from '../common/constants';
import { unmarshal } from '../common/json';
import { newMessage, type Message } from '../common/message';
import { CONTEXT_KEY_LANGUAGE, CONTEXT_KEY_USER_SETTING } from '../constant/context';
import { statedLang } from '../i18n';
import { getAuthIdentity } from '../middleware/dashboard-auth';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { ChannelOperateGuard, ChannelReadGuard, ChannelSensitiveWriteGuard, ChannelWriteGuard } from '../middleware/permission.guard';
import { staticModelList } from '../model/relay-model-catalog';
import { AuditLogService } from '../service/audit-log';
import { AuthorizationService, CHANNEL_SENSITIVE_WRITE, type Permission } from '../service/authorization';
import {
  ChannelManagementService,
  type ChannelCreateInput,
  type ChannelPermissionCheck,
  type ChannelQuery,
  type ChannelTagInput,
  type MultiKeyInput,
} from '../service/channel-management';
import {
  ChannelPriorityConflictError,
  ChannelPriorityInvalidError,
  ChannelPriorityRangeError,
  ChannelPriorityService,
  type ChannelPriorityMove,
} from '../service/channel-priority';

interface ChannelStatusBody {
  ids?: unknown;
  status?: unknown;
}

interface ChannelBatchBody {
  ids?: unknown;
  tag?: unknown;
}

@Controller('api/channel')
@UseGuards(AdminAuthGuard)
export class ChannelController {
  constructor(
    private readonly channels: ChannelManagementService,
    private readonly priority: ChannelPriorityService,
    private readonly authorization: AuthorizationService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get('priority/order')
  @UseGuards(ChannelReadGuard)
  async priorityOrder(@Res() res: Response): Promise<void> {
    try {
      res.status(200).json({ success: true, data: await this.priority.getOrder() });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('priority/reorder')
  @UseGuards(ChannelWriteGuard)
  async reorderPriority(@Body() body: unknown, @Res() res: Response): Promise<void> {
    if (!record(body) || !validPriorityMove(body)) {
      apiErrorT(res, 'Invalid channel priority move');
      return;
    }
    try {
      res.status(200).json({ success: true, data: await this.priority.reorder(body as unknown as ChannelPriorityMove) });
    } catch (error) {
      if (error instanceof ChannelPriorityConflictError || error instanceof ChannelPriorityInvalidError || error instanceof ChannelPriorityRangeError) {
        apiErrorT(res, error.message);
        return;
      }
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Get('/')
  @UseGuards(ChannelReadGuard)
  async list(@Query() query: ChannelQuery, @Res() res: Response): Promise<void> {
    try {
      apiSuccess(res, await this.channels.list(query));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Get('search')
  @UseGuards(ChannelReadGuard)
  async search(@Query() query: ChannelQuery, @Res() res: Response): Promise<void> {
    try {
      apiSuccess(res, await this.channels.search(query));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Get('models')
  @UseGuards(ChannelReadGuard)
  async models(@Res() res: Response): Promise<void> {
    res.status(200).json({ success: true, data: staticModelList() });
  }

  @Get('default_base_urls')
  @UseGuards(ChannelReadGuard)
  async defaultBaseUrls(@Res() res: Response): Promise<void> {
    apiSuccess(res, this.channels.defaultBaseUrls());
  }

  @Get('models_enabled')
  @UseGuards(ChannelReadGuard)
  async enabledModels(@Res() res: Response): Promise<void> {
    try {
      res.status(200).json({ success: true, data: await this.channels.enabledModels() });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Get('ops')
  @UseGuards(ChannelReadGuard)
  async ops(@Query('auto_ban') autoBan: string | undefined, @Res() res: Response): Promise<void> {
    try {
      apiSuccess(res, await this.channels.ops(autoBan));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Get('tag/models')
  @UseGuards(ChannelReadGuard)
  async tagModels(@Query('tag') tag: string | undefined, @Res() res: Response): Promise<void> {
    if (tag === undefined || tag === '') {
      apiErrorStatus(res, 400, newMessage('Tag cannot be empty'));
      return;
    }
    try {
      apiSuccess(res, await this.channels.tagModels(tag));
    } catch (error) {
      apiErrorStatus(res, 500, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('/')
  @UseGuards(ChannelSensitiveWriteGuard)
  async create(@Body() body: ChannelCreateInput, @Req() req: Request, @Res() res: Response): Promise<void> {
    if (!record(body)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const controller = requestAbort(req, res);
    try {
      const result = await this.channels.create(body, this.can(res), controller.signal, this.statedLang(req, res));
      const { base_url_source, ...data } = result;
      await this.audit(req, res, 'channel.create', {
        name: record(body.channel) && typeof body.channel['name'] === 'string' ? body.channel['name'] : '',
        type: record(body.channel) && typeof body.channel['type'] === 'number' ? body.channel['type'] : 0,
        count: Array.isArray(data['ids']) ? data['ids'].length : 0,
        ...(base_url_source === undefined ? {} : { base_url_source }),
      });
      apiSuccess(res, data);
    } catch (error) {
      apiError(res, isMessage(error) ? error : new Error(String(error)));
    } finally {
      controller.dispose();
    }
  }

  @Put('/')
  @UseGuards(ChannelWriteGuard)
  async update(@Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    const controller = requestAbort(req, res);
    try {
      const result = await this.channels.update(body, this.can(res), controller.signal, this.statedLang(req, res));
      const { changed_fields, base_url_source, ...data } = result;
      await this.audit(req, res, 'channel.update', {
        id: data['id'],
        name: data['name'],
        changed_fields,
        ...(base_url_source === undefined ? {} : { base_url_source }),
      });
      apiSuccess(res, data);
    } catch (error) {
      apiError(res, isMessage(error) ? error : new Error(String(error)));
    } finally {
      controller.dispose();
    }
  }

  @Get(':id')
  @UseGuards(ChannelReadGuard)
  async get(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const channelId = parseId(id);
    if (channelId === null) {
      apiError(res, new Error('invalid id'));
      return;
    }
    try {
      apiSuccess(res, await this.channels.get(channelId));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post(':id/key')
  async key(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const channelId = parseId(id);
    if (channelId === null || channelId <= 0) {
      apiErrorT(res, 'Invalid channel ID');
      return;
    }
    try {
      const { key, name } = await this.channels.key(channelId);
      await this.audit(req, res, 'channel.key_view', { id: channelId, name });
      apiSuccessT(res, 'Fetched successfully', { key });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('status/batch')
  @UseGuards(ChannelOperateGuard)
  async statusBatch(@Body() body: ChannelStatusBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    const ids = batchIds(body);
    const status = body?.status;
    if (ids === null || !manageable(status)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const result = await this.channels.setStatusBatch(ids, status);
      await this.audit(req, res, 'channel.status_update_batch', { count: result.count, total: ids.length, status });
      apiSuccess(res, result.count);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post(':id/status')
  @UseGuards(ChannelOperateGuard)
  async status(@Param('id') id: string, @Body() body: ChannelStatusBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    const channelId = parseId(id);
    if (channelId === null || !manageable(body?.status)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const changed = await this.channels.setStatus(channelId, body.status as number);
      await this.audit(req, res, 'channel.status_update', { id: channelId, status: body.status, changed });
      apiSuccess(res, changed);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('tag/disabled')
  @UseGuards(ChannelOperateGuard)
  async disableTag(@Body() body: ChannelTagInput, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.tagStatus(body, false, req, res);
  }

  @Post('tag/enabled')
  @UseGuards(ChannelOperateGuard)
  async enableTag(@Body() body: ChannelTagInput, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.tagStatus(body, true, req, res);
  }

  @Put('tag')
  @UseGuards(ChannelWriteGuard)
  async editTag(@Body() body: ChannelTagInput, @Req() req: Request, @Res() res: Response): Promise<void> {
    if (!record(body) || typeof body.tag !== 'string' || body.tag === '') {
      apiErrorT(res, 'Tag cannot be empty');
      return;
    }
    if ((body.param_override !== undefined && body.param_override !== null ||
      body.header_override !== undefined && body.header_override !== null) && !this.can(res)(CHANNEL_SENSITIVE_WRITE)) {
      apiErrorT(res, 'Unauthorized, insufficient privileges');
      return;
    }
    try {
      await this.channels.editTag(body);
      await this.audit(req, res, 'channel.tag_edit', { tag: body.tag });
      res.status(200).json({ success: true, message: '' });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('batch/tag')
  @UseGuards(ChannelWriteGuard)
  async batchTag(@Body() body: ChannelBatchBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    const ids = batchIds(body);
    if (ids === null || body?.tag !== undefined && body.tag !== null && typeof body.tag !== 'string') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const count = await this.channels.batchTag(ids, body.tag === undefined || body.tag === null ? null : body.tag as string);
      await this.audit(req, res, 'channel.tag_batch_set', { count: ids.length });
      apiSuccess(res, count);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('copy/:id')
  @UseGuards(ChannelSensitiveWriteGuard)
  async copy(@Param('id') id: string, @Query('suffix') suffix: string | undefined, @Query('reset_balance') resetBalance: string | undefined, @Req() req: Request, @Res() res: Response): Promise<void> {
    const channelId = parseId(id);
    if (channelId === null) {
      apiError(res, new Error('invalid id'));
      return;
    }
    const reset = resetBalance === undefined || resetBalance === '' ? true : parseBoolean(resetBalance) ?? true;
    try {
      const result = await this.channels.copy(channelId, suffix ?? '_copy', reset, this.can(res));
      await this.audit(req, res, 'channel.copy', { sourceId: channelId, id: result.id, name: result.name });
      apiSuccess(res, { id: result.id });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('multi_key/manage')
  @UseGuards(ChannelOperateGuard)
  async multiKey(@Body() body: MultiKeyInput, @Req() req: Request, @Res() res: Response): Promise<void> {
    if (!record(body)) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const result = await this.channels.multiKey(body, this.can(res));
      if (body.action !== 'get_key_status') {
        await this.audit(req, res, 'channel.multi_key_manage', { action: body.action, id: body.channel_id });
      }
      const message = result['message'];
      if (typeof message === 'string') {
        const count = typeof result['count'] === 'number' ? { count: result['count'] } : undefined;
        apiSuccessT(res, message, body.action === 'delete_disabled_keys' ? result['count'] : null, count);
      } else {
        apiSuccess(res, result);
      }
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('fix')
  @UseGuards(ChannelOperateGuard)
  async fix(@Res() res: Response): Promise<void> {
    try {
      apiSuccess(res, await this.channels.fixAbilities());
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Delete('disabled')
  @UseGuards(ChannelSensitiveWriteGuard)
  async deleteDisabled(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const result = await this.channels.deleteDisabled();
      await this.audit(req, res, 'channel.delete_disabled', { count: result.count });
      apiSuccess(res, result.count);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Delete(':id')
  @UseGuards(ChannelSensitiveWriteGuard)
  async delete(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const channelId = parseId(id) ?? 0;
    try {
      const result = await this.channels.delete(channelId);
      await this.audit(req, res, 'channel.delete', result);
      res.status(200).json({ success: true, message: '' });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  @Post('batch')
  @UseGuards(ChannelSensitiveWriteGuard)
  async deleteBatch(@Body() body: ChannelBatchBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    const ids = batchIds(body);
    if (ids === null) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const count = await this.channels.deleteBatch(ids);
      await this.audit(req, res, 'channel.delete_batch', { count });
      apiSuccess(res, count);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async tagStatus(body: ChannelTagInput, enabled: boolean, req: Request, res: Response): Promise<void> {
    if (!record(body) || typeof body.tag !== 'string' || body.tag === '') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      await this.channels.setTagStatus(body.tag, enabled);
      await this.audit(req, res, enabled ? 'channel.tag_enable' : 'channel.tag_disable', { tag: body.tag });
      res.status(200).json({ success: true, message: '' });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private statedLang(req: Request, res: Response): string {
    const raw = res.locals[CONTEXT_KEY_USER_SETTING];
    let userSettingLanguage = '';
    if (typeof raw === 'string' && raw !== '') {
      try {
        const setting = unmarshal(raw);
        if (setting !== null && typeof setting === 'object' && !Array.isArray(setting)) {
          const language = (setting as Record<string, unknown>)['language'];
          if (typeof language === 'string') userSettingLanguage = language;
        }
      } catch {}
    }
    return statedLang({
      userSettingLoaded: typeof raw === 'string',
      userSettingLanguage,
      userId: getAuthIdentity(res)?.userId,
      language: res.locals[CONTEXT_KEY_LANGUAGE],
      acceptLanguage: typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : undefined,
    });
  }

  private can(res: Response): ChannelPermissionCheck {
    return (permission) => {
      const identity = getAuthIdentity(res);
      const role = res.locals['role'];
      return identity !== null && typeof role === 'number' && this.authorization.can(identity.userId, role, permission);
    };
  }

  private async audit(req: Request, res: Response, action: string, params: Record<string, unknown>): Promise<void> {
    const identity = getAuthIdentity(res);
    if (identity === null) throw new Error('Unauthorized, insufficient privileges');
    await this.auditLog.recordManageAudit(req, res, identity.userId, 0, action, params);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMessage(value: unknown): value is Message {
  return value !== null && typeof value === 'object' && !(value instanceof Error) &&
    typeof (value as Message).key === 'string';
}

function parseId(value: string): number | null {
  if (!/^[+-]?\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function manageable(value: unknown): value is number {
  return value === CHANNEL_STATUS_ENABLED || value === CHANNEL_STATUS_MANUALLY_DISABLED;
}

function batchIds(body: ChannelBatchBody | ChannelStatusBody | null | undefined): number[] | null {
  const ids = body?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'number' && Number.isSafeInteger(id))) return null;
  return ids;
}

function parseBoolean(value: string): boolean | null {
  const text = value.toLowerCase();
  if (text === '1' || text === 'true' || text === 't') return true;
  if (text === '0' || text === 'false' || text === 'f') return false;
  return null;
}

function validPriorityMove(body: Record<string, unknown>): boolean {
  return typeof body['revision'] === 'string' && typeof body['id'] === 'number' && Number.isSafeInteger(body['id']) &&
    typeof body['target_id'] === 'number' && Number.isSafeInteger(body['target_id']) &&
    typeof body['position'] === 'string' && typeof body['preview'] === 'boolean' &&
    (body['restore'] === undefined || Array.isArray(body['restore']));
}

function requestAbort(req: Request, res: Response): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  req.once('aborted', abort);
  res.once('close', abort);
  return {
    signal: controller.signal,
    dispose: () => {
      req.off('aborted', abort);
      res.off('close', abort);
    },
  };
}
