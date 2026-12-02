/**
 * router/channel-router.go's channel-ops group — vLLM/SGLang status probes,
 * Codex credential refresh and wham usage reads, and the Ollama model
 * management routes (controller/channel_inference.go, controller/codex_usage.go,
 * controller/channel.go's Ollama handlers).
 */

import { Controller, Delete, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import type { Channel } from '../../generated/sqlite';
import { apiError, apiErrorT, apiSuccess } from '../common/api-response';
import { CHANNEL_TYPE_CODEX, CHANNEL_TYPE_OLLAMA, CHANNEL_TYPE_SGLANG, CHANNEL_TYPE_VLLM } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysLog } from '../common/sys-log';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { setAuthNoStore } from '../middleware/disable-cache';
import { ChannelOperateGuard, ChannelReadGuard, ChannelSensitiveWriteGuard } from '../middleware/permission.guard';
import { CodexOpsService, CodexWhamUserError } from '../service/codex-ops';
import { CodexModelsService } from '../service/codex-models';
import { DatabaseService } from '../db/database';
import { InferenceStatusService } from '../service/inference-status';
import { OllamaOpsService } from '../service/ollama-ops';

@Controller('api/channel')
@UseGuards(AdminAuthGuard)
export class ChannelOpsController {
  constructor(
    private readonly database: DatabaseService,
    private readonly inference: InferenceStatusService,
    private readonly codexOps: CodexOpsService,
    private readonly codexModels: CodexModelsService,
    private readonly ollama: OllamaOpsService,
  ) {}

  @Get(':id/vllm/status')
  @UseGuards(ChannelReadGuard)
  async vllmStatus(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.inferenceStatus(res, req, id, CHANNEL_TYPE_VLLM);
  }

  @Get(':id/sglang/status')
  @UseGuards(ChannelReadGuard)
  async sglangStatus(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.inferenceStatus(res, req, id, CHANNEL_TYPE_SGLANG);
  }

  @Post(':id/codex/refresh')
  @UseGuards(ChannelSensitiveWriteGuard)
  async codexRefresh(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const channelId = atoi(id);
    if (channelId === null) {
      apiError(res, new Error(`invalid channel id: ${id}`));
      return;
    }
    const signal = requestSignal(req, res);
    try {
      const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
      if (channel === null) throw new Error('channel not found');
      const oauth = await this.codexModels.refreshCredential(channelId, signal);
      res.json({
        success: true,
        message: 'refreshed',
        data: {
          expires_at: oauth.expired ?? '',
          last_refresh: oauth.last_refresh ?? '',
          account_id: oauth.account_id ?? '',
          email: oauth.email ?? '',
          channel_id: channel.id,
          channel_type: channel.type,
          channel_name: channel.name,
        },
      });
    } catch (error) {
      sysLog(logText('failed to refresh codex channel credential: %s', error instanceof Error ? error.message : String(error)));
      apiErrorT(res, 'Failed to refresh credentials. Please try again later');
    }
  }

  @Get(':id/codex/usage')
  @UseGuards(ChannelReadGuard)
  async codexUsage(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.codexWham(res, req, id, (channelId, signal) => this.codexOps.usage(channelId, signal));
  }

  @Get(':id/codex/usage/reset-credits')
  @UseGuards(ChannelReadGuard)
  async codexResetCredits(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.codexWham(res, req, id, (channelId, signal) => this.codexOps.rateLimitResetCredits(channelId, signal));
  }

  @Post(':id/codex/usage/reset')
  @UseGuards(ChannelOperateGuard)
  async codexResetUsage(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.codexWham(res, req, id, (channelId, signal) => this.codexOps.consumeRateLimitResetCredit(channelId, signal));
  }

  @Post('ollama/pull')
  @UseGuards(ChannelSensitiveWriteGuard)
  async ollamaPull(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.ollamaAction(req, res, (channel, modelName, signal) => this.ollama.pull(channel, modelName, signal), 'pull');
  }

  @Post('ollama/pull/stream')
  @UseGuards(ChannelSensitiveWriteGuard)
  async ollamaPullStream(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const body = await readJsonBody(req);
    if (body === null) {
      res.status(400).json({ success: false, message: 'Invalid request parameters' });
      return;
    }
    const parsed = ollamaBody(body);
    if (parsed === null) {
      res.status(400).json({ success: false, message: 'Invalid request parameters' });
      return;
    }
    const { channelId, modelName } = parsed;
    if (channelId === 0 || modelName === '') {
      res.status(400).json({ success: false, message: 'Channel ID and model name are required' });
      return;
    }
    const channel = await this.lookupChannel(res, channelId);
    if (channel === null) return;
    const signal = requestSignal(req, res);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    try {
      await this.ollama.pullStream(channel, modelName, (progress) => {
        res.write(`data: ${progress.toString('utf8')}\n\n`);
      }, signal);
      res.write(`data: ${marshal({ message: `Model ${modelName} pulled successfully` })}\n\n`);
    } catch (error) {
      res.write(`data: ${marshal({ error: error instanceof Error ? error.message : String(error) })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  }

  @Delete('ollama/delete')
  @UseGuards(ChannelSensitiveWriteGuard)
  async ollamaDelete(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.ollamaAction(req, res, (channel, modelName, signal) => this.ollama.deleteModel(channel, modelName, signal), 'delete');
  }

  @Get('ollama/version/:id')
  @UseGuards(ChannelSensitiveWriteGuard)
  async ollamaVersion(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const channelId = atoi(id);
    if (channelId === null) {
      res.status(400).json({ success: false, message: 'Invalid channel id' });
      return;
    }
    const channel = await this.lookupChannel(res, channelId);
    if (channel === null) return;
    if (channel.type !== CHANNEL_TYPE_OLLAMA) {
      res.status(400).json({ success: false, message: 'This operation is only supported for Ollama channels' });
      return;
    }
    try {
      const version = await this.ollama.fetchVersion(channel, requestSignal(req, res));
      res.json({ success: true, data: { version } });
    } catch (error) {
      apiErrorT(res, 'Failed to fetch Ollama version: {{error}}', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async inferenceStatus(res: Response, req: Request, id: string, channelType: number): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const channelId = atoi(id);
    if (channelId === null || channelId <= 0) {
      res.status(400).json({ success: false, message: 'Invalid channel id' });
      return;
    }
    try {
      const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
      if (channel === null) {
        res.status(404).json({ success: false, message: 'Channel not found' });
        return;
      }
      if (channel.type !== channelType) {
        apiError(res, new Error('Channel type does not match the status endpoint'));
        return;
      }
      apiSuccess(res, await this.inference.status(channel, requestSignal(req, res)));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async codexWham(res: Response, req: Request, id: string, fetch: (channelId: number, signal: AbortSignal) => Promise<Record<string, unknown>>): Promise<void> {
    setAuthNoStore(res);
    const channelId = atoi(id);
    if (channelId === null) {
      apiError(res, new Error(`invalid channel id: ${id}`));
      return;
    }
    try {
      res.json(await fetch(channelId, requestSignal(req, res)));
    } catch (error) {
      if (error instanceof CodexWhamUserError) {
        apiErrorT(res, error.message);
        return;
      }
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async ollamaAction(
    req: Request,
    res: Response,
    action: (channel: Channel, modelName: string, signal: AbortSignal) => Promise<void>,
    verb: 'pull' | 'delete',
  ): Promise<void> {
    setAuthNoStore(res);
    const body = await readJsonBody(req);
    if (body === null) {
      res.status(400).json({ success: false, message: 'Invalid request parameters' });
      return;
    }
    const parsed = ollamaBody(body);
    if (parsed === null) {
      res.status(400).json({ success: false, message: 'Invalid request parameters' });
      return;
    }
    const { channelId, modelName } = parsed;
    if (channelId === 0 || modelName === '') {
      res.status(400).json({ success: false, message: 'Channel ID and model name are required' });
      return;
    }
    const channel = await this.lookupChannel(res, channelId);
    if (channel === null) return;
    if (channel.type !== CHANNEL_TYPE_OLLAMA) {
      res.status(400).json({ success: false, message: 'This operation is only supported for Ollama channels' });
      return;
    }
    try {
      await action(channel, modelName, requestSignal(req, res));
      res.json({ success: true, message: `Model ${modelName} ${verb === 'pull' ? 'pulled' : 'deleted'} successfully` });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: `Failed to ${verb} model: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /** GetChannelById(id, true): 404 with the fixed sentence when absent. */
  private async lookupChannel(res: Response, channelId: number): Promise<Channel | null> {
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) res.status(404).json({ success: false, message: 'Channel not found' });
    return channel;
  }
}

/** strconv.Atoi: optional sign then digits, safe-integer range. */
function atoi(raw: string): number | null {
  if (!/^[-+]?\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * ShouldBindJSON into `{channel_id int, model_name string}`: wrong-typed
 * fields fail the bind (null), absent fields stay zero-valued.
 */
function ollamaBody(body: unknown): { channelId: number; modelName: string } | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const rawId = record['channel_id'];
  const rawName = record['model_name'];
  if (rawId !== undefined && rawId !== null && (typeof rawId !== 'number' || !Number.isInteger(rawId))) return null;
  if (rawName !== undefined && rawName !== null && typeof rawName !== 'string') return null;
  return {
    channelId: typeof rawId === 'number' ? rawId : 0,
    modelName: typeof rawName === 'string' ? rawName : '',
  };
}

async function readJsonBody(req: Request): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return null;
  try {
    return unmarshal(text);
  } catch {
    return null;
  }
}

function requestSignal(req: Request, res: Response): AbortSignal {
  const controller = new AbortController();
  const aborted = (): void => controller.abort(new Error('request aborted'));
  if (typeof req.once === 'function') req.once('aborted', aborted);
  if (typeof res.once === 'function') res.once('close', () => { if (!res.writableEnded) aborted(); });
  return controller.signal;
}
