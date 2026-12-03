import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Task } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { REQUEST_ID_KEY } from '../common/request-id';
import { loadEnv } from '../config/env';
import { taskPrivateData, TaskRepository, TaskStatus, toOpenAIVideo } from '../model/task';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';
import { RoutingGeneration, type ProtocolBinding, type ProtocolOperation, type ResponsesMode } from '../plugin-runtime/routing';
import { internalError, invalidRequest, RelayError, taskError } from '../relay/errors';
import { assertPublicMediaUrl, publicMediaAddresses, requestPinnedMedia } from '../relay/upstream/openai-transport';
import { AsyncTaskPollingService } from './async-task-polling';
import { TaskArtifactAccessService } from './task-artifact-access';
import { TaskArtifactService } from './task-artifact';
import type { TaskUploadFile } from './task-adaptor';
import { TaskModelAliasService } from './task-model-alias';
import { decodeTaskBody, taskQueryValues, taskRequestHeaders, type TaskMultipartForm } from './task-request-body';
import { TaskSubmissionService, type TaskSubmissionOutcome } from './task-submission';
import { buildTaskView, taskResultRetrievable } from './task-view';
import type { RelayAccess } from './relay-access';

export { taskRequestHeaders as protocolRequestHeaders };

export function applyTaskOtherRatiosHeader(res: Response, ratios: unknown): void {
  res.setHeader('X-New-Api-Other-Ratios', marshal(ratios ?? {}, true));
}

/**
 * The original implementation presentTaskSubmission: a pinned openai_video/create endpoint renders the
 * OpenAI video object; every other task submission renders the host fallback
 * body built from the task row.
 */
export interface SubmittedVideo {
  outcome: TaskSubmissionOutcome;
  pinned: boolean;
}

const PROTOCOL_PATHS: Record<string, { protocol: 'openai_responses' | 'openai_video' | 'openai_image'; operation: ProtocolOperation }> = {
  'POST /v1/responses': { protocol: 'openai_responses', operation: 'create' },
  'POST /v1/videos': { protocol: 'openai_video', operation: 'create' },
  'POST /v1/video/generations': { protocol: 'openai_video', operation: 'create' },
  'POST /v1/images/generations': { protocol: 'openai_image', operation: 'generate' },
  'POST /v1/images/edits': { protocol: 'openai_image', operation: 'edit' },
};

const PROTOCOL_LIMITS = {
  maxEventsPerTick: 16,
  maxEventsBytes: 64 * 1024,
  maxEventBytes: 32 * 1024,
  maxEventDepth: 16,
  maxStateBytes: 16 * 1024,
  maxStateDepth: 16,
  maxOutputs: 64,
  maxTotalOutputBytes: 1024 * 1024,
  maxMessageBytes: 4 * 1024,
  maxMetadataValueBytes: 512,
  maxCodeBytes: 128,
};

class ProtocolHookAdmissionTimeout extends Error {
  override readonly name = 'ProtocolHookAdmissionTimeout';
}

class ProtocolObservationLimiter {
  private global = 0;
  private readonly plugins = new Map<string, number>();
  private readonly users = new Map<number, number>();
  private readonly tokens = new Map<number, number>();

  acquire(pluginKey: string, userId: number, tokenId: number): () => void {
    if (pluginKey.trim() === '' || userId <= 0 || tokenId <= 0) {
      throw new RelayError(401, { message: 'Authentication failed', type: 'authentication_error', param: '', code: 'authentication_error' });
    }
    const limits: Array<[number, string, Map<string | number, number>]> = [
      [128, 'global', new Map([['global', this.global]])],
      [32, 'plugin', this.plugins],
      [4, 'user', this.users],
      [2, 'token', this.tokens],
    ];
    const identities = [pluginKey.trim(), userId, tokenId];
    for (let index = 0; index < limits.length; index += 1) {
      const [limit, , counts] = limits[index];
      if ((counts.get(index === 0 ? 'global' : identities[index - 1]) ?? 0) >= limit) {
        throw new RelayError(429, { message: 'Too many active task observations', type: 'new_api_error', param: '', code: 'rate_limit_exceeded' });
      }
    }
    this.global += 1;
    this.increment(this.plugins, pluginKey.trim());
    this.increment(this.users, userId);
    this.increment(this.tokens, tokenId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.global -= 1;
      this.decrement(this.plugins, pluginKey.trim());
      this.decrement(this.users, userId);
      this.decrement(this.tokens, tokenId);
    };
  }

  private increment(counts: Map<string | number, number>, key: string | number): void {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  private decrement(counts: Map<string | number, number>, key: string | number): void {
    const next = (counts.get(key) ?? 1) - 1;
    if (next <= 0) counts.delete(key);
    else counts.set(key, next);
  }
}

interface SemanticEvent {
  type: 'progress' | 'output' | 'error';
  progress?: number;
  message?: string;
  data?: unknown;
  code?: string;
}

interface EventResult {
  events: SemanticEvent[];
  statePresent: boolean;
  state: unknown;
  done: boolean;
}

interface ResponsesOutput {
  id: string;
  type: 'message';
  status: string;
  role: 'assistant';
  content: Array<Record<string, unknown>>;
}

export interface PreparedTaskProtocol {
  requestId: string;
  requestForm: boolean;
  multipart?: TaskMultipartForm;
  generation: RoutingGeneration;
  binding: ProtocolBinding;
  candidates: LoadedPlugin[];
  plugin: LoadedPlugin;
  protocol: ProtocolBinding['protocol'];
  operation: ProtocolOperation;
  model: string;
  upstreamModel: string;
  action: string;
  request: Record<string, unknown>;
  requestBody: Record<string, unknown>;
  requestJson: boolean;
  files: TaskUploadFile[];
  fileContents: Record<string, Buffer>;
  originTaskIds: string[];
  requestPath: string;
  requestContext: Record<string, unknown>;
  stream: boolean;
  background: boolean;
}

@Injectable()
export class TaskProtocolService {
  private readonly env = loadEnv();
  private readonly observations = new ProtocolObservationLimiter();

  constructor(
    private readonly runtime: PluginRuntime,
    private readonly aliases: TaskModelAliasService,
    private readonly submission: TaskSubmissionService,
    private readonly tasks: TaskRepository,
    private readonly artifacts: TaskArtifactService,
    private readonly artifactAccess: TaskArtifactAccessService,
    private readonly polling: AsyncTaskPollingService,
  ) {}

  async prepare(req: Request, operation: ProtocolOperation | 'remix', defaultModel = '', access?: RelayAccess): Promise<PreparedTaskProtocol | null> {
    const endpoint = operation === 'remix'
      ? PROTOCOL_PATHS['POST /v1/videos']
      : PROTOCOL_PATHS[`${req.method} ${req.path}`];
    if (endpoint === undefined || endpoint.operation !== (operation === 'remix' ? 'create' : operation)) return null;
    const generation = this.runtime.currentGeneration();
    if (generation === null) return null;
    const hostPath = operation === 'remix' ? '/v1/videos' : req.path;
    const expectedOperation = operation === 'remix' ? 'create' : operation;
    if (!generation.protocolIndex.some((binding) => binding.method === req.method && binding.protocol === endpoint.protocol &&
      binding.operation === expectedOperation && binding.path === hostPath)) return null;
    const decoded = await decodeTaskBody(req);
    const multipart = decoded.body['kind'] === 'multipart' &&
      (endpoint.protocol === 'openai_video' && operation === 'create' || endpoint.protocol === 'openai_image' && operation === 'edit');
    if (decoded.body['kind'] !== 'json' && !multipart) {
      throw new RelayError(415, { message: 'Request body must be JSON', type: 'invalid_request_error', param: '', code: 'invalid_request' });
    }
    const model = (bodyField(decoded.body, 'model') || defaultModel).trim();
    if (model === '') return null;
    if (endpoint.protocol === 'openai_responses' && decoded.body['kind'] === 'json') {
      const value = object(decoded.body['value']);
      if (Object.hasOwn(value, 'stream') && typeof value['stream'] !== 'boolean') throw invalidRequest('stream must be a boolean');
    }

    let lookupModel = model;
    let pinnedModel = model;
    let mappedModel = '';
    const canonical = generation.canonicalModel(model);
    if (canonical !== null) {
      lookupModel = canonical;
      pinnedModel = canonical;
    } else {
      const alias = await this.aliases.lookup(generation, model);
      if (alias !== null) {
        lookupModel = alias.declared;
        pinnedModel = alias.alias;
        mappedModel = alias.declared;
      }
    }
    const requiredModes: ResponsesMode[] = [];
    const stream = bodyBooleanFlag(decoded.body, 'stream', endpoint.protocol === 'openai_responses');
    const background = bodyBooleanFlag(decoded.body, 'background', endpoint.protocol === 'openai_responses');
    if (endpoint.protocol === 'openai_responses') {
      if (stream) requiredModes.push('stream');
      if (background) requiredModes.push('background');
      if (!stream && !background) requiredModes.push('sync');
    }
    const unfiltered = generation.endpointCandidates(req.method, hostPath, lookupModel)
      .filter((binding) => binding.protocol === endpoint.protocol && binding.operation === (operation === 'remix' ? 'create' : operation));
    if (unfiltered.length === 0) return null;
    const candidates = unfiltered.filter((binding) => requiredModes.every((mode) => supportsMode(binding.plugin, binding.protocol, mode)));
    if (candidates.length === 0) throw invalidRequest(unsupportedProtocolFormMessage(unfiltered, endpoint.protocol, stream, background));
    if (access !== undefined) {
      const channel = await this.submission.preliminaryChannel(access, model, candidates.map((binding) => binding.plugin), hostPath);
      if (channel !== null && !this.submission.channelMatchesPlugin(channel, candidates[0].plugin)) return null;
    }
    const baseContext = {
      path: req.path,
      method: req.method,
      params: operation === 'remix' && typeof req.params['video_id'] === 'string' ? { video_id: req.params['video_id'] } : {},
      query: taskQueryValues(req),
      requestHeaders: taskRequestHeaders(req),
      body: decoded.body,
      protocol: endpoint.protocol,
      operation: operation === 'remix' ? 'create' : operation,
      model: pinnedModel,
      ...(mappedModel === '' ? {} : { upstreamModel: mappedModel }),
      stream,
    };
    const accepted: PreparedTaskProtocol[] = [];
    const failures: string[] = [];
    const rejected = new Map<string, string[]>();
    const durable = durableSignal();
    for (const binding of candidates) {
      const context = { ...baseContext, protocol: binding.protocol, operation: binding.operation };
      let value: unknown;
      try {
        value = await this.runtime.callPath(binding.plugin, ['protocols', binding.protocol, 'decodeRequest'], [context], {
          allowedHosts: [], signal: durable.signal,
        });
      } catch {
        value = null;
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        addRejection(rejected, failures, 'Invalid task protocol request', binding.plugin.key);
        continue;
      }
      const intent = value as Record<string, unknown>;
      let detail = '';
      if (intent['kind'] !== 'submit') detail = 'Invalid task protocol request';
      else if (typeof intent['model'] !== 'string' || intent['model'].trim() === '') detail = 'decoded request is missing a model';
      else if (intent['model'] !== pinnedModel || mappedModel === '' && !(binding.plugin.meta.models ?? []).includes(intent['model'])) {
        detail = `model ${JSON.stringify(intent['model'])} is not served by this plugin`;
      } else if (Object.hasOwn(intent, 'renderer')) detail = 'Invalid task protocol request';
      else if (intent['action'] !== undefined && typeof intent['action'] !== 'string') detail = 'Invalid task protocol request';
      else if (intent['requestBody'] !== undefined && (intent['requestBody'] === null || typeof intent['requestBody'] !== 'object' || Array.isArray(intent['requestBody']))) {
        detail = 'decoder returned an invalid task request body';
      }
      if (detail !== '') {
        addRejection(rejected, failures, detail, binding.plugin.key);
        continue;
      }
      const request = multipart
        ? { ...object(decoded.body['fields']) } as Record<string, unknown>
        : requestWithModel(decoded.body, pinnedModel);
      const requestBody = intent['requestBody'] === undefined
        ? requestWithModel(decoded.body, pinnedModel)
        : { ...(intent['requestBody'] as Record<string, unknown>) };
      const requestContext = intent['requestBody'] === undefined
        ? context
        : { ...context, requestBody };
      let originIds: string[];
      try {
        originIds = originTaskIds(intent['originTaskIds']);
        if (operation === 'remix') {
          const videoId = stringValue(req.params['video_id']).trim();
          if (videoId === '') throw new Error('missing origin task id');
          originIds = [...new Set([videoId, ...originIds])];
        }
      } catch {
        addRejection(rejected, failures, 'origin task ids are invalid', binding.plugin.key);
        continue;
      }
      accepted.push({
        requestId: String(req.res?.locals?.[REQUEST_ID_KEY] ?? ''),
        requestForm: multipart,
        multipart: decoded.form,
        generation,
        binding,
        candidates: [],
        plugin: binding.plugin,
        protocol: binding.protocol,
        operation: operation === 'remix' ? 'create' : operation,
        model: pinnedModel,
        upstreamModel: mappedModel,
        action: typeof intent['action'] === 'string' ? intent['action'] : '',
        request,
        requestBody,
        requestJson: decoded.body['kind'] === 'json',
        files: decoded.files,
        fileContents: decoded.fileContents,
        originTaskIds: originIds,
        requestPath: req.path,
        requestContext,
        stream,
        background,
      });
    }
    clearTimeout(durable.timer);
    if (accepted.length === 0) {
      const message = candidates.length > 1
        ? failures.map((failure) => `${rejected.get(failure)!.join(', ')}: ${failure}`).join('; ')
        : failures.join('; ');
      throw invalidRequest(message || 'Invalid task protocol request');
    }
    const result = accepted[0];
    result.candidates = accepted.map((entry) => entry.plugin);
    return result;
  }

  async refreshRequest(
    prepared: PreparedTaskProtocol,
    body: Record<string, unknown>,
    plugin: LoadedPlugin,
    signal: AbortSignal,
  ): Promise<{ requestBody: Record<string, unknown>; action: string; originTaskIds: string[]; model: string }> {
    const context = {
      ...prepared.requestContext,
      protocol: prepared.protocol,
      operation: prepared.operation,
      model: prepared.model,
      ...(prepared.upstreamModel === '' ? {} : { upstreamModel: prepared.upstreamModel }),
      body: prepared.requestForm
        ? { kind: 'multipart', fields: body, files: prepared.files }
        : { kind: 'json', value: body },
    };
    let value: unknown;
    try {
      value = await this.runtime.callPath(plugin, ['protocols', prepared.protocol, 'decodeRequest'], [context], {
        allowedHosts: [], signal,
      });
    } catch {
      throw invalidRequest('Invalid task protocol request');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalidRequest('Invalid task protocol request');
    const intent = value as Record<string, unknown>;
    if (intent['kind'] !== 'submit' || typeof intent['model'] !== 'string' || intent['model'] !== prepared.model ||
        prepared.upstreamModel === '' && !(plugin.meta.models ?? []).includes(intent['model']) ||
        Object.hasOwn(intent, 'renderer') || intent['action'] !== undefined && typeof intent['action'] !== 'string' ||
        intent['requestBody'] !== undefined && (intent['requestBody'] === null || typeof intent['requestBody'] !== 'object' || Array.isArray(intent['requestBody']))) {
      throw invalidRequest('Invalid task protocol request');
    }
    return {
      requestBody: intent['requestBody'] === undefined ? body : { ...(intent['requestBody'] as Record<string, unknown>) },
      action: typeof intent['action'] === 'string' && intent['action'].trim() !== '' ? intent['action'] : prepared.action,
      originTaskIds: prepared.originTaskIds,
      model: prepared.model,
    };
  }

  async decode(req: Request, operation: 'create' | 'remix', signal: AbortSignal, defaultModel = '', access?: RelayAccess): Promise<DecodedTaskProtocol> {
    const prepared = await this.prepare(req, operation, defaultModel, access);
    if (prepared === null) throw invalidRequest(operation === 'remix' ? 'No video task plugin is available' : 'No task plugin is available', 'platform');
    return {
      plugin: prepared.plugin,
      model: prepared.model,
      action: prepared.action,
      requestBody: prepared.requestBody,
      requestJson: prepared.requestJson,
      multipart: prepared.multipart,
      files: prepared.files,
      fileContents: prepared.fileContents,
      originTaskIds: prepared.originTaskIds,
    };
  }

  async submit(access: RelayAccess, prepared: PreparedTaskProtocol): Promise<TaskSubmissionOutcome> {
    const durable = durableSignal();
    try {
      return await this.submission.submit(access, {
        requestId: prepared.requestId,
        platform: prepared.plugin.key,
        pluginKey: prepared.plugin.key,
        pluginCandidates: prepared.candidates,
        generation: prepared.generation,
        action: prepared.action,
        request: prepared.request,
        requestBody: prepared.requestBody,
        requestModel: prepared.model,
        pinnedModel: prepared.model,
        refreshRequestOnAttempt: true,
        refreshRequest: (body, plugin) => this.refreshRequest(prepared, body, plugin, durable.controller.signal),
        files: prepared.files,
        fileContents: prepared.fileContents,
        originTaskIds: prepared.originTaskIds,
        requestHeaders: taskRequestHeadersFromContext(prepared.requestContext),
        requestPath: prepared.requestPath,
        requestJson: prepared.requestJson,
        requestForm: prepared.requestForm,
        multipart: prepared.multipart,
        format: prepared.protocol,
        retainResult: prepared.protocol !== 'openai_image',
        responsesBackground: prepared.protocol === 'openai_responses' && prepared.background,
      }, durable.controller.signal);
    } finally {
      clearTimeout(durable.timer);
    }
  }

  async submitVideo(req: Request, access: RelayAccess, operation: 'create' | 'remix', defaultModel = '', originTaskIds?: string[]): Promise<SubmittedVideo> {
    if (operation === 'remix') {
      // The original implementation remix is never pinned: the origin task locks the channel and the
      // platform resolves from its channel type via taskPluginKeys.
      return { outcome: await this.submitGenericVideo(req, access, operation, defaultModel, originTaskIds), pinned: false };
    }
    const prepared = await this.prepare(req, operation, defaultModel, access);
    if (prepared !== null) return { outcome: await this.submit(access, prepared), pinned: true };
    return { outcome: await this.submitGenericVideo(req, access, operation, defaultModel, originTaskIds), pinned: false };
  }

  /**
   * RelayTaskSubmit for unclaimed video traffic: no plugin is pinned up
   * front, Distribute picks any channel serving the model, and the platform
   * is derived from the channel type afterwards. The response presenter is
   * the host fallback body, not the OpenAI video object.
   */
  private async submitGenericVideo(req: Request, access: RelayAccess, operation: 'create' | 'remix', defaultModel: string, originTaskIds?: string[]): Promise<TaskSubmissionOutcome> {
    const decoded = await decodeTaskBody(req);
    // The original implementation's generic path validates with UnmarshalBodyReusable: JSON bodies only,
    // multipart traffic is rejected. Claimed uploads go through prepare() above.
    if (decoded.body['kind'] !== 'json') {
      throw taskError(400, 'invalid_request', 'Request body must be JSON');
    }
    const videoId = operation === 'remix' ? stringValue(req.params['video_id']).trim() : '';
    // The original implementation overwrites info.Action to "image_to_video" for generic submissions
    // via storeTaskRequest, which would break plugins checking
    // ctx.action === "remix"; keep the remix action instead.
    const request = { ...object(decoded.body['value']) };
    const durable = durableSignal();
    try {
      return await this.submission.submit(access, {
        requestId: String(req.res?.locals?.[REQUEST_ID_KEY] ?? ''),
        platform: '',
        generation: this.runtime.currentGeneration() ?? undefined,
        action: operation === 'remix' ? 'remix' : 'image_to_video',
        request,
        requestBody: request,
        requestModel: (defaultModel || bodyField(decoded.body, 'model')).trim(),
        requestHeaders: taskRequestHeaders(req),
        requestPath: req.path,
        requestJson: true,
        files: decoded.files,
        fileContents: decoded.fileContents,
        originTaskIds: operation === 'remix' && videoId !== '' ? [...new Set([videoId, ...originTaskIds ?? []])] : originTaskIds,
        ...(videoId === '' ? {} : { originTaskId: videoId }),
      }, durable.controller.signal);
    } finally {
      clearTimeout(durable.timer);
    }
  }

  async executeResponses(req: Request, res: Response, access: RelayAccess, clientSignal: AbortSignal, selected?: PreparedTaskProtocol | null): Promise<void> {
    const prepared = selected === undefined ? await this.prepare(req, 'create', '', access) : selected;
    if (prepared === null) throw new RelayError(501, { message: 'Responses task protocol is not implemented', type: 'new_api_error', param: '', code: 'api_not_implemented' });
    const release = this.observations.acquire(prepared.plugin.key, access.user.id, access.token.id);
    try {
      const outcome = await this.submit(access, prepared);
      if (clientSignal.aborted || res.destroyed) return;
      if (outcome.task.user_id !== access.user.id || outcome.task.platform !== prepared.plugin.key) throw protocolError();
      const executing = this.executingPlugin(outcome.task, prepared);
      const effectiveRequest = outcome.effectiveRequest ?? prepared.requestBody;
      const effective = {
        ...prepared,
        plugin: executing,
        binding: { ...prepared.binding, plugin: executing },
        request: outcome.effectiveRequest ?? prepared.request,
        requestBody: effectiveRequest,
        requestContext: {
          ...prepared.requestContext,
          body: { kind: 'json', value: effectiveRequest },
          requestBody: effectiveRequest,
          requestHeaders: outcome.effectiveRequestHeaders ?? prepared.requestContext['requestHeaders'],
        },
      };
      const machine = new ResponsesMachine(outcome.task, effective.model, effective.background);
      if (prepared.background && !prepared.stream) {
        res.status(200).json(machine.pending(outcome.task.status));
        return;
      }
      if (prepared.stream) await this.streamResponses(req, res, access, outcome.task, effective, machine, clientSignal);
      else await this.waitResponses(req, res, access, outcome.task, effective, machine, clientSignal);
    } finally {
      release();
    }
  }

  async retrieveResponse(req: Request, res: Response, access: RelayAccess, responseId: string, signal: AbortSignal): Promise<void> {
    if (!responseId.startsWith('resp_')) throw responseNotFound(responseId);
    const taskId = `task_${responseId.slice(5)}`;
    const task = await this.tasks.findOwnerTask(access.user.id, taskId, signal);
    if (task === null || !taskResultRetrievable(task)) throw responseNotFound(responseId);
    const plugin = this.taskPlugin(task, 'openai_responses');
    if (plugin === null) throw responseNotFound(responseId);
    const properties = object(task.properties);
    const model = stringValue(properties['origin_model_name']);
    const machine = new ResponsesMachine(task, model, taskPrivateData(task.private_data).responses_background === true);
    if (task.status === TaskStatus.Failure) {
      res.status(200).json(machine.finalResponse(null, task.status));
      return;
    }
    if (task.status !== TaskStatus.Success) {
      res.status(200).json(machine.pending(task.status));
      return;
    }
    const generation = this.runtime.currentGeneration();
    const binding: ProtocolBinding = {
      plugin, protocol: 'openai_responses', operation: 'retrieve', method: 'GET',
      path: '/v1/responses/:response_id', supports: [], models: plugin.meta.models ?? [],
    };
    const prepared: PreparedTaskProtocol = {
      requestId: '',
      requestForm: false,
      generation: generation ?? emptyGeneration(), binding, candidates: [plugin], plugin,
      protocol: 'openai_responses', operation: 'retrieve', model, upstreamModel: '', action: '',
      request: {}, requestBody: {}, requestJson: false, files: [], fileContents: {}, originTaskIds: [],
      requestPath: req.path, stream: false, background: machine.isBackground,
      requestContext: {
        path: req.path, method: 'GET', params: { response_id: responseId }, query: taskQueryValues(req),
        requestHeaders: taskRequestHeaders(req), body: { kind: 'none' }, protocol: 'openai_responses',
        operation: 'retrieve', model, stream: false,
      },
    };
    try {
      if (supportsMode(plugin, 'openai_responses', 'sync') || supportsMode(plugin, 'openai_responses', 'background')) {
        const payload = await this.callProtocolHook(plugin, ['protocols', 'openai_responses', 'renderFinal'], [
          await this.rendererContext(prepared, task, signal), buildTaskView(task),
        ], signal);
        res.status(200).json(machine.finalResponse(payload, task.status));
        return;
      }
      const result = decodeEventResult(await this.callProtocolHook(plugin, ['protocols', 'openai_responses', 'renderEvents'], [
        await this.rendererContext(prepared, task, signal), buildTaskView(task),
      ], signal));
      res.status(200).json(machine.finalFromEvents(result, task.status));
    } catch {
      res.status(200).json(machine.failureResponse(task.status));
    }
  }

  async executeImage(req: Request, res: Response, access: RelayAccess, operation: 'generate' | 'edit', clientSignal: AbortSignal, selected?: PreparedTaskProtocol | null): Promise<void> {
    try {
      await this.executeImageRequest(req, res, access, operation, clientSignal, selected);
    } catch (error) {
      if (clientSignal.aborted || res.destroyed || res.headersSent) return;
      const status = error instanceof RelayError && error.status >= 400 && error.status <= 599 ? error.status : 500;
      let code = error instanceof RelayError ? error.code : 'task_protocol_error';
      let message = error instanceof RelayError ? error.message : 'Task protocol request failed';
      if (typeof message === 'string') {
        try {
          const upstream = unmarshal(message);
          if (upstream !== null && typeof upstream === 'object' && !Array.isArray(upstream)) {
            const value = upstream as Record<string, unknown>;
            if (typeof value['message'] === 'string' && value['message'].trim() !== '') message = value['message'];
            if (typeof value['code'] === 'string' && value['code'].trim() !== '') code = value['code'];
          }
        } catch {}
      }
      res.status(status).json({ error: {
        message,
        type: status < 500 ? 'invalid_request_error' : 'new_api_error',
        code,
      } });
    }
  }

  private async executeImageRequest(req: Request, res: Response, access: RelayAccess, operation: 'generate' | 'edit', clientSignal: AbortSignal, selected?: PreparedTaskProtocol | null): Promise<void> {
    const prepared = selected === undefined ? await this.prepare(req, operation, '', access) : selected;
    if (prepared === null) throw new RelayError(501, { message: 'Image task protocol is not implemented', type: 'new_api_error', param: '', code: 'api_not_implemented' });
    const outcome = await this.submit(access, prepared);
    if (clientSignal.aborted || res.destroyed) return;
    if (outcome.task.user_id !== access.user.id || outcome.task.platform !== prepared.plugin.key) throw protocolError();
    const executing = this.executingPlugin(outcome.task, prepared);
    const effectiveRequest = outcome.effectiveRequest ?? prepared.requestBody;
    const effective = {
      ...prepared,
      plugin: executing,
      binding: { ...prepared.binding, plugin: executing },
      request: outcome.effectiveRequest ?? prepared.request,
      requestBody: effectiveRequest,
      requestJson: outcome.effectiveRequestJson ?? prepared.requestJson,
      requestContext: {
        ...prepared.requestContext,
        body: outcome.effectiveRequestJson === false
          ? { kind: 'multipart', fields: outcome.effectiveRequestForm ?? prepared.request, files: prepared.files }
          : { kind: 'json', value: effectiveRequest },
        requestBody: effectiveRequest,
        requestHeaders: outcome.effectiveRequestHeaders ?? prepared.requestContext['requestHeaders'],
      },
    };
    let task = outcome.task;
    const deadline = Date.now() + this.protocolTimeoutMs();
    while (task.status !== TaskStatus.Success && task.status !== TaskStatus.Failure) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new RelayError(504, { message: `image generation is still running; task ${task.task_id} settles when it completes`, type: 'new_api_error', param: '', code: 'task_timeout' });
      await abortableDelay(Math.min(3000, remaining), clientSignal);
      try {
        await this.polling.pollTask(task, clientSignal, executing);
      } catch (error) {
        if (clientSignal.aborted) throw error;
        continue;
      }
      const current = await this.tasks.findById(task.id, clientSignal);
      if (current === null) throw internalError();
      task = current;
    }
    if (clientSignal.aborted) throw requestCancelled();
    if (task.status === TaskStatus.Failure) {
      throw new RelayError(400, { message: task.fail_reason.trim() || 'image generation failed', type: 'invalid_request_error', param: '', code: 'image_generation_failed' });
    }
    let rendered: unknown;
    try {
      rendered = await this.callProtocolHook(executing, ['protocols', 'openai_image', 'render'], [
        effective.requestContext, buildTaskView(task),
      ], clientSignal);
    } catch {
      throw protocolError();
    }
    if (rendered === null || typeof rendered !== 'object' || Array.isArray(rendered) || !Array.isArray((rendered as Record<string, unknown>)['data'])) throw protocolError();
    const response = rendered as Record<string, unknown>;
    if (!Object.hasOwn(response, 'created')) {
      response['created'] = Number(task.created_at === 0n ? task.submit_time || BigInt(Math.floor(Date.now() / 1000)) : task.created_at);
    }
    if (bodyField(effective.requestContext as Record<string, any>, 'response_format') === 'b64_json') {
      for (const raw of response['data'] as unknown[]) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const item = raw as Record<string, unknown>;
        const url = stringValue(item['url']);
        if (url === '' || stringValue(item['b64_json']) !== '') continue;
        try {
          const downloaded = await this.downloadImage(url, clientSignal);
          item['b64_json'] = downloaded.toString('base64');
        } catch {}
      }
    }
    res.status(200).json(response);
  }

  async render(task: Task, signal: AbortSignal, req?: Request): Promise<Record<string, unknown>> {
    const plugin = this.taskPlugin(task, 'openai_video');
    if (plugin === null) throw new RelayError(501, { message: 'OpenAI video rendering is not implemented for this task platform', type: 'new_api_error', param: '', code: 'api_not_implemented' });
    const generation = this.runtime.currentGeneration() ?? emptyGeneration();
    const properties = object(task.properties);
    const model = stringValue(properties['origin_model_name']);
    const binding: ProtocolBinding = {
      plugin, protocol: 'openai_video', operation: 'retrieve', method: 'GET', path: '/v1/videos/:task_id',
      supports: [], models: plugin.meta.models ?? [],
    };
    const prepared: PreparedTaskProtocol = {
      requestId: '',
      requestForm: false,
      generation, binding, candidates: [plugin], plugin, protocol: 'openai_video', operation: 'retrieve',
      model, upstreamModel: '', action: '', request: {}, requestBody: {}, requestJson: false, files: [], fileContents: {},
      originTaskIds: [], requestPath: req?.path ?? `/v1/videos/${task.task_id}`, stream: false, background: false,
      requestContext: {
        path: req?.path ?? `/v1/videos/${task.task_id}`, method: 'GET',
        params: { task_id: task.task_id }, query: req === undefined ? {} : taskQueryValues(req),
        requestHeaders: req === undefined ? { 'Content-Type': '', Accept: '' } : taskRequestHeaders(req),
        body: { kind: 'none' }, protocol: 'openai_video', operation: 'retrieve', model, stream: false,
      },
    };
    let rendered: unknown;
    try {
      rendered = await this.callProtocolHook(plugin, ['protocols', 'openai_video', 'render'], [
        prepared.requestContext, buildTaskView(task),
      ], signal);
    } catch {
      throw protocolError();
    }
    if (rendered === null || typeof rendered !== 'object' || Array.isArray(rendered)) throw protocolError();
    const result = { ...(rendered as Record<string, unknown>) };
    delete result['task_id'];
    for (const [key, value] of Object.entries(toOpenAIVideo(task))) {
      if (key === 'completed_at' && value === undefined) delete result[key];
      else result[key] = value;
    }
    return result;
  }

  private async streamResponses(req: Request, res: Response, access: RelayAccess, initial: Task, prepared: PreparedTaskProtocol, machine: ResponsesMachine, signal: AbortSignal): Promise<void> {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (!writeSse(res, machine.created())) return;
    const timeout = this.protocolTimeoutMs();
    const deadline = Date.now() + timeout;
    const streamController = new AbortController();
    const streamTimeout = setTimeout(() => streamController.abort(), timeout);
    const streamSignal = AbortSignal.any([signal, streamController.signal]);
    const heartbeatTimer = setInterval(() => {
      if (!writeSseRaw(res, ': PING\n\n')) streamController.abort();
    }, this.protocolHeartbeatMs() * 1000);
    let lastStatus = initial.status;
    try {
      let previousPresent = false;
      let previous: unknown;
      let tick = 0;
      while (true) {
        if (signal.aborted || res.destroyed) return;
        if (Date.now() >= deadline) {
          writeSse(res, machine.timeout(lastStatus));
          res.end();
          return;
        }
        const loadTimeout = Math.min(5000, this.protocolHeartbeatMs() * 500, Math.max(1, deadline - Date.now()));
        const loadController = new AbortController();
        const loadTimer = setTimeout(() => loadController.abort(), loadTimeout);
        const task = await this.tasks.findPluginTask(access.user.id, prepared.plugin.key, initial.task_id,
          AbortSignal.any([streamSignal, loadController.signal])).catch((error: unknown) => {
            if (Date.now() >= deadline) return null;
            if (loadController.signal.aborted && !streamSignal.aborted) return undefined;
            throw error;
          }).finally(() => clearTimeout(loadTimer));
        if (task === undefined) {
          await abortableDelay(Math.min(tickDelay(initial.task_id, tick, this.protocolTickMs(), this.env.tasks.taskPluginProtocolTickJitterMilliseconds) + this.protocolTickMs(), Math.max(0, deadline - Date.now())), streamSignal);
          tick += 1;
          continue;
        }
        if (task === null) {
          if (Date.now() >= deadline) writeSse(res, machine.timeout(lastStatus));
          else writeSse(res, machine.failure(lastStatus, 'The task could not be observed.'));
          res.end();
          return;
        }
        lastStatus = task.status;
        const hookStarted = Date.now();
        let result: EventResult;
        try {
          const args: unknown[] = [await this.rendererContext(prepared, task, streamSignal), buildTaskView(task)];
          if (previousPresent) args.push(previous ?? null);
          result = decodeEventResult(await this.callProtocolHook(prepared.plugin, ['protocols', 'openai_responses', 'renderEvents'], args, streamSignal));
        } catch (error) {
          if (signal.aborted || res.destroyed) return;
          if (Date.now() >= deadline) writeSse(res, machine.timeout(lastStatus));
          else if (error instanceof ProtocolHookAdmissionTimeout) {
            await abortableDelay(Math.min(tickDelay(initial.task_id, tick, this.protocolTickMs(), this.env.tasks.taskPluginProtocolTickJitterMilliseconds) + this.protocolTickMs(), Math.max(0, deadline - Date.now())), streamSignal);
            tick += 1;
            continue;
          } else writeSse(res, machine.failure(lastStatus, 'The task could not be observed.'));
          if (!(error instanceof ProtocolHookAdmissionTimeout)) { res.end(); return; }
          continue;
        }
        const events = machine.apply(result, task.status);
        for (const event of events) if (!writeSse(res, event)) return;
        if (events.some((event) => ['response.completed', 'response.failed', 'response.incomplete'].includes(event['type'] as string))) {
          res.end();
          return;
        }
        if (result.statePresent) { previousPresent = true; previous = result.state; }
        const now = Date.now();
        if (now >= deadline) {
          writeSse(res, machine.timeout(lastStatus));
          res.end();
          return;
        }
        let delay = tickDelay(initial.task_id, tick, this.protocolTickMs(), this.env.tasks.taskPluginProtocolTickJitterMilliseconds);
        if (Date.now() - hookStarted > this.protocolTickMs()) delay += this.protocolTickMs();
        await abortableDelay(Math.min(delay, Math.max(0, deadline - now)), streamSignal);
        tick += 1;
      }
    } catch {
      if (signal.aborted || res.destroyed) return;
      if (Date.now() >= deadline) writeSse(res, machine.timeout(lastStatus));
      else writeSse(res, machine.failure(lastStatus, 'The task could not be observed.'));
      res.end();
    } finally {
      clearInterval(heartbeatTimer);
      clearTimeout(streamTimeout);
    }
  }

  private async waitResponses(req: Request, res: Response, access: RelayAccess, initial: Task, prepared: PreparedTaskProtocol, machine: ResponsesMachine, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.protocolTimeoutMs();
    let tick = 0;
    let lastStatus = initial.status;
    while (true) {
      if (signal.aborted) return;
      const loadController = new AbortController();
      const loadSignal = AbortSignal.any([signal, loadController.signal]);
      const loadTimer = setTimeout(() => loadController.abort(), Math.min(5000, this.protocolHeartbeatMs() * 500, Math.max(1, deadline - Date.now())));
      let task: Task | null;
      let overloaded = false;
      try {
        task = await this.tasks.findPluginTask(access.user.id, prepared.plugin.key, initial.task_id, loadSignal);
      } catch (error) {
        if (signal.aborted) return;
        if (Date.now() >= deadline) { res.status(200).json(machine.timeoutResponse(lastStatus)); return; }
        if (!loadController.signal.aborted) { res.status(200).json(machine.failureResponse(lastStatus)); return; }
        task = null;
        overloaded = true;
      } finally {
        clearTimeout(loadTimer);
      }
      if (!overloaded) {
        if (task === null) { res.status(200).json(machine.failureResponse(lastStatus)); return; }
        lastStatus = task.status;
        if (task.status === TaskStatus.Success || task.status === TaskStatus.Failure) {
          if (task.status === TaskStatus.Failure) { res.status(200).json(machine.finalResponse(null, task.status)); return; }
          try {
            const payload = await this.callProtocolHook(prepared.plugin, ['protocols', 'openai_responses', 'renderFinal'], [
              await this.rendererContext(prepared, task, signal), buildTaskView(task),
            ], signal);
            res.status(200).json(machine.finalResponse(payload, task.status));
          } catch (error) {
            if (signal.aborted) return;
            if (Date.now() >= deadline) { res.status(200).json(machine.timeoutResponse(lastStatus)); return; }
            if (!(error instanceof ProtocolHookAdmissionTimeout)) {
              res.status(200).json(machine.failureResponse(lastStatus));
              return;
            }
            overloaded = true;
          }
          if (!overloaded) return;
        }
      }
      const delay = tickDelay(initial.task_id, tick, this.protocolTickMs(), this.env.tasks.taskPluginProtocolTickJitterMilliseconds) + (overloaded ? this.protocolTickMs() : 0);
      tick += 1;
      const remaining = deadline - Date.now();
      if (remaining <= 0) { res.status(200).json(machine.timeoutResponse(lastStatus)); return; }
      try {
        await abortableDelay(Math.min(delay, remaining), signal);
      } catch {
        if (Date.now() >= deadline) res.status(200).json(machine.timeoutResponse(lastStatus));
        return;
      }
    }
  }

  private async callProtocolHook(plugin: LoadedPlugin, path: string[], args: unknown[], signal: AbortSignal): Promise<unknown> {
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    let timer: NodeJS.Timeout | undefined;
    const admission = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProtocolHookAdmissionTimeout());
      }, 5000);
    });
    try {
      return await Promise.race([
        this.runtime.callPath(plugin, path, args, { allowedHosts: [], signal: combined }),
        admission,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async rendererContext(prepared: PreparedTaskProtocol, task: Task, signal: AbortSignal): Promise<Record<string, unknown>> {
    const context = { ...prepared.requestContext };
    if (task.status !== TaskStatus.Success) return context;
    const artifacts = await this.artifacts.project(task, signal, prepared.plugin);
    const projected: Record<string, unknown> = {};
    for (const artifact of artifacts) {
      projected[artifact.key] = {
        key: artifact.key,
        type: artifact.type,
        url: await this.artifactAccess.contentUrl(task.task_id, artifact.key),
        ...(artifact.mime_type === undefined ? {} : { mimeType: artifact.mime_type }),
      };
    }
    context['artifacts'] = projected;
    return context;
  }

  private executingPlugin(task: Task, prepared: PreparedTaskProtocol): LoadedPlugin {
    const metadata = object(taskPrivateData(task.private_data).execution?.task_plugin);
    return prepared.candidates.find((plugin) => plugin.key === metadata['key'] && plugin.version === metadata['version']) ?? prepared.plugin;
  }

  private taskPlugin(task: Task, protocol: PreparedTaskProtocol['protocol']): LoadedPlugin | null {
    const privateData = taskPrivateData(task.private_data);
    const metadata = object(privateData.execution?.task_plugin);
    const platform = task.platform.split('@')[0];
    const key = stringValue(privateData.expected_task_plugin_key) || stringValue(metadata['key']) || (platform === 'sunoapi' ? 'suno' : platform);
    const plugin = this.runtime.currentGeneration()?.get(key) ?? null;
    return plugin !== null && claimsProtocol(plugin, protocol) ? plugin : null;
  }

  private async downloadImage(url: string, signal: AbortSignal): Promise<Buffer> {
    let target = new URL(url);
    assertPublicMediaUrl(target);
    if (target.hash !== '' || target.host === '') throw new Error('invalid image URL');
    const chunks: Buffer[] = [];
    let size = 0;
    const limit = Math.max(1, this.env.relay.maxFileDownloadMb) * 1024 * 1024;
    for (let redirects = 0; redirects <= 10; redirects += 1) {
      const addresses = await publicMediaAddresses(target);
      const response = await requestPinnedMedia(target, addresses, signal, 'GET', { Accept: '*/*' });
      const location = response.headers['location'];
      if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0) || typeof location !== 'string') {
        if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
          response.destroy();
          throw new Error('image download failed');
        }
        for await (const chunk of response) {
          size += chunk.length;
          if (size > limit) { response.destroy(); throw new Error('image download too large'); }
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      }
      response.resume();
      if (redirects === 10) { response.destroy(); throw new Error('too many image redirects'); }
      const previousProtocol = target.protocol;
      target = new URL(location, target);
      assertPublicMediaUrl(target);
      if (target.hash !== '' || previousProtocol === 'https:' && target.protocol !== 'https:') throw new Error('invalid image redirect');
    }
    throw new Error('too many image redirects');
  }

  private protocolTimeoutMs(): number {
    return Math.max(1, this.env.tasks.taskPluginProtocolTimeoutSeconds || 600) * 1000;
  }

  private protocolTickMs(): number {
    return Math.max(1, this.env.tasks.taskPluginProtocolTickMilliseconds || 2000);
  }

  private protocolHeartbeatMs(): number {
    return Math.max(1, this.env.tasks.taskPluginProtocolHeartbeatSeconds || 15);
  }
}

export interface DecodedTaskProtocol {
  plugin: LoadedPlugin;
  model: string;
  action: string;
  requestBody: Record<string, unknown>;
  requestJson: boolean;
  multipart?: TaskMultipartForm;
  files: TaskUploadFile[];
  fileContents: Record<string, Buffer>;
  originTaskIds: string[];
}

class ResponsesMachine {
  readonly responseId: string;
  private nextSequence = 0;
  private started = false;
  private terminal = false;
  private status = 'in_progress';
  private metadata: Record<string, string>;
  private outputs: ResponsesOutput[] = [];
  private totalOutputBytes = 0;
  private usage: Record<string, unknown> | null = null;

  constructor(private readonly task: Task, private readonly model: string, private readonly background: boolean) {
    this.responseId = `resp_${task.task_id.replace(/^task_/, '')}`;
    this.metadata = {
      task_id: task.task_id,
      task_status: 'queued',
      retrieval_path: `/v1/responses/${this.responseId}`,
    };
  }

  get isBackground(): boolean { return this.background; }

  pending(taskStatus: string): Record<string, unknown> {
    const mapped = responseStatus(taskStatus);
    const status = mapped === 'queued' || mapped === 'in_progress' ? mapped : 'in_progress';
    return {
      id: this.responseId,
      object: 'response',
      created_at: Number(this.task.created_at === 0n ? this.task.submit_time : this.task.created_at),
      status,
      background: this.background,
      completed_at: null,
      error: null,
      incomplete_details: null,
      model: this.model,
      output: [],
      usage: null,
      metadata: {
        task_id: this.task.task_id,
        task_status: status,
        retrieval_path: `/v1/responses/${this.responseId}`,
      },
    };
  }

  created(): Record<string, unknown> {
    if (this.started || this.terminal) throw new Error('response already started');
    this.started = true;
    return this.event({ type: 'response.created', response: this.snapshot(this.status, null) });
  }

  apply(result: EventResult, taskStatus: string): Array<Record<string, unknown>> {
    if (!this.started || this.terminal) throw new Error('response already terminal');
    if (taskStatus.trim().toUpperCase() === 'FAILURE') {
      this.metadata['task_status'] = 'failed';
      return [this.fail('The task failed.')];
    }
    const texts = new Map<number, string>();
    let additionalBytes = 0;
    let additionalOutputs = 0;
    for (const [index, event] of result.events.entries()) {
      if (event.type === 'progress') {
        if (event.progress !== undefined && (!Number.isFinite(event.progress) || event.progress < 0 || event.progress > 100)) throw new Error('invalid progress');
        if (event.message !== undefined && Buffer.byteLength(event.message) > PROTOCOL_LIMITS.maxMetadataValueBytes) throw new Error('progress message too large');
      } else if (event.type === 'output') {
        const text = outputText(event.data);
        if (Buffer.byteLength(text) > PROTOCOL_LIMITS.maxEventBytes) throw new Error('output too large');
        texts.set(index, text);
        additionalBytes += Buffer.byteLength(text);
        additionalOutputs += 1;
      } else if (event.message === undefined || event.message.trim() === '') throw new Error('error message required');
    }
    if (this.outputs.length + additionalOutputs > PROTOCOL_LIMITS.maxOutputs || this.totalOutputBytes + additionalBytes > PROTOCOL_LIMITS.maxTotalOutputBytes) throw new Error('output limit exceeded');
    this.metadata['task_status'] = responseStatus(taskStatus);
    const events: Array<Record<string, unknown>> = [];
    for (const [index, semantic] of result.events.entries()) {
      if (semantic.type === 'progress') {
        if (semantic.progress !== undefined) this.metadata['task_progress'] = String(semantic.progress);
        if (semantic.message !== undefined) this.metadata['task_message'] = semantic.message;
        if (this.outputs.length === 0) {
          const response = this.snapshot(this.status, null);
          response['output'] = [];
          events.push(this.event({ type: 'response.in_progress', response }));
        }
      } else if (semantic.type === 'output') events.push(...this.appendOutput(texts.get(index)!));
      else {
        events.push(this.fail('The task failed.'));
        return events;
      }
    }
    if (taskStatus.trim().toUpperCase() === 'SUCCESS') events.push(this.complete());
    else if (taskStatus.trim().toUpperCase() === 'FAILURE') events.push(this.fail('The task failed.'));
    else if (result.done) events.push(this.incomplete());
    return events;
  }

  failure(taskStatus: string, message = 'The task could not be observed.'): Record<string, unknown> {
    this.metadata['task_status'] = responseStatus(taskStatus);
    return this.fail(message);
  }

  timeout(taskStatus: string): Record<string, unknown> {
    this.metadata['task_status'] = responseStatus(taskStatus);
    return this.incomplete();
  }

  finalResponse(payload: unknown, taskStatus: string): Record<string, unknown> {
    if (this.started || this.terminal) throw new Error('response already started');
    if (taskStatus.trim().toUpperCase() === 'FAILURE') {
      this.terminal = true;
      this.status = 'failed';
      this.metadata['task_status'] = 'failed';
      return this.snapshot(this.status, { code: 'server_error', message: 'The task failed.' });
    }
    if (taskStatus.trim().toUpperCase() !== 'SUCCESS') throw new Error('final response requires terminal task');
    const response = canonicalFinalResponse(payload, this.task.task_id);
    this.terminal = true;
    this.status = 'completed';
    this.metadata['task_status'] = 'completed';
    this.usage = zeroUsage();
    response['id'] = this.responseId;
    response['object'] = 'response';
    response['created_at'] = Number(this.task.created_at === 0n ? this.task.submit_time : this.task.created_at);
    response['status'] = 'completed';
    response['error'] = null;
    response['incomplete_details'] = null;
    response['model'] = this.model;
    response['metadata'] = this.finalMetadata(response['metadata']);
    response['usage'] = zeroUsage();
    delete response['sequence_number'];
    return response;
  }

  finalFromEvents(result: EventResult, taskStatus: string): Record<string, unknown> {
    const scratch = new ResponsesMachine(this.task, this.model, this.background);
    scratch.started = true;
    scratch.apply(result, taskStatus);
    if (!scratch.terminal || scratch.status !== 'completed') throw new Error('renderEvents did not complete');
    return scratch.snapshot(scratch.status, null);
  }

  failureResponse(taskStatus: string): Record<string, unknown> {
    this.status = 'failed';
    this.metadata['task_status'] = responseStatus(taskStatus);
    this.terminal = true;
    return this.snapshot(this.status, { code: 'server_error', message: 'The task could not be observed.' });
  }

  timeoutResponse(taskStatus: string): Record<string, unknown> {
    this.status = 'queued';
    this.metadata['task_status'] = responseStatus(taskStatus) || 'queued';
    this.terminal = true;
    return this.snapshot(this.status, null);
  }

  private appendOutput(text: string): Array<Record<string, unknown>> {
    const outputIndex = this.outputs.length;
    const itemId = `msg_${this.task.task_id}_${outputIndex}`;
    const contentId = `content_${this.task.task_id}_${outputIndex}`;
    const completed: ResponsesOutput = {
      id: itemId, type: 'message', status: 'completed', role: 'assistant',
      content: [{ id: contentId, type: 'output_text', text, annotations: [], logprobs: [] }],
    };
    this.outputs.push(completed);
    this.totalOutputBytes += Buffer.byteLength(text);
    return [
      this.event({ type: 'response.output_item.added', output_index: outputIndex, item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } }),
      this.event({ type: 'response.content_part.added', output_index: outputIndex, content_index: 0, item_id: itemId, part: { id: contentId, type: 'output_text', text: '', annotations: [], logprobs: [] } }),
      this.event({ type: 'response.output_text.delta', output_index: outputIndex, content_index: 0, item_id: itemId, delta: text, logprobs: [] }),
      this.event({ type: 'response.output_text.done', output_index: outputIndex, content_index: 0, item_id: itemId, text, logprobs: [] }),
      this.event({ type: 'response.content_part.done', output_index: outputIndex, content_index: 0, item_id: itemId, part: completed.content[0] }),
      this.event({ type: 'response.output_item.done', output_index: outputIndex, item: completed }),
    ];
  }

  private complete(): Record<string, unknown> {
    this.status = 'completed';
    this.metadata['task_status'] = 'completed';
    this.usage = zeroUsage();
    this.terminal = true;
    return this.event({ type: 'response.completed', response: this.snapshot(this.status, null) });
  }

  private incomplete(): Record<string, unknown> {
    this.status = 'incomplete';
    this.usage = zeroUsage();
    this.terminal = true;
    return this.event({ type: 'response.incomplete', response: this.snapshot(this.status, null) });
  }

  private fail(message: string): Record<string, unknown> {
    this.status = 'failed';
    this.terminal = true;
    return this.event({ type: 'response.failed', response: this.snapshot(this.status, { code: 'server_error', message }) });
  }

  private event(value: Record<string, unknown>): Record<string, unknown> {
    return { ...value, sequence_number: this.nextSequence++ };
  }

  private snapshot(status: string, error: unknown): Record<string, unknown> {
    return {
      id: this.responseId, object: 'response',
      created_at: Number(this.task.created_at === 0n ? this.task.submit_time : this.task.created_at),
      status, error, incomplete_details: null, instructions: null, model: this.model,
      output: this.outputs.map((output) => ({ ...output, content: output.content.map((part) => ({ ...part })) })),
      parallel_tool_calls: true, temperature: 1, tool_choice: 'auto', tools: [],
      top_p: 1, metadata: { ...this.metadata }, usage: this.usage,
    };
  }

  private finalMetadata(value: unknown): Record<string, string> {
    const result: Record<string, string> = {};
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of Object.keys(value as Record<string, unknown>).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))) {
        if (Object.keys(result).length >= Math.max(0, 16 - Object.keys(this.metadata).length)) break;
        if (Object.hasOwn(this.metadata, key) || Buffer.byteLength(key) > 64) continue;
        const item = (value as Record<string, unknown>)[key];
        if (typeof item === 'string' && Buffer.byteLength(item) <= PROTOCOL_LIMITS.maxMetadataValueBytes) result[key] = item;
      }
    }
    return { ...result, ...this.metadata };
  }
}

function decodeEventResult(value: unknown): EventResult {
  const encoded = marshal(value);
  if (Buffer.byteLength(encoded) > PROTOCOL_LIMITS.maxEventsBytes + PROTOCOL_LIMITS.maxStateBytes + 4096) throw new Error('event result too large');
  const root = object(value);
  for (const key of Object.keys(root)) if (!['events', 'state', 'done'].includes(key)) throw new Error('unknown event result field');
  if (!Array.isArray(root['events']) || typeof root['done'] !== 'boolean') throw new Error('invalid event result');
  if (Buffer.byteLength(marshal(root['events'])) > PROTOCOL_LIMITS.maxEventsBytes || root['events'].length > PROTOCOL_LIMITS.maxEventsPerTick) throw new Error('too many events');
  const events = root['events'].map((raw) => decodeSemanticEvent(raw));
  const statePresent = Object.hasOwn(root, 'state');
  if (statePresent && (Buffer.byteLength(marshal(root['state'])) > PROTOCOL_LIMITS.maxStateBytes || jsonDepth(root['state']) > PROTOCOL_LIMITS.maxStateDepth)) throw new Error('state too large');
  return { events, statePresent, state: root['state'], done: root['done'] };
}

function decodeSemanticEvent(value: unknown): SemanticEvent {
  const encoded = marshal(value);
  const event = object(value);
  if (Buffer.byteLength(encoded) > PROTOCOL_LIMITS.maxEventBytes || jsonDepth(value) > PROTOCOL_LIMITS.maxEventDepth || typeof event['type'] !== 'string') throw new Error('invalid event');
  const type = event['type'];
  if (type === 'progress') {
    rejectFields(event, ['type', 'progress', 'message']);
    if (event['progress'] !== undefined && (typeof event['progress'] !== 'number' || !Number.isFinite(event['progress']) || event['progress'] < 0 || event['progress'] > 100)) throw new Error('invalid progress');
    if (event['message'] !== undefined) boundedString(event['message'], PROTOCOL_LIMITS.maxMetadataValueBytes, false);
    return { type, ...(event['progress'] === undefined ? {} : { progress: event['progress'] as number }), ...(event['message'] === undefined ? {} : { message: event['message'] as string }) };
  }
  if (type === 'output') {
    rejectFields(event, ['type', 'data']);
    if (!Object.hasOwn(event, 'data') || Buffer.byteLength(marshal(event['data'])) > PROTOCOL_LIMITS.maxEventBytes) throw new Error('invalid output');
    return { type, data: event['data'] };
  }
  if (type === 'error') {
    rejectFields(event, ['type', 'code', 'message']);
    if (!Object.hasOwn(event, 'message')) throw new Error('missing error message');
    const message = boundedString(event['message'], PROTOCOL_LIMITS.maxMessageBytes, true);
    const code = event['code'] === undefined ? undefined : boundedString(event['code'], PROTOCOL_LIMITS.maxCodeBytes, false);
    return { type, message, ...(code === undefined ? {} : { code }) };
  }
  throw new Error('unsupported event type');
}

function canonicalFinalResponse(payload: unknown, taskId: string): Record<string, unknown> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('final response must be an object');
  const encoded = marshal(payload);
  if (Buffer.byteLength(encoded) > PROTOCOL_LIMITS.maxTotalOutputBytes + 64 * 1024 || jsonDepth(payload) > PROTOCOL_LIMITS.maxEventDepth) throw new Error('final response too large');
  const response = jsonClone(payload);
  const root = object(response);
  const output = root['output'] === undefined ? [] : root['output'];
  if (!Array.isArray(output) || output.length > PROTOCOL_LIMITS.maxOutputs) throw new Error('invalid output');
  for (const [outputIndex, raw] of output.entries()) {
    const item = object(raw);
    if (item['type'] !== 'message' || item['role'] !== 'assistant' || !Array.isArray(item['content']) || item['content'].length > PROTOCOL_LIMITS.maxOutputs) throw new Error('invalid output message');
    item['id'] = `item_${taskId}_${outputIndex}`;
    item['status'] = 'completed';
    for (const [contentIndex, rawPart] of item['content'].entries()) {
      const part = object(rawPart);
      if (part['type'] === 'output_text' && (typeof part['text'] !== 'string' || !Array.isArray(part['annotations']) || !Array.isArray(part['logprobs']))) throw new Error('invalid output_text');
      if (part['type'] === 'refusal' && typeof part['refusal'] !== 'string') throw new Error('invalid refusal');
      if (part['type'] !== 'output_text' && part['type'] !== 'refusal') throw new Error('unsupported content type');
      part['id'] = `content_${taskId}_${outputIndex}_${contentIndex}`;
    }
  }
  root['output'] = output;
  if (Buffer.byteLength(marshal(output)) > PROTOCOL_LIMITS.maxTotalOutputBytes) throw new Error('output too large');
  if (!Object.hasOwn(root, 'instructions')) root['instructions'] = null;
  if (root['instructions'] !== null && typeof root['instructions'] !== 'string' && !Array.isArray(root['instructions'])) throw new Error('invalid instructions');
  if (!Object.hasOwn(root, 'parallel_tool_calls')) root['parallel_tool_calls'] = true;
  if (typeof root['parallel_tool_calls'] !== 'boolean') throw new Error('invalid parallel_tool_calls');
  for (const [field, defaultValue, maximum] of [['temperature', 1, 2], ['top_p', 1, 1]] as const) {
    if (!Object.hasOwn(root, field)) root[field] = defaultValue;
    if (typeof root[field] !== 'number' || !Number.isFinite(root[field]) || root[field] < 0 || root[field] > maximum) throw new Error('invalid response number');
  }
  if (!Object.hasOwn(root, 'tool_choice')) root['tool_choice'] = 'auto';
  if (!['string', 'object'].includes(typeof root['tool_choice']) || root['tool_choice'] === null || Array.isArray(root['tool_choice'])) throw new Error('invalid tool_choice');
  if (!Object.hasOwn(root, 'tools')) root['tools'] = [];
  if (!Array.isArray(root['tools'])) throw new Error('invalid tools');
  return root;
}

function zeroUsage(): Record<string, unknown> {
  return { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 };
}

function outputText(value: unknown): string {
  return typeof value === 'string' ? value : marshal(value);
}

function responseStatus(status: string): string {
  switch (status.trim().toUpperCase()) {
    case 'SUCCESS': return 'completed';
    case 'FAILURE': return 'failed';
    case 'IN_PROGRESS': return 'in_progress';
    default: return 'queued';
  }
}

function writeSse(res: Response, event: Record<string, unknown>): boolean {
  return writeSseRaw(res, `event: ${String(event['type'])}\ndata: ${marshal(event)}\n\n`);
}

function writeSseRaw(res: Response, text: string): boolean {
  if (res.destroyed || res.writableEnded) return false;
  try { res.write(text); res.flushHeaders(); return true; }
  catch { return false; }
}

function tickDelay(taskId: string, tick: number, base: number, jitter: number): number {
  if (jitter <= 0) return base;
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(`${taskId}:${tick}`, 'utf8')) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return base + Number(hash % BigInt(jitter + 1));
}

function abortableDelay(milliseconds: number, signal: AbortSignal, onTick?: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(requestCancelled()); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      try { onTick?.(); resolve(); } catch (error) { reject(error); }
    }, Math.max(0, milliseconds));
    const abort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(requestCancelled());
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

function durableSignal(): { signal: AbortSignal; controller: AbortController; timer: NodeJS.Timeout } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, loadEnv().tasks.taskPluginProtocolTimeoutSeconds || 600) * 1000);
  return { signal: controller.signal, controller, timer };
}

function requestCancelled(): RelayError {
  return new RelayError(408, { message: 'Request cancelled', type: 'new_api_error', param: '', code: 'request_cancelled' });
}

function protocolError(): RelayError {
  return new RelayError(500, { message: 'Task protocol request failed', type: 'new_api_error', param: '', code: 'task_protocol_error' });
}

function responseNotFound(id: string): RelayError {
  return new RelayError(404, { message: `No response found with id '${id}'.`, type: 'new_api_error', param: '', code: 'not_found' });
}

function claimsProtocol(plugin: LoadedPlugin, protocol: PreparedTaskProtocol['protocol'], model?: string): boolean {
  const claims: unknown[] = Array.isArray(plugin.meta.protocols) ? plugin.meta.protocols : [];
  return claims.some((raw) => {
    const claim = object(raw);
    if (claim['name'] !== protocol) return false;
    if (model === undefined) return true;
    const models: unknown[] = Array.isArray(claim['models']) ? claim['models'] : Array.isArray(plugin.meta.models) ? plugin.meta.models : [];
    return models.some((candidate) => typeof candidate === 'string' && asciiFold(candidate) === asciiFold(model));
  });
}

function supportsMode(plugin: LoadedPlugin, protocol: PreparedTaskProtocol['protocol'], mode: ResponsesMode): boolean {
  const claims: unknown[] = Array.isArray(plugin.meta.protocols) ? plugin.meta.protocols : [];
  return claims.some((raw) => {
    const claim = object(raw);
    const supports = Array.isArray(claim['supports']) ? claim['supports'] : [];
    return claim['name'] === protocol && supports.includes(mode);
  });
}

function unsupportedProtocolFormMessage(candidates: ProtocolBinding[], protocol: PreparedTaskProtocol['protocol'], stream: boolean, background: boolean): string {
  const supports = (mode: ResponsesMode): boolean => candidates.some((candidate) => supportsMode(candidate.plugin, protocol, mode));
  if (stream && !supports('stream')) {
    return supports('background')
      ? 'Streaming is not supported for this model. Set "stream": false, or use "background": true and retrieve the response later.'
      : 'Streaming is not supported for this model. Set "stream": false.';
  }
  if (background && !supports('background')) return 'Background mode is not supported for this model. Remove "background": true.';
  const forms: string[] = [];
  if (supports('stream')) forms.push('"stream": true');
  if (supports('background')) forms.push('"background": true');
  const message = 'Synchronous non-streaming requests are not supported for this model.';
  return forms.length === 0 ? message : `${message} Set ${forms.join(' or ')}.`;
}

function emptyGeneration(): RoutingGeneration {
  return new RoutingGeneration(0, [], [], new Map(), new Set(), new Set());
}

function bodyField(body: Record<string, any>, name: string): string {
  if (body['kind'] === 'json') {
    const value = object(body['value'])[name];
    return typeof value === 'string' ? value : '';
  }
  const values = object(body['fields'])[name];
  return Array.isArray(values) && values.length === 1 && typeof values[0] === 'string' ? values[0] : '';
}

function bodyBooleanFlag(body: Record<string, any>, name: string, allowed: boolean): boolean {
  if (!allowed || body['kind'] !== 'json') return false;
  return object(body['value'])[name] === true;
}

function requestWithModel(body: Record<string, any>, model: string): Record<string, unknown> {
  if (body['kind'] === 'json') return { ...object(body['value']), model };
  const result: Record<string, unknown> = { model };
  for (const [key, values] of Object.entries(object(body['fields']))) {
    if (Array.isArray(values) && values.length === 1 && typeof values[0] === 'string') result[key] = values[0];
  }
  return result;
}

function taskRequestHeadersFromContext(context: Record<string, unknown>): Record<string, string> {
  return object(context['requestHeaders']) as Record<string, string>;
}

function originTaskIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw new Error('invalid origin task ids');
  const ids = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || [...item].length > 128) throw new Error('invalid origin task ids');
    ids.add(item.trim());
  }
  return [...ids];
}

function addRejection(rejected: Map<string, string[]>, failures: string[], detail: string, plugin: string): void {
  if (!rejected.has(detail)) failures.push(detail);
  const plugins = rejected.get(detail) ?? [];
  plugins.push(plugin);
  rejected.set(detail, plugins);
}

function rejectFields(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error('unknown event field');
}

function boundedString(value: unknown, maximum: number, required: boolean): string {
  if (typeof value !== 'string' || required && value.trim() === '' || Buffer.byteLength(value) > maximum) throw new Error('invalid bounded string');
  return value;
}

function jsonDepth(value: unknown): number {
  if (Array.isArray(value)) return 1 + Math.max(0, ...value.map(jsonDepth));
  if (value !== null && typeof value === 'object') return 1 + Math.max(0, ...Object.values(value as Record<string, unknown>).map(jsonDepth));
  return 1;
}

function jsonClone(value: unknown): Record<string, unknown> {
  return unmarshal(marshal(value)) as Record<string, unknown>;
}

function object(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asciiFold(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}
