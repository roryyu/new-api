import { Body, Controller, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Channel } from '../../generated/sqlite';
import type { Request, Response } from 'express';

import { apiError, apiErrorStatus, apiErrorT, apiSuccess } from '../common/api-response';
import {
  CHANNEL_STATUS_ENABLED,
  CHANNEL_TYPE_ADVANCED_CUSTOM,
  CHANNEL_TYPE_CODEX,
  CHANNEL_TYPE_TASK_PLUGIN,
  getChannelBaseURL,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { newMessage } from '../common/message';
import { DatabaseService } from '../db/database';
import { getStepUpIdentity } from '../middleware/dashboard-auth';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { ChannelOperateGuard, ChannelReadGuard, ChannelSensitiveWriteGuard } from '../middleware/permission.guard';
import { marshalChannelOtherSettings, parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { AuditLogService } from '../service/audit-log';
import { ChannelManagementService } from '../service/channel-management';
import { ChannelUpstreamUpdateService } from '../service/channel-upstream-update';
import { PluginCredentialError, PluginCredentialService, type PluginLoginInput, type PluginLoginResult } from '../service/plugin-credential';
import { ProviderPluginManagementService } from '../service/provider-plugin-management';

interface PluginLoginStartBody {
  key_index?: unknown;
  add?: unknown;
}

interface PluginLoginContinueBody {
  flow?: unknown;
  input?: unknown;
}

interface PluginLoginCallbackBody {
  plugin?: unknown;
  params?: unknown;
}

interface FetchModelsBody {
  channel_id?: unknown;
  type?: unknown;
  key?: unknown;
  base_url?: unknown;
  task_plugin_key?: unknown;
  advanced_custom?: unknown;
  header_override?: unknown;
  proxy?: unknown;
}

@Controller('api/channel')
@UseGuards(AdminAuthGuard)
export class ChannelPluginController {
  constructor(
    private readonly credentials: PluginCredentialService,
    private readonly upstreamUpdates: ChannelUpstreamUpdateService,
    private readonly channels: ChannelManagementService,
    private readonly providerPlugins: ProviderPluginManagementService,
    private readonly database: DatabaseService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Post(':id/plugin_login')
  @UseGuards(ChannelSensitiveWriteGuard)
  async startLogin(@Param('id') id: string, @Body() body: PluginLoginStartBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const channelId = channelIdOf(id);
    const identity = getStepUpIdentity(res);
    if (channelId === null || identity === null || body.key_index !== undefined && body.key_index !== null &&
      (typeof body.key_index !== 'number' || !Number.isSafeInteger(body.key_index)) ||
      body.add !== undefined && typeof body.add !== 'boolean') {
      apiErrorStatus(res, 400, newMessage('Invalid parameters'));
      return;
    }
    try {
      const result = await this.credentials.startLogin(identity, channelId, {
        keyIndex: body.key_index === undefined || body.key_index === null ? null : body.key_index as number,
        add: body.add === true,
      });
      await this.finishLogin(req, res, result, { flow: result.flow });
    } catch (error) {
      apiError(res, loginError(error));
    }
  }

  @Post(':id/plugin_login/continue')
  @UseGuards(ChannelSensitiveWriteGuard)
  async continueLogin(@Param('id') id: string, @Body() body: PluginLoginContinueBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const channelId = channelIdOf(id);
    const identity = getStepUpIdentity(res);
    if (channelId === null || identity === null || typeof body.flow !== 'string' || body.flow === '' || !validLoginInput(body.input)) {
      apiErrorStatus(res, 400, newMessage('Invalid parameters'));
      return;
    }
    try {
      const result = await this.credentials.continueLogin(identity, channelId, body.flow, body.input as PluginLoginInput);
      await this.finishLogin(req, res, result, {});
    } catch (error) {
      apiError(res, loginError(error));
    }
  }

  @Post('plugin_login/callback')
  @UseGuards(ChannelSensitiveWriteGuard)
  async completeCallback(@Body() body: PluginLoginCallbackBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (identity === null || typeof body.plugin !== 'string' || !stringRecord(body.params)) {
      apiErrorStatus(res, 400, newMessage('Invalid parameters'));
      return;
    }
    try {
      const result = await this.credentials.completeLoginCallback(identity, body.plugin, body.params);
      await this.finishLogin(req, res, result, { channel_id: result.channel_id });
    } catch (error) {
      apiError(res, loginError(error));
    }
  }

  @Get(':id/plugin_credentials')
  @UseGuards(ChannelReadGuard)
  async credentialViews(@Param('id') id: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const channelId = channelIdOf(id);
    if (channelId === null) {
      apiErrorT(res, 'Channel does not exist');
      return;
    }
    try {
      apiSuccess(res, await this.credentials.credentialViews(channelId));
    } catch (error) {
      apiError(res, loginError(error));
    }
  }

  @Get('fetch_models/:id')
  @UseGuards(ChannelOperateGuard)
  async fetchSavedModels(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.fetchModels(id, undefined, req, res);
  }

  @Post('fetch_models')
  @UseGuards(ChannelSensitiveWriteGuard)
  async fetchPreviewModels(@Body() body: FetchModelsBody, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.fetchModels(undefined, body, req, res);
  }

  private async fetchModels(id: string | undefined, body: FetchModelsBody | undefined, req: Request, res: Response): Promise<void> {
    setAuthNoStore(res);
    if (id === undefined && (body === null || typeof body !== 'object')) {
      apiErrorStatus(res, 400, newMessage('Invalid request'));
      return;
    }
    const controller = requestAbort(req, res);
    try {
      let channel: Channel;
      if (id !== undefined) {
        const channelId = channelIdOf(id);
        if (channelId === null) throw new Error('invalid channel id');
        const saved = await this.database.main.channel.findUnique({ where: { id: channelId } });
        if (saved === null) throw new Error('Channel does not exist');
        channel = saved;
      } else {
        channel = await this.buildPreviewChannel(body!);
      }
      apiSuccess(res, await this.upstreamUpdates.fetchModels(channel, controller.signal));
    } catch (error) {
      apiErrorT(res, 'Failed to fetch models: {{error}}', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      controller.dispose();
    }
  }

  private async buildPreviewChannel(body: FetchModelsBody): Promise<Channel> {
    const channelId = body.channel_id === undefined || body.channel_id === null ? 0 : body.channel_id;
    if (typeof channelId !== 'number' || !Number.isSafeInteger(channelId) || channelId < 0) throw new Error('Invalid request');
    if (channelId > 0) {
      const saved = await this.database.main.channel.findUnique({ where: { id: channelId } });
      if (saved === null) throw new Error('Channel does not exist');
      if (saved.type !== CHANNEL_TYPE_ADVANCED_CUSTOM) throw new Error(`channel ${channelId} is not an advanced custom channel`);
      return this.applyAdvancedCustomPreview(saved, body);
    }

    const type = body.type === undefined || body.type === null ? 0 : body.type;
    if (typeof type !== 'number' || !Number.isSafeInteger(type)) throw new Error('Invalid request');
    const rawKey = bodyString(body.key, 'key').trim();
    const key = type === CHANNEL_TYPE_CODEX ? rawKey : rawKey.split('\n')[0]?.trim() ?? '';
    const requestedBase = body.base_url === undefined || body.base_url === null ? '' : bodyString(body.base_url, 'base_url').trim();
    const baseURL = requestedBase || getChannelBaseURL(type);
    const channelSettings = parseChannelSettings({ proxy: body.proxy === undefined || body.proxy === null ? '' : bodyString(body.proxy, 'proxy').trim() });
    const channel = {
      id: 0,
      type,
      key,
      status: CHANNEL_STATUS_ENABLED,
      name: '',
      base_url: baseURL === '' ? null : baseURL,
      models: '',
      group: '',
      model_mapping: '',
      settings: '{}',
      setting: marshal(channelSettings),
      channel_info: '{}',
      header_override: null,
    } as Channel;

    if (type === CHANNEL_TYPE_ADVANCED_CUSTOM) return this.applyAdvancedCustomPreview(channel, body);
    if (type === CHANNEL_TYPE_TASK_PLUGIN) {
      const pluginKey = bodyString(body.task_plugin_key, 'task_plugin_key').trim();
      if (pluginKey === '') throw new Error('task_plugin_key is required');
      if (pluginKey.length > 30) throw new Error('task plugin key must not exceed 30 characters');
      channelSettings.task_plugin_key = pluginKey;
      channel.setting = marshal(channelSettings);
      channel.header_override = headerOverride(body.header_override);
      if (channel.base_url === null || channel.base_url.trim() === '') {
        const plugin = this.providerPlugins.binding(channel);
        const defaultBaseURL = plugin.meta['baseUrl'];
        if (typeof defaultBaseURL === 'string' && defaultBaseURL.trim() !== '') channel.base_url = defaultBaseURL.trim();
      }
    }
    return channel;
  }

  private async applyAdvancedCustomPreview(channel: Channel, body: FetchModelsBody): Promise<Channel> {
    if (body.base_url !== undefined && body.base_url !== null) channel.base_url = bodyString(body.base_url, 'base_url').trim();
    const settings = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}'));
    if (body.advanced_custom !== undefined && body.advanced_custom !== null) {
      const rawConfig = bodyString(body.advanced_custom, 'advanced_custom').trim();
      if (rawConfig === '') throw new Error('advanced_custom is required');
      settings.advanced_custom = parseChannelOtherSettings({ advanced_custom: unmarshal(rawConfig) }).advanced_custom;
      if (settings.advanced_custom === undefined) throw new Error('advanced_custom is required');
    } else if (channel.id <= 0) {
      throw new Error('advanced_custom is required');
    }
    channel.settings = marshal(marshalChannelOtherSettings(settings));
    if (body.header_override !== undefined && body.header_override !== null) channel.header_override = headerOverride(body.header_override);
    if (body.proxy !== undefined && body.proxy !== null) {
      const channelSettings = parseChannelSettings(unmarshal(channel.setting ?? '{}'));
      channelSettings.proxy = bodyString(body.proxy, 'proxy').trim();
      channel.setting = marshal(channelSettings);
    }
    await this.channels.validateChannel(channel, false);
    return channel;
  }

  private async finishLogin(req: Request, res: Response, result: PluginLoginResult, data: Record<string, unknown>): Promise<void> {
    const identity = getStepUpIdentity(res);
    if (result.step.credential !== undefined && identity !== null) {
      await this.auditLog.recordManageAudit(req, res, identity.userId, 0, 'channel.update', {
        id: result.channel_id,
        name: result.channel_name,
        changed_fields: ['key'],
        source: 'plugin_login',
        label: result.step.credential.label,
        account_id: result.step.credential.account_id,
      });
    }
    apiSuccess(res, { ...data, step: result.step });
  }
}

function channelIdOf(value: string): number | null {
  const id = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function bodyString(value: unknown, field: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`Invalid request: ${field} must be a string`);
  return value;
}

function headerOverride(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('Invalid request');
  const raw = value.trim();
  if (raw === '') return null;
  let parsed: unknown;
  try {
    parsed = unmarshal(raw);
  } catch {
    throw new Error('header_override must be a JSON object');
  }
  if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('header_override must be a JSON object');
  return raw;
}

function stringRecord(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === 'string');
}

function validLoginInput(value: unknown): value is PluginLoginInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  if (keys[0] === 'poll') return (value as { poll?: unknown }).poll === true;
  if (keys[0] === 'callback_url') return typeof (value as { callback_url?: unknown }).callback_url === 'string';
  if (keys[0] === 'fields') return stringRecord((value as { fields?: unknown }).fields);
  return false;
}

function loginError(error: unknown): Error {
  return error instanceof PluginCredentialError || error instanceof Error ? error : new Error('Plugin credential operation failed');
}

function requestAbort(req: Request, res: Response): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  req.once('aborted', abort);
  res.once('close', abort);
  return { signal: controller.signal, dispose: () => { req.off('aborted', abort); res.off('close', abort); } };
}
