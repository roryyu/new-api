import { Controller, Get, Head, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Task } from '../../generated/sqlite';
import { pipeline } from 'node:stream/promises';

import { apiSuccess } from '../common/api-response';
import { ROLE_ADMIN_USER, USER_STATUS_ENABLED } from '../common/constants';
import { REQUEST_ID_KEY } from '../common/request-id';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { AdminAuthGuard, UserAuthGuard } from '../middleware/dashboard-auth.guard';
import { getAuthIdentity } from '../middleware/dashboard-auth';
import { legacyVideoAvailable, taskDto, TaskRepository, type TaskQuery } from '../model/task';
import { invalidRequest, middlewareInvalidRequest, RelayError } from '../relay/errors';
import { PluginRuntime } from '../plugin-runtime/runtime';
import { TaskModelAliasService } from '../service/task-model-alias';
import { RelayAuthGuard, getRelayAccess } from '../relay/relay-auth.guard';
import { TaskArtifactAccessGuard, usesTaskArtifactCapability } from '../relay/task-artifact-access.guard';
import { TaskArtifactAccessService } from '../service/task-artifact-access';
import { applyTaskArtifactResponseHeaders, artifactError, TaskArtifactService, type TaskArtifactContent } from '../service/task-artifact';
import { TaskSubmissionService } from '../service/task-submission';
import { applyTaskOtherRatiosHeader, TaskProtocolService, protocolRequestHeaders } from '../service/task-protocol';

@Controller('v1/tasks')
@UseGuards(RelayAuthGuard)
export class TaskController {
  constructor(
    private readonly submission: TaskSubmissionService,
    private readonly tasks: TaskRepository,
    private readonly artifacts: TaskArtifactService,
    private readonly artifactAccess: TaskArtifactAccessService,
    private readonly runtime: PluginRuntime,
    private readonly modelAliases: TaskModelAliasService,
  ) {}

  @Post(':key')
  async submit(@Param('key') platform: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    if (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw invalidRequest('Task submission must be a JSON object');
    }
    const generation = this.runtime.currentGeneration();
    // middleware.PrepareTaskPluginSubmit: the key is trimmed and a miss aborts
    // with the plain invalid_request_error envelope.
    const pluginKey = platform.trim();
    const plugin = generation?.get(pluginKey) ?? null;
    if (generation === null || plugin === null) throw middlewareInvalidRequest('task plugin not found');
    const requestedModel = typeof req.body['model'] === 'string' ? req.body['model'] : '';
    if (requestedModel.trim() === '') throw middlewareInvalidRequest('model is required');
    const resolved = await this.modelAliases.resolve(generation, requestedModel, plugin.meta.models ?? []);
    const request = resolved === null ? req.body as Record<string, unknown> : { ...req.body as Record<string, unknown>, model: resolved.model };
    const outcome = await this.submission.submit(getRelayAccess(res), {
      requestId: String(res.locals[REQUEST_ID_KEY] ?? ''),
      platform: plugin.key,
      pluginKey: plugin.key,
      pluginCandidates: [plugin],
      generation,
      action: typeof req.body['action'] === 'string' ? req.body['action'] : platform,
      request,
      requestBody: request,
      requestModel: resolved?.model ?? requestedModel,
      pinnedModel: resolved?.model ?? requestedModel,
      requestHeaders: protocolRequestHeaders(req),
      requestPath: req.path,
      requestJson: true,
    }, requestSignal(res));
    applyTaskOtherRatiosHeader(res, outcome.pricing.otherRatios);
    const createdAt = outcome.task.created_at === 0n ? outcome.task.submit_time : outcome.task.created_at;
    res.status(200).json({
      id: outcome.task.task_id,
      task_id: outcome.task.task_id,
      status: 'queued',
      model: outcome.pricing.billingContext.origin_model_name,
      created_at: Number(createdAt),
    });
  }

  @Get(':key')
  async get(@Param('key') taskId: string, @Res() res: Response): Promise<void> {
    const task = await this.submission.get(getRelayAccess(res), taskId, requestSignal(res));
    const createdAt = task.created_at === 0n ? task.submit_time : task.created_at;
    res.status(200).json({
      task_id: task.task_id,
      platform: task.platform,
      status: task.status,
      progress: task.progress,
      fail_reason: task.status === 'SUCCESS' && /^(?:https?:\/\/|data:)/i.test(task.fail_reason) ? '' : task.fail_reason,
      created_at: Number(createdAt),
      finished_at: Number(task.finish_time),
    });
  }

  @Get(':key/artifacts')
  async listArtifacts(@Param('key') taskId: string, @Res() res: Response): Promise<void> {
    const task = await this.submission.get(getRelayAccess(res), taskId, requestSignal(res));
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json(await buildTaskArtifactResponse(this.artifacts, this.artifactAccess, task, false, requestSignal(res)));
  }
}

@Controller('v1/tasks')
@UseGuards(TaskArtifactAccessGuard)
export class TaskArtifactContentController {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly database: DatabaseService,
    private readonly artifacts: TaskArtifactService,
  ) {}

  @Get(':key/artifacts/:artifact_key/content')
  @Head(':key/artifacts/:artifact_key/content')
  async content(
    @Param('key') taskId: string,
    @Param('artifact_key') artifactKey: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    try {
      const task = await this.findTask(taskId, req, res);
      if (task === null) throw artifactError(404, 'artifact_not_found', 'Task or artifact not found');
      if (artifactKey.trim() !== artifactKey || !/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(artifactKey)) {
        throw artifactError(404, 'artifact_not_found', 'Task or artifact not found');
      }
      const result = await this.artifacts.content(task, artifactKey, req.method === 'HEAD' ? 'HEAD' : 'GET', artifactClientHeaders(req), requestSignal(res), req);
      await writeTaskArtifactContent(req, res, result);
    } catch (error) {
      writeTaskArtifactError(req, res, error);
    }
  }

  private async findTask(taskId: string, req: Request, res: Response): Promise<Task | null> {
    try {
      if (usesTaskArtifactCapability(res)) {
        const task = await this.tasks.findByPublicId(taskId);
        if (task === null) return null;
        const owner = await this.database.main.user.findUnique({ where: { id: task.user_id }, select: { status: true } });
        return owner?.status === USER_STATUS_ENABLED ? task : null;
      }
      const access = getRelayAccess(res);
      if (access.token.id === 0 && access.user.role >= ROLE_ADMIN_USER) return await this.tasks.findByPublicId(taskId);
      return await this.tasks.findOwnerTask(access.user.id, taskId);
    } catch (error) {
      if (error instanceof RelayError) throw error;
      sysError(`task artifact query failed: ${String(error)}`);
      throw artifactError(500, 'artifact_internal_error', 'Failed to query task');
    }
  }
}

@Controller('api/task')
export class DashboardTaskController {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly database: DatabaseService,
    private readonly artifacts: TaskArtifactService,
    private readonly artifactAccess: TaskArtifactAccessService,
  ) {}

  @Get('self')
  @UseGuards(UserAuthGuard)
  async self(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getAuthIdentity(res)!;
    const page = pageQuery(req);
    const result = await this.tasks.listUser(identity.userId, taskQuery(req, false), page.page, page.pageSize);
    apiSuccess(res, { page: page.page, page_size: page.pageSize, total: result.total, items: result.items.map((task) => taskDto(task, res.locals['role'] as number)) });
  }

  @Get()
  @UseGuards(AdminAuthGuard)
  async list(@Req() req: Request, @Res() res: Response): Promise<void> {
    const page = pageQuery(req);
    const query = taskQuery(req, true);
    const result = await this.tasks.listAll(query, page.page, page.pageSize);
    let usernames = new Map<number, string>();
    if (result.items.length > 0) {
      const users = await this.database.main.user.findMany({
        where: { id: { in: [...new Set(result.items.map((task) => task.user_id))] } },
        select: { id: true, username: true },
      });
      usernames = new Map(users.map((user) => [user.id, user.username]));
    }
    const items = result.items.map((task) => taskDto({ ...task, username: usernames.get(task.user_id) ?? '' }, res.locals['role'] as number, true));
    apiSuccess(res, { page: page.page, page_size: page.pageSize, total: result.total, items });
  }

  @Get(':task_id/artifacts')
  @UseGuards(UserAuthGuard)
  async listTaskArtifacts(@Param('task_id') taskId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getAuthIdentity(res)!;
    try {
      const task = (res.locals['role'] as number) >= ROLE_ADMIN_USER
        ? await this.tasks.findByPublicId(taskId)
        : await this.tasks.findOwnerTask(identity.userId, taskId);
      if (task === null) throw artifactError(404, 'artifact_not_found', 'Task or artifact not found');
      apiSuccess(res, await buildTaskArtifactResponse(this.artifacts, this.artifactAccess, task, true, requestSignal(res)));
    } catch (error) {
      writeTaskArtifactError(req, res, error);
    }
  }
}

/**
 * Mirrors the original implementation's writeTaskArtifacts: project the plugin artifact
 * list, attach signed content URLs, and append the legacy compat fields.
 */
async function buildTaskArtifactResponse(
  artifacts: TaskArtifactService,
  access: TaskArtifactAccessService,
  task: Task,
  dashboard: boolean,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const items = [];
  for (const artifact of await artifacts.project(task, signal)) {
    items.push({ key: artifact.key, type: artifact.type, ...(artifact.mime_type ? { mime_type: artifact.mime_type } : {}), content_url: await artifactContentUrl(access, task.task_id, artifact.key) });
  }
  const response: Record<string, unknown> = { task_id: task.task_id, artifacts: items };
  if (dashboard && task.status === 'SUCCESS' && task.platform === 'suno') response['legacy_audio_clips'] = legacySunoAudioClips(task.data);
  if (legacyVideoAvailable(task)) response['legacy_content_url'] = await artifactContentUrl(access, task.task_id, 'video');
  return response;
}

/** A task id or base address that cannot be signed is a server fault, not a missing artifact. */
async function artifactContentUrl(access: TaskArtifactAccessService, taskId: string, artifactKey: string): Promise<string> {
  try {
    return await access.contentUrl(taskId, artifactKey);
  } catch (error) {
    if (error instanceof RelayError) throw error;
    sysError(`task artifact url failed: ${String(error)}`);
    throw artifactError(500, 'artifact_url_error', 'Failed to build artifact content URL');
  }
}

function setArtifactSecurityHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function artifactClientHeaders(req: Request): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim() !== '') result[name] = value.trim();
  }
  return result;
}

function legacySunoAudioClips(data: unknown): Record<string, unknown>[] {
  let items = Array.isArray(data) ? data : [];
  if (!Array.isArray(data) && typeof data === 'string') {
    try { const parsed = JSON.parse(data); if (Array.isArray(parsed)) items = parsed; } catch { return []; }
  }
  const clips: Record<string, unknown>[] = [];
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record['audio_url'] !== 'string' || record['audio_url'].trim() === '') continue;
    const clip: Record<string, unknown> = { audio_url: record['audio_url'] };
    for (const key of ['clip_id', 'id', 'title', 'tags', 'duration', 'image_url', 'image_large_url', 'metadata']) {
      if (record[key] !== undefined) clip[key] = record[key];
    }
    clips.push(clip);
  }
  return clips;
}

export async function writeTaskArtifactContent(req: Request, res: Response, result: TaskArtifactContent): Promise<void> {
  const status = result.upstream?.status ?? 200;
  const headers = result.upstream === undefined ? {} : applyTaskArtifactResponseHeaders(result.upstream.headers);
  const failure = mediaProxyFailure(status);
  if (failure !== null) {
    const retryAfter = result.upstream?.headers['retry-after'];
    if (status === 429 && typeof retryAfter === 'string' && retryAfter.trim() !== '' && retryAfter.length <= 256 && !/[\r\n]/.test(retryAfter)) {
      res.setHeader('Retry-After', retryAfter.trim());
    }
    result.upstream?.stream.destroy();
    throw failure;
  }
  if (result.buffer !== undefined) {
    headers['content-type'] = result.mimeType || 'video/mp4';
    headers['content-length'] = String(result.buffer.length);
  }
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  setArtifactSecurityHeaders(res);
  res.status(status);
  if (req.method === 'HEAD' || status === 304) {
    result.upstream?.stream.resume();
    res.end();
    return;
  }
  if (result.buffer !== undefined) {
    res.end(result.buffer);
    return;
  }
  if (result.upstream !== undefined) {
    try { await pipeline(result.upstream.stream, res); }
    catch (error) {
      result.upstream.stream.destroy();
      if (!res.destroyed && !req.aborted) throw error;
    }
  }
}

export function writeTaskArtifactError(req: Request, res: Response, error: unknown): void {
  if (res.headersSent) return;
  let status = 502;
  let code = 'artifact_upstream_error';
  let message = 'Failed to fetch artifact content';
  if (error instanceof RelayError) {
    status = error.status;
    code = error.code;
    message = error.error.message;
  }
  if (usesTaskArtifactCapability(res)) {
    status = 404;
    code = 'artifact_not_found';
    message = 'Task or artifact not found';
  }
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.path.startsWith('/api/')) {
    res.status(status).json({ success: false, code, message });
    return;
  }
  res.status(status).json({ error: { message, type: code, code } });
}

function mediaProxyFailure(status: number): RelayError | null {
  if ([200, 206, 304, 416].includes(status)) return null;
  if (status === 401 || status === 403) return artifactError(502, 'artifact_upstream_auth_failed', 'Artifact upstream authentication failed');
  if (status === 404 || status === 410) return artifactError(410, 'artifact_gone', 'Artifact content is no longer available');
  if (status === 429) return artifactError(503, 'artifact_upstream_busy', 'Artifact upstream is busy');
  return artifactError(502, 'artifact_upstream_error', `Artifact upstream returned status ${status}`);
}

function requestSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  if (typeof res.req?.once === 'function') res.req.once('aborted', () => controller.abort());
  if (typeof res.once === 'function') res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}

function pageQuery(req: Request): { page: number; pageSize: number } {
  const page = positiveInteger(firstQuery(req, ['p', 'page'])) ?? 1;
  const pageSize = Math.min(100, positiveInteger(firstQuery(req, ['page_size', 'ps', 'size'])) ?? 10);
  return { page, pageSize };
}

function taskQuery(req: Request, all: boolean): TaskQuery {
  const query: TaskQuery = {};
  const text = (name: string): string | undefined => firstQuery(req, [name]);
  for (const name of ['platform', 'task_id', 'action', 'status'] as const) {
    const value = text(name);
    if (value !== undefined) query[name] = value;
  }
  const start = optionalIntegerQuery(req, 'start_timestamp');
  const end = optionalIntegerQuery(req, 'end_timestamp');
  if (start !== undefined) query.start_timestamp = start;
  if (end !== undefined) query.end_timestamp = end;
  if (all) {
    const channelId = positiveInteger(text('channel_id'));
    if (channelId !== undefined) query.channel_id = channelId;
    const userIds = firstQuery(req, ['user_id', 'user_ids']);
    if (userIds !== undefined) query.user_id = userIds.split(',').map(positiveInteger).filter((value): value is number => value !== undefined);
  }
  return query;
}

function firstQuery(req: Request, names: string[]): string | undefined {
  for (const name of names) {
    const value = req.query[name];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function optionalIntegerQuery(req: Request, name: string): number | undefined {
  const value = firstQuery(req, [name]);
  if (value === undefined || !/^-?[0-9]+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
