import { Injectable } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { loadEnv } from '../config/env';
import { REQUEST_ID_KEY } from '../common/request-id';
import { CONTEXT_KEY_LANGUAGE, ROUTE_TAG_KEY } from '../constant/context';
import type { Prisma, Task } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { taskPrivateData, TaskStatus } from '../model/task';
import type { LoadedPlugin } from '../plugin-runtime/runtime';
import { pluginRouteBindings, routePathIntersects, type RouteBinding, type RoutingGeneration } from '../plugin-runtime/routing';
import { RelayError } from '../relay/errors';
import { DatabaseService } from '../db/database';
import { TaskArtifactAccessService } from './task-artifact-access';
import { TaskArtifactService } from './task-artifact';
import { applyTaskOtherRatiosHeader } from './task-protocol';
import { ModelRequestRateLimitService } from './model-rate-limit';
import { decodeTaskBody, taskQueryValues, taskRequestHeaders } from './task-request-body';
import type { RelayAccess } from './relay-access';
import { RelayAccessService } from './relay-access';
import { TaskSubmissionService } from './task-submission';
import { TaskModelAliasService } from './task-model-alias';
import { buildTaskView, taskLegacyPlatforms, taskResultRetrievable } from './task-view';
import { PluginRuntime } from '../plugin-runtime/runtime';

interface NativeIntent {
  kind: 'submit' | 'query';
  model: string;
  action: string;
  taskIds: string[];
  requestBody?: Record<string, unknown>;
  originTaskIds: string[];
}

interface NativeRouteSelection {
  binding: RouteBinding;
  context?: Record<string, any>;
}

@Injectable()
export class TaskNativeRouteService {
  constructor(
    private readonly runtime: PluginRuntime,
    private readonly accessService: RelayAccessService,
    private readonly rateLimit: ModelRequestRateLimitService,
    private readonly submission: TaskSubmissionService,
    private readonly artifacts: TaskArtifactService,
    private readonly artifactAccess: TaskArtifactAccessService,
    private readonly database: DatabaseService,
    private readonly modelAliases: TaskModelAliasService,
  ) {}

  matches(method: string, path: string): boolean {
    return (this.runtime.currentGeneration()?.match(method, path) ?? null) !== null;
  }

  defersToHost(method: string, path: string): boolean {
    if (method === 'GET' && /^\/v1\/videos\/[^/]+\/?$/.test(path)) return true;
    return method === 'POST' && /^\/v1beta\/models\/[^/]+\/:predictLongRunning\/?$/.test(path);
  }

  async dispatch(req: Request, res: Response, next: NextFunction): Promise<boolean> {
    const generation = this.runtime.currentGeneration();
    if (generation === null) { next(); return false; }
    if (generation.methodNotAllowed(req.path) && !generation.pathMatches(req.method, req.path)) {
      res.status(405).end();
      return true;
    }
    const match = generation.match(req.method, req.path);
    if (match === null) { next(); return false; }
    const selection: NativeRouteSelection = { binding: match.bindings[0] };
    normalizeNativeCredentials(req, match.bindings);
    const plugin = match.bindings[0].plugin;
    let access: RelayAccess;
    try {
      access = await this.accessService.authenticate(req.headers.authorization, req.ip || req.socket.remoteAddress || '');
    } catch (error) {
      await this.writeError(res, generation, req, relayStatus(error), '', selection);
      return true;
    }
    res.locals[ROUTE_TAG_KEY] = 'relay';
    const requestId = String(res.locals[REQUEST_ID_KEY] ?? '');
    const language = String(res.locals[CONTEXT_KEY_LANGUAGE] ?? '');
    let completed = false;
    let reservation: Awaited<ReturnType<ModelRequestRateLimitService['admit']>> = null;
    const complete = async (succeeded: boolean): Promise<void> => {
      if (completed) return;
      completed = true;
      await reservation?.complete(succeeded);
    };
    try {
      reservation = await this.rateLimit.admit(access, requestId, language);
    } catch (error) {
      await this.writeError(res, generation, req, relayStatus(error), '', selection);
      return true;
    }
    const durable = new AbortController();
    const cancellable = new AbortController();
    const abortClient = (): void => cancellable.abort();
    req.once('aborted', abortClient);
    res.once('close', abortClient);
    durable.signal.addEventListener('abort', () => cancellable.abort(), { once: true });
    const detachClient = (): void => {
      req.removeListener('aborted', abortClient);
      res.removeListener('close', abortClient);
    };
    const signal = cancellable.signal;
    try {
      const decoded = await decodeTaskBody(req);
      const body = decoded.body;
      const bodyKind = String(body['kind']);
      const eligible = match.bindings.filter((binding) => binding.route.type === 'query'
        ? bodyKind === 'none'
        : bodyKind === 'json' || bodyKind === 'multipart' && binding.route.models?.length === 0);
      if (eligible.length === 0) {
        await this.writeError(res, generation, req, 415, match.bindings.some((binding) => binding.route.type === 'query')
          ? 'unsupported request body for this operation'
          : match.bindings.some((binding) => binding.route.models?.length) ? 'this route requires a JSON body' : 'this route requires a JSON or multipart body', selection);
        await complete(false);
        return true;
      }
      if (eligible[0].route.type === 'query') {
        await this.renderStaticQuery(req, res, generation, eligible, match.params, access, requestId, selection);
        await complete(true);
        return true;
      }
      await this.submit(req, res, generation, match, eligible, decoded, access, requestId, signal, complete, selection, detachClient);
    } catch (error) {
      await complete(false);
      if (!res.headersSent) await this.writeError(res, generation, req, relayStatus(error), error instanceof NativeError || error instanceof RelayError ? error.message : '', selection, error);
      else res.end();
    } finally {
      detachClient();
      durable.abort();
    }
    return true;
  }

  async handoffNativeQuery(req: Request, res: Response, access: RelayAccess, taskId: string, next: NextFunction): Promise<boolean> {
    const task = await this.database.main.task.findFirst({ where: { user_id: access.user.id, task_id: taskId } });
    if (task === null) return false;
    const execution = taskPrivateData(task.private_data).execution;
    const metadata = execution?.task_plugin;
    if (metadata === null || metadata === undefined || typeof metadata !== 'object') return false;
    const key = typeof metadata['key'] === 'string' ? metadata['key'] : '';
    const requestPath = execution?.request_path ?? '';
    const current = this.runtime.currentGeneration();
    if (current === null || key === '' || requestPath === '') return false;
    const plugin = current.get(key);
    if (plugin === null) return false;
    const submittedNatively = pluginRouteBindings(plugin).some((binding) =>
      binding.route.type !== 'query' && routePathIntersects(binding.route.path, requestPath));
    const queryMatches = pluginRouteBindings(plugin).some((binding) =>
      binding.route.type === 'query' && binding.route.method === req.method && routePathIntersects(binding.route.path, req.path));
    if (!submittedNatively || !queryMatches) return false;
    return this.dispatch(req, res, next);
  }

  private async submit(
    req: Request,
    res: Response,
    generation: RoutingGeneration,
    match: NonNullable<ReturnType<RoutingGeneration['match']>>,
    eligible: RouteBinding[],
    decoded: Awaited<ReturnType<typeof decodeTaskBody>>,
    access: RelayAccess,
    requestId: string,
    signal: AbortSignal,
    complete: (succeeded: boolean) => Promise<void>,
    selection: NativeRouteSelection,
    detachClient: () => void,
  ): Promise<void> {
    const baseContext = { ...routeRequest(req), body: decoded.body };
    const claimedModel = bodyModel(decoded.body);
    const accepted: Array<{ binding: RouteBinding; intent: NativeIntent; context: Record<string, any> }> = [];
    const rejected = new Map<string, string[]>();
    const failures: string[] = [];
    let queryMissed = false;
    for (const binding of eligible) {
      const context = { ...baseContext, params: match.params.get(binding) ?? {} };
      let intent: NativeIntent | null = null;
      let detail = 'Invalid request';
      const scoped = binding.route.models?.length
        ? await this.modelAliases.resolve(generation, claimedModel, binding.route.models) !== null
        : true;
      if (!scoped) {
        detail = `model ${JSON.stringify(claimedModel)} is not allowed on this route`;
      } else {
        let value: unknown;
        try {
          value = await this.runtime.callPath(binding.plugin, ['native', binding.route.decode!], [context], { allowedHosts: [], signal });
        } catch {
          detail = 'Invalid request';
        }
        if (value !== undefined) {
          try {
            intent = await validateIntent(generation, binding, value, this.modelAliases);
          } catch (error) {
            detail = error instanceof NativeError ? error.detail : 'Invalid request';
          }
        }
      }
      if (intent?.kind === 'query') {
        if (eligible.length === 1 || await this.ownsTasks(access.user.id, binding.plugin, intent.taskIds, signal)) {
          selection.binding = binding;
          selection.context = context;
          await this.renderQuery(req, res, binding, context, intent.taskIds, access, requestId, true);
          await complete(true);
          return;
        }
        queryMissed = true;
        continue;
      }
      if (intent !== null && accepted.length > 0 && intent.model !== accepted[0].intent.model) continue;
      if (intent === null) {
        if (!rejected.has(detail)) failures.push(detail);
        const plugins = rejected.get(detail) ?? [];
        plugins.push(binding.plugin.key);
        rejected.set(detail, plugins);
        continue;
      }
      accepted.push({ binding, intent, context });
    }
    if (accepted.length === 0) {
      if (queryMissed) throw new NativeError(404, '');
      throw new NativeError(400, eligible.length > 1
        ? failures.map((detail) => `${rejected.get(detail)!.join(', ')}: ${detail}`).join('; ')
        : failures.join('; '));
    }
    const owner = accepted[0];
    let context = owner.intent.requestBody === undefined ? owner.context : { ...owner.context, requestBody: owner.intent.requestBody };
    selection.binding = owner.binding;
    selection.context = context;
    const candidates = accepted.map((entry) => entry.binding.plugin);
    const relay = { sent: false };
    const sseClient = {
      write: (frame: string): boolean => {
        if (res.writableEnded || res.destroyed || !relay.sent && res.headersSent) return false;
        if (!relay.sent) {
          res.status(200);
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');
          res.setHeader('X-Accel-Buffering', 'no');
          res.flushHeaders();
          detachClient();
        }
        relay.sent = true;
        res.write(frame);
        res.flushHeaders();
        return true;
      },
      cut: (): void => { res.socket?.destroy(); },
    };
    const outcome = await this.submission.submit(access, {
      requestId,
      platform: owner.binding.plugin.key,
      pluginKey: owner.binding.plugin.key,
      pluginCandidates: candidates,
      generation,
      nativeRoute: owner.binding.route,
      action: owner.intent.action,
      request: decoded.body['kind'] === 'multipart'
        ? { ...object(decoded.body['fields']) } as Record<string, unknown>
        : object(decoded.body['value']),
      requestBody: owner.intent.requestBody ?? requestWithModel(decoded.body, owner.intent.model),
      requestModel: owner.intent.model,
      pinnedModel: owner.intent.model,
      onPluginSelected: (plugin) => {
        const selected = accepted.find((entry) => entry.binding.plugin === plugin);
        if (selected === undefined) return undefined;
        context = selected.intent.requestBody === undefined
          ? selected.context
          : { ...selected.context, requestBody: selected.intent.requestBody };
        selection.binding = selected.binding;
        selection.context = context;
        return selected.binding.route;
      },
      refreshRequestOnAttempt: candidates.length > 1,
      refreshRequest: async (body, _plugin) => {
        const refreshed = await this.decodeRefreshedSubmission(req, generation, match, decoded, body, selection.binding, owner.intent.model, signal);
        context = refreshed.intent.requestBody === undefined
          ? refreshed.context
          : { ...refreshed.context, requestBody: refreshed.intent.requestBody };
        selection.context = context;
        return {
          requestBody: refreshed.intent.requestBody ?? body,
          action: refreshed.intent.action,
          originTaskIds: owner.intent.originTaskIds,
          model: refreshed.intent.model,
        };
      },
      files: decoded.files,
      fileContents: decoded.fileContents,
      originTaskIds: owner.intent.originTaskIds,
      requestHeaders: taskRequestHeaders(req),
      requestPath: req.path,
      requestJson: decoded.body['kind'] === 'json',
      requestForm: decoded.body['kind'] === 'multipart',
      multipart: decoded.form,
      format: 'native',
      retainResult: owner.binding.route.retainResult !== false,
      sseClient,
      replyLimit: owner.binding.route.retainResult === false
        ? (loadEnv().relay.maxFileDownloadMb > 0 ? loadEnv().relay.maxFileDownloadMb : 64) * 1024 * 1024
        : 1024 * 1024,
    }, signal);
    const executing = selection.binding.plugin;
    const presenterRoute = selection.binding.route;
    const presenterTask = taskPrivateData(outcome.task.private_data).result_discarded === true
      ? { ...outcome.task, data: unmarshal(marshal(outcome.result.data ?? null)) as Prisma.JsonValue }
      : outcome.task;
    const view = buildTaskView(presenterTask);
    if (relay.sent) {
      await complete(outcome.task.status === TaskStatus.Success);
      return;
    }
    applyTaskOtherRatiosHeader(res, outcome.pricing.otherRatios);
    try {
      const rendered = await this.runtime.callPath(executing, ['native', presenterRoute.render], [
        { ...context, artifacts: await this.presenterArtifacts(presenterTask, executing, signal) }, view,
      ], { allowedHosts: [], signal });
      if (!writeNativeReply(res, 200, rendered)) throw new Error('invalid native reply');
    } catch {
      res.status(200).json({ id: outcome.task.task_id, task_id: outcome.task.task_id, status: 'queued', model: stringModel(outcome.task.properties), created_at: Number(outcome.task.created_at) });
    }
    await complete(outcome.task.status === TaskStatus.Success);
  }

  private async decodeRefreshedSubmission(
    req: Request,
    generation: RoutingGeneration,
    match: NonNullable<ReturnType<RoutingGeneration['match']>>,
    decoded: Awaited<ReturnType<typeof decodeTaskBody>>,
    body: Record<string, unknown>,
    binding: RouteBinding,
    expectedModel: string,
    signal: AbortSignal,
  ): Promise<{ intent: NativeIntent; context: Record<string, any> }> {
    if (binding.route.type === 'query') throw new NativeError(400, 'Invalid request');
    const context = {
      ...routeRequest(req),
      params: match.params.get(binding) ?? {},
      body: decoded.body['kind'] === 'multipart'
        ? { kind: 'multipart', fields: body, files: decoded.files }
        : { kind: 'json', value: body },
    };
    let value: unknown;
    try {
      value = await this.runtime.callPath(binding.plugin, ['native', binding.route.decode!], [context], { allowedHosts: [], signal });
    } catch {
      throw new NativeError(400, 'Invalid request');
    }
    const intent = await validateIntent(generation, binding, value, this.modelAliases);
    if (intent.kind !== 'submit' || intent.model !== expectedModel) throw new NativeError(400, 'Invalid request');
    return { intent, context };
  }

  private async renderStaticQuery(
    req: Request,
    res: Response,
    generation: RoutingGeneration,
    bindings: RouteBinding[],
    params: Map<RouteBinding, Record<string, string>>,
    access: RelayAccess,
    requestId: string,
    selection: NativeRouteSelection,
  ): Promise<void> {
    const taskIds = bindings.map((binding) => {
      const parameter = binding.route.taskIdParam ?? 'task_id';
      const pathValue = params.get(binding)?.[parameter];
      return pathValue === undefined
        ? (taskQueryValues(req)[parameter]?.[0] ?? '').trim()
        : pathValue;
    });
    if (!taskIds.some((id) => id !== '')) throw new NativeError(400, `${bindings[0].route.taskIdParam ?? 'task_id'} is required`);
    let ownerIndex = 0;
    if (bindings.length > 1) {
      const tasks = await this.findTasks(access.user.id, taskIds.filter((id) => id !== ''), requestSignal(req, res));
      ownerIndex = bindings.findIndex((binding, index) => {
        const task = tasks.find((candidate) => candidate.task_id === taskIds[index]);
        return taskIds[index] !== '' && task !== undefined && taskResultRetrievable(task) &&
          taskLegacyPlatforms(binding.plugin.key, binding.plugin.meta.channelTypes).includes(task.platform);
      });
      if (ownerIndex < 0) throw new NativeError(404, '');
    }
    const owner = bindings[ownerIndex];
    const taskId = taskIds[ownerIndex];
    if (taskId === '') throw new NativeError(400, `${owner.route.taskIdParam ?? 'task_id'} is required`);
    const context = routeRequest(req, params.get(owner));
    selection.binding = owner;
    selection.context = context;
    await this.renderQuery(req, res, owner, context, [taskId], access, requestId, false);
  }

  private async renderQuery(
    req: Request,
    res: Response,
    binding: RouteBinding,
    context: Record<string, any>,
    taskIds: string[],
    access: RelayAccess,
    requestId: string,
    multiple: boolean,
  ): Promise<void> {
    const platforms = taskLegacyPlatforms(binding.plugin.key, binding.plugin.meta.channelTypes);
    const tasks = await this.findTasks(access.user.id, taskIds, requestSignal(req, res));
    const byId = new Map(tasks.map((task) => [task.task_id, task]));
    const views: Record<string, unknown>[] = [];
    for (const id of taskIds) {
      const task = byId.get(id);
      if (task === undefined || !platforms.includes(task.platform) || !taskResultRetrievable(task)) throw new NativeError(404, '');
      views.push(buildTaskView(task));
    }
    const artifacts = multiple ? {} : await this.presenterArtifacts(byId.get(taskIds[0])!, binding.plugin, requestSignal(req, res));
    let rendered: unknown;
    try {
      rendered = await this.runtime.callPath(binding.plugin, ['native', binding.route.render], [
        { ...context, artifacts }, multiple ? views : views[0],
      ], { allowedHosts: [], signal: requestSignal(req, res) });
    } catch (error) {
      if (error instanceof Error && error.message === 'artifact_not_found') throw new NativeError(404, '');
      throw error;
    }
    if (!writeNativeReply(res, 200, rendered)) throw new NativeError(500, '');
  }

  private async ownsTasks(userId: number, plugin: LoadedPlugin, taskIds: string[], signal: AbortSignal): Promise<boolean> {
    const tasks = await this.findTasks(userId, taskIds, signal);
    const byId = new Map(tasks.map((task) => [task.task_id, task]));
    const platforms = taskLegacyPlatforms(plugin.key, plugin.meta.channelTypes);
    return taskIds.every((id) => {
      const task = byId.get(id);
      return task !== undefined && platforms.includes(task.platform) && taskResultRetrievable(task);
    });
  }

  private async findTasks(userId: number, taskIds: string[], signal: AbortSignal): Promise<Task[]> {
    if (taskIds.length === 0) return [];
    signal.throwIfAborted();
    return this.database.main.task.findMany({ where: { user_id: userId, task_id: { in: [...new Set(taskIds)] } } });
  }

  private async presenterArtifacts(task: Task, plugin: LoadedPlugin, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (task.status !== TaskStatus.Success) return {};
    try {
      const projected: Record<string, unknown> = {};
      for (const artifact of await this.artifacts.project(task, signal, plugin)) {
        projected[artifact.key] = { key: artifact.key, type: artifact.type, url: await this.artifactAccess.contentUrl(task.task_id, artifact.key), ...(artifact.mime_type ? { mimeType: artifact.mime_type } : {}) };
      }
      return projected;
    } catch {
      return {};
    }
  }

  private async writeError(res: Response, generation: RoutingGeneration, req: Request, status: number, detail: string, selection?: NativeRouteSelection, error?: unknown): Promise<void> {
    await this.respondError(res, generation, req, status, detail, selection, error);
  }

  private async respondError(res: Response, generation: RoutingGeneration, req: Request, status: number, detail: string, selection?: NativeRouteSelection, error?: unknown): Promise<void> {
    const sanitized = sanitizedError(status, detail, error);
    const match = generation.match(req.method, req.path);
    const binding = selection?.binding ?? match?.bindings[0];
    const requestId = String(res.locals[REQUEST_ID_KEY] ?? '');
    if (binding !== undefined && binding.plugin.exportTypes['native.error'] === 'function') {
      try {
        let context = selection?.context;
        if (context === undefined) {
          const decoded = await decodeTaskBody(req);
          context = { ...routeRequest(req, match?.params.get(binding)), body: decoded.body };
        }
        const rendered = await this.runtime.callPath(binding.plugin, ['native', 'error'], [context, {
          code: sanitized.code,
          message: sanitized.message,
          httpStatus: sanitized.status,
          retryable: sanitized.retryable,
          requestId,
        }], { allowedHosts: [] });
        if (writeNativeReply(res, sanitized.status, rendered)) return;
      } catch {}
    }
    res.status(sanitized.status).json({
      code: sanitized.code,
      message: requestId === '' ? sanitized.message : `${sanitized.message} (request id: ${requestId})`,
      statusCode: sanitized.status,
    });
  }
}

class NativeError extends Error {
  constructor(readonly status: number, readonly detail: string) { super(detail); }
}

function normalizeNativeCredentials(req: Request, bindings: RouteBinding[]): void {
  const keys = new Set(bindings.map((binding) => binding.plugin.key));
  if (keys.has('vidu') && typeof req.headers.authorization === 'string' && /^Token\s+/i.test(req.headers.authorization)) {
    req.headers.authorization = `Bearer ${req.headers.authorization.replace(/^Token\s+/i, '')}`;
  }
  if (!keys.has('google')) return;
  const url = new URL(req.originalUrl, 'http://localhost');
  const values = url.searchParams.getAll('key');
  url.searchParams.delete('key');
  const sanitized = `${url.pathname}${url.search}`;
  req.url = sanitized;
  req.originalUrl = sanitized;
  const header = req.headers['x-goog-api-key'];
  delete req.headers['x-goog-api-key'];
  if (req.headers.authorization === undefined) {
    const key = header ?? values[0];
    if (typeof key === 'string' && key !== '') req.headers.authorization = `Bearer ${key}`;
  }
}

function routeRequest(req: Request, params: Record<string, string> = {}): Record<string, any> {
  return {
    path: req.path,
    method: req.method,
    params,
    query: taskQueryValues(req),
    requestHeaders: taskRequestHeaders(req),
    body: { kind: 'none' },
  };
}

async function validateIntent(generation: RoutingGeneration, binding: RouteBinding, value: unknown, aliases: TaskModelAliasService): Promise<NativeIntent> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new NativeError(400, 'Invalid request');
  const result = value as Record<string, unknown>;
  if (Object.hasOwn(result, 'renderer')) throw new NativeError(400, 'Invalid request');
  if (result['kind'] === 'query') {
    if (binding.route.type !== 'dynamic' || !Array.isArray(result['taskIds']) || result['taskIds'].length > 100 ||
        result['taskIds'].some((id) => typeof id !== 'string' || id.trim() === '')) throw new NativeError(400, 'Invalid request');
    return { kind: 'query', model: '', action: '', taskIds: [...new Set(result['taskIds'].map((id) => id.trim()))], originTaskIds: [] };
  }
  if (result['kind'] !== 'submit' || typeof result['model'] !== 'string' || result['model'].trim() === '') {
    throw new NativeError(400, 'decoded request is missing a model');
  }
  const requested = result['model'].trim();
  const resolved = await aliases.resolve(generation, requested, binding.plugin.meta.models ?? []);
  if (resolved === null) throw new NativeError(400, `model ${JSON.stringify(requested)} is not served by this plugin`);
  if (binding.route.models?.length && !binding.route.models.includes(resolved.declared)) throw new NativeError(400, `model ${JSON.stringify(requested)} is not allowed on this route`);
  if (result['action'] !== undefined && typeof result['action'] !== 'string') throw new NativeError(400, 'Invalid request');
  const requestBody = result['requestBody'];
  if (requestBody !== undefined && (requestBody === null || typeof requestBody !== 'object' || Array.isArray(requestBody))) throw new NativeError(400, 'Invalid request');
  return {
    kind: 'submit',
    model: resolved.model,
    action: typeof result['action'] === 'string' && result['action'].trim() !== '' ? result['action'].trim() : binding.route.action ?? '',
    taskIds: [],
    requestBody: requestBody as Record<string, unknown> | undefined,
    originTaskIds: originTaskIds(result['originTaskIds']),
  };
}

function originTaskIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw new NativeError(400, 'origin task ids are invalid');
  const ids = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || [...item.trim()].length > 128) throw new NativeError(400, 'origin task ids are invalid');
    ids.add(item.trim());
  }
  return [...ids];
}

function bodyModel(body: Record<string, any>): string {
  return typeof body['value']?.['model'] === 'string' ? body['value']['model'] : '';
}

function stringModel(properties: unknown): string {
  return properties !== null && typeof properties === 'object' && !Array.isArray(properties)
    && typeof (properties as Record<string, unknown>)['model'] === 'string'
    ? (properties as Record<string, string>)['model']
    : '';
}

function requestWithModel(body: Record<string, any>, model: string): Record<string, unknown> {
  if (body['kind'] === 'json') return { ...object(body['value']), model };
  const result: Record<string, unknown> = { model };
  for (const [key, values] of Object.entries(object(body['fields']))) {
    if (Array.isArray(values) && values.length === 1 && typeof values[0] === 'string') result[key] = values[0];
  }
  return result;
}

function writeNativeReply(res: Response, defaultStatus: number, value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, '__status')) {
    res.status(defaultStatus).json(value);
    return true;
  }
  const wrapper = value as Record<string, unknown>;
  const status = wrapper['__status'];
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) return false;
  const headers = wrapper['__headers'];
  if (headers !== undefined) {
    if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) return false;
    for (const [name, headerValue] of Object.entries(headers as Record<string, unknown>)) {
      if (!['location', 'retry-after'].includes(name.toLowerCase()) || typeof headerValue !== 'string' || /[\r\n]/.test(headerValue)) return false;
    }
  }
  for (const key of Object.keys(wrapper)) {
    if (!['__status', '__headers', '__body'].includes(key)) return false;
  }
  if (headers !== undefined) for (const [name, headerValue] of Object.entries(headers as Record<string, string>)) res.setHeader(name, headerValue);
  if (Object.hasOwn(wrapper, '__body')) res.status(status).json(wrapper['__body']);
  else res.status(status).end();
  return true;
}

function sanitizedError(status: number, detail: string, error?: unknown): { code: string; message: string; status: number; retryable: boolean } {
  if (error instanceof RelayError && ['request_rejected', 'request_plugin_failed'].includes(error.code)) {
    return { code: error.code, message: error.message, status, retryable: false };
  }
  const errors: Record<number, [string, string, boolean]> = {
    400: ['invalid_request', 'Invalid request', false],
    401: ['authentication_error', 'Authentication failed', false],
    403: ['permission_denied', 'Access denied', false],
    404: ['task_not_found', 'Task not found', false],
    409: ['request_conflict', 'Request conflict', false],
    429: ['rate_limit_exceeded', 'Too many requests', true],
  };
  const normalized = status >= 400 && status <= 599 ? status : 500;
  const [code, message, retryable] = errors[normalized] ?? [normalized >= 500 ? 'server_error' : 'invalid_request', normalized >= 500 ? 'Task request failed' : 'Invalid request', normalized >= 500];
  return { code, message: normalized < 500 && detail !== '' ? detail : message, status: normalized, retryable };
}

function relayStatus(error: unknown): number {
  if (error instanceof NativeError) return error.status;
  return error instanceof RelayError ? error.status : 500;
}

function requestSignal(req: Request, res: Response): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  req.once('aborted', abort);
  res.once('close', abort);
  controller.signal.addEventListener('abort', () => {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }, { once: true });
  return controller.signal;
}

function object(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}
