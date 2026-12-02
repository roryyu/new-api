import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError, sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import type { TaskRequestPlugins } from '../model/task';
import { PluginRuntime, pluginErrorKind, type LoadedPlugin } from '../plugin-runtime/runtime';
import { RelayError } from '../relay/errors';
import { applyParamOverride, ParamOverrideError } from '../relay/param-override';
import {
  effectiveEffort,
  parseEffort,
  parseExplicitModelModifiers,
  parseLegacyModelSuffix,
  parseModelModifiers,
} from '../relaykit/relayconvert/reasoning';
import { parseChannelSettings } from '../relaykit/dto/channel-settings';
import { shouldPreserveEffortTail, shouldPreserveThinkingSuffix, type RelayModelSettings } from '../model/relay-model';
import { loadClaudeSettings } from '../setting/claude-settings';
import { loadGeminiSettings } from '../setting/gemini-settings';
import { loadRelayModelSettings } from '../setting/model-settings';
import { keywordConfigView } from './plugin-config-schema';
import { rebuildTaskMultipart, type TaskMultipartForm } from './task-request-body';
import {
  imageDimensions,
  inlineMediaSize,
  isRewritableMedia,
  mediaKind,
  mediaRef,
  reencodeInlineMedia,
  RequestCallMedia,
  RequestMediaPool,
  scanInlineMedia,
  type InlineMedia,
  type MediaView,
} from './request-plugin-media';

export const REQUEST_PLUGIN_STAGES = ['ingress', 'request', 'outbound', 'egress', 'reply', 'report'] as const;
export type RequestPluginStage = (typeof REQUEST_PLUGIN_STAGES)[number];
export type RequestPluginErrorClass =
  | 'throw'
  | 'timeout'
  | 'memory'
  | 'canceled'
  | 'invalid_result'
  | 'error'
  | 'invalid_effect'
  | 'guard'
  | 'media'
  | 'unavailable';

export class RequestPluginInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestPluginInputError';
  }
}

export interface RequestPluginScopeView {
  models: string[];
  channel_types: number[];
}

export interface RequestPluginInstanceView {
  id: string;
  name: string;
  plugin: string;
  enabled: boolean;
  global: boolean;
  groups: string[];
  models: string[];
  config: unknown;
  plugin_scope?: RequestPluginScopeView;
}

export interface RequestPluginDryRunInput {
  format: string;
  path?: string;
  model: string;
  group?: string;
  channel_id?: number;
  body: unknown;
  reply?: string | null;
  instance?: unknown;
  user?: RequestPluginIdentity;
}

export interface RequestPluginDryRunResult {
  rejected: { instance: string; code: string; message: string } | null;
  failed: { instance: string; error: string } | null;
  steps: RequestPluginAdminStep[];
  record: RequestPluginPublicRecord[];
  body: unknown;
  headers: { set: Record<string, string>; remove: string[] };
  reasoning_effort?: string;
  reasoning_effort_before: string;
  reply?: { text: string; stopped?: { instance: string; code: string; message: string } } | null;
}

export interface RequestPluginChannel {
  id: number;
  type: number;
}

export interface RequestPluginIdentity {
  id: number;
  username: string;
}

export interface RequestPluginToken {
  id: number;
  name: string;
}

export interface RequestPluginPlanInput {
  requestId: string;
  format: string;
  path: string;
  model: string;
  upstreamModel?: string;
  group?: string;
  channel?: RequestPluginChannel;
  boundInstanceIds?: readonly string[];
  attempt?: number;
  user?: RequestPluginIdentity;
  token?: RequestPluginToken;
  startedAt?: number;
  submission?: boolean;
}

export interface RequestPluginAttempt {
  group?: string;
  channel?: RequestPluginChannel;
  boundInstanceIds?: readonly string[];
  upstreamModel?: string;
  attempt?: number;
}

export interface RequestPluginSummary {
  messageCount: number;
  toolCount: number;
  lastUserTextLength: number;
  totalTextLength: number;
  hasImages: boolean;
  reasoningEffort: string;
}

export interface RequestPluginHookRequest {
  body?: unknown;
  headers?: Record<string, string>;
  json?: boolean;
  form?: boolean;
  multipart?: TaskMultipartForm;
  summary?: RequestPluginSummary;
  reasoningEffort?: string;
}

export interface RequestPluginStageOutcome {
  body: unknown;
  readable: boolean;
  headers: Record<string, string>;
  form: boolean;
  multipart?: TaskMultipartForm;
  reasoningEffort?: string;
}

export interface RequestPluginFinding {
  rule: string;
  category?: string;
  count: number;
}

export interface RequestPluginAdminStep {
  instance: string;
  name: string;
  plugin: string;
  version?: string;
  stage: RequestPluginStage;
  action: 'continue' | 'reject' | 'stop' | 'fail' | 'unchecked';
  rule?: string;
  effects: number;
  findings?: RequestPluginFinding[];
  duration_ms: number;
  error_class?: RequestPluginErrorClass;
  error?: string;
}

export interface RequestPluginPublicRecord {
  plugin?: string;
  name?: Record<string, string>;
  stage?: RequestPluginStage;
  unchecked?: boolean;
  audio?: boolean;
  changes?: RequestPluginPublicChange[];
  more_changes?: number;
  headers?: { set?: string[]; remove?: string[]; overridden?: string[] };
  reasoning_effort?: string;
  media?: RequestPluginPublicMedia[];
  attachments?: RequestPluginPublicAttachment[];
  more_attachments?: number;
  masked?: number;
  findings?: { category?: string; count: number }[];
  notice?: Record<string, string>;
  rejected?: { code: string };
  truncated?: number;
}

export interface RequestPluginPublicChange {
  op: string;
  from?: string;
  path: string;
  value?: unknown;
  type?: string;
  length?: number;
  overridden?: boolean;
}

export interface RequestPluginPublicMedia {
  index: number;
  from: { mime: string; bytes: number };
  to: { mime: string; bytes: number };
  lossless: boolean;
}

export interface RequestPluginPublicAttachment {
  kind: string;
  mime: string;
  status: 'checked' | 'truncated' | 'unchecked';
  reason?: string;
  rewritten?: boolean;
}

export interface RequestPluginAudit {
  steps: RequestPluginAdminStep[];
  record: RequestPluginPublicRecord[];
}

export interface RequestPluginReplyOutput {
  index: number;
  text: string;
  final?: boolean;
}

export interface RequestPluginReplyUpdate {
  index: number;
  text: string;
}

export interface RequestPluginReplyResult {
  outputs: RequestPluginReplyUpdate[];
  stopped?: { code: string; message: string };
  failure?: RelayError;
}

export interface RequestPluginReplySession {
  push(outputs: readonly RequestPluginReplyOutput[], signal?: AbortSignal): Promise<RequestPluginReplyResult>;
  finish(signal?: AbortSignal): Promise<RequestPluginReplyResult>;
}

export interface RequestPluginReportRecord {
  requestId: string;
  user?: RequestPluginIdentity;
  token?: RequestPluginToken;
  startedAt: number;
  durationMs: number;
  firstResponseMs?: number;
  request: { body: unknown; media?: unknown[] };
  response?: unknown;
  usage?: unknown;
  cost: { quota: number; usd: number };
  error?: unknown;
  requestPlugins?: RequestPluginPublicRecord[];
  task?: unknown;
  [field: string]: unknown;
}

export interface RequestPluginReportOptions {
  instanceIds?: readonly string[];
  signal?: AbortSignal;
}

export interface RequestPluginPlan {
  setModel(model: string): void;
  setAttempt(attempt: RequestPluginAttempt): void;
  setUpstreamFormat(format: string): void;
  hasReplyHook(): boolean;
  hasReportHook(): boolean;
  hasReasoningEffect(): boolean;
  runIngress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome>;
  runTaskIngress(signal?: AbortSignal): Promise<RequestPluginStageOutcome>;
  runLateIngress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome>;
  runRequest(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome>;
  runOutbound(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome>;
  runEgress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome>;
  runTaskEgress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome>;
  openReply(stream?: boolean): RequestPluginReplySession;
  captureTaskReport(input?: RequestPluginHookRequest): TaskRequestPlugins | null;
  report(record: RequestPluginReportRecord, options?: RequestPluginReportOptions): Promise<void>;
  audit(detailed?: boolean): RequestPluginAudit;
}

interface RequestPluginScope {
  models: string[];
  channelTypes: number[];
}

interface RequestPluginInstance {
  id: string;
  name: string;
  plugin: string;
  enabled: boolean;
  global: boolean;
  groups: string[];
  models: string[];
  config: unknown;
  pluginScope: RequestPluginScope | null;
}

interface PlannedInstance {
  instance: RequestPluginInstance;
  plugin: LoadedPlugin | null;
  optional: boolean;
  config: Record<string, unknown>;
  allowedHosts: string[];
  declaredScope: RequestPluginScope | null;
  unavailable: boolean;
}

interface NormalizedRequest {
  body: unknown;
  readable: boolean;
  headers: Record<string, string>;
  form: boolean;
  multipart?: TaskMultipartForm;
  summary?: RequestPluginSummary;
  reasoningEffort?: string;
}

interface ValidatedFinding {
  rule: string;
  category: string;
  path: string;
  count: number;
}

interface ValidatedStageResult {
  action: 'continue' | 'reject';
  effects: Record<string, unknown>[];
  findings: ValidatedFinding[];
  notice: Record<string, string>;
  code: string;
  message: string;
  ruleId: string;
}

interface ValidatedReplyResult {
  action: 'continue' | 'pass' | 'stop';
  masks: { index: number; start: number; end: number; category: string }[];
  hold: number;
  findings: ValidatedFinding[];
  notice: Record<string, string>;
  code: string;
  message: string;
}

interface JsonPatchOperation {
  op: 'add' | 'replace' | 'remove' | 'move' | 'copy' | 'test';
  path: string;
  from?: string;
  value?: unknown;
}

interface ReportTarget {
  planned: PlannedInstance;
  plugin: LoadedPlugin;
}

class InstanceFailure extends Error {
  constructor(readonly errorClass: RequestPluginErrorClass) {
    super(errorClass);
    this.name = 'InstanceFailure';
  }
}

const OPTION_KEY = 'request_plugin_setting.instances';
const MAX_EFFECTS = 32;
const MAX_PATCH_OPERATIONS = 512;
const MAX_HEADER_CHANGES = 64;
const MAX_JSON_DEPTH = 128;
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const MAX_MEDIA_TEXT_BYTES = 1024 * 1024;
const MAX_TASK_REQUEST_BYTES = 64 * 1024;
const MAX_REQUEST_PLUGIN_OPTION_BYTES = 3 * 1024 * 1024;
const MAX_REQUEST_PLUGIN_MODELS = 100;
const MAX_REQUEST_PLUGIN_MODEL_RUNES = 128;
const MAX_REQUEST_PLUGIN_DRY_RUN_REPLY_BYTES = 16 * 1024;
const DRY_RUN_REPLY_FORMATS = new Set(['openai', 'openai_responses', 'claude', 'gemini']);
const MAX_PUBLIC_RECORDS = 32;
const MAX_PUBLIC_RECORD_BYTES = 8 * 1024;
const MAX_PUBLIC_CHANGES = 20;
const MAX_PUBLIC_ATTACHMENTS = 16;
const MAX_FINDINGS = 64;
const MAX_TEXT_RUNES = 256;
const MAX_NOTICE_RUNES = 200;
const MAX_NOTICE_LOCALES = 8;
const MAX_REPLY_MASKS = 1024;
const MAX_REPLY_HOLD = 8192;
const REJECTION_CODE = /^[a-z0-9_.-]{1,64}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MEDIA_PLACEHOLDER = /\[media:\d+\]/;
const BILLING_FIELDS = [
  'model',
  'stream',
  'stream_options',
  'n',
  'generationConfig.candidateCount',
  'size',
  'quality',
  'resolution',
  'seconds',
  'duration',
  'service_tier',
] as const;
const PROTECTED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
  'content-length',
  'content-type',
  'content-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
]);
const STAGE_EFFECTS: Record<Exclude<RequestPluginStage, 'reply' | 'report'>, ReadonlySet<string>> = {
  ingress: new Set(['json.patch', 'media.text']),
  request: new Set(['reasoning.set']),
  outbound: new Set(['json.patch', 'header.patch', 'media.reencode', 'media.text']),
  egress: new Set(),
};
const unavailableLogged = new Map<string, number>();

@Injectable()
export class RequestPluginService {
  constructor(
    private readonly database: DatabaseService,
    private readonly runtime: PluginRuntime,
  ) {}

  async createPlan(input: RequestPluginPlanInput): Promise<RequestPluginPlan> {
    return this.buildPlan(await this.loadInstances(), input);
  }

  async listInstances(root: boolean): Promise<{ instances: RequestPluginInstanceView[] }> {
    const instances = await this.loadInstances();
    return {
      instances: instances.map((instance) => {
        const view = instanceView(instance);
        if (!root) view.config = null;
        return view;
      }),
    };
  }

  async updateInstances(value: unknown): Promise<{ instances: RequestPluginInstanceView[] }> {
    const instances = await this.normalizeInstances(value, await this.loadInstances());
    const encoded = marshal(instances.map(instanceView));
    if (Buffer.byteLength(encoded) > MAX_REQUEST_PLUGIN_OPTION_BYTES) {
      throw new RequestPluginInputError(`Request plugin settings must not exceed ${MAX_REQUEST_PLUGIN_OPTION_BYTES} bytes`);
    }
    await this.database.main.option.upsert({
      where: { key: OPTION_KEY },
      create: { key: OPTION_KEY, value: encoded },
      update: { value: encoded },
    });
    return { instances: instances.map(instanceView) };
  }

  async dryRun(input: RequestPluginDryRunInput): Promise<RequestPluginDryRunResult> {
    if (typeof input.format !== 'string' || input.format === '' || typeof input.model !== 'string' || input.model === '' || !isRecord(input.body)) {
      throw new RequestPluginInputError('A dry run needs a format, a model and a JSON object body');
    }
    if (input.path !== undefined && input.path !== null && typeof input.path !== 'string' || input.group !== undefined && input.group !== null && typeof input.group !== 'string') {
      throw new RequestPluginInputError('Invalid parameters');
    }
    if (input.channel_id !== undefined && input.channel_id !== null && !Number.isSafeInteger(input.channel_id)) {
      throw new RequestPluginInputError('Invalid parameters');
    }
    if (input.reply !== undefined && input.reply !== null && (typeof input.reply !== 'string' || Buffer.byteLength(input.reply) > MAX_REQUEST_PLUGIN_DRY_RUN_REPLY_BYTES)) {
      throw new RequestPluginInputError(`A dry run reply must not exceed ${MAX_REQUEST_PLUGIN_DRY_RUN_REPLY_BYTES} bytes`);
    }
    let instances: RequestPluginInstance[];
    if (input.instance !== undefined && input.instance !== null) {
      if (!isRecord(input.instance)) throw new RequestPluginInputError('Invalid parameters');
      const candidate: Record<string, unknown> = { ...input.instance, enabled: true };
      if (typeof candidate['name'] !== 'string' || candidate['name'].trim() === '') candidate['name'] = candidate['plugin'];
      instances = await this.normalizeInstances([candidate], await this.loadInstances());
      instances[0].enabled = true;
      instances[0].global = true;
      instances[0].models = [];
      instances[0].pluginScope = null;
    } else {
      instances = await this.loadInstances();
    }
    let channel: RequestPluginChannel | undefined;
    let bound: string[] = [];
    if (typeof input.channel_id === 'number' && input.channel_id > 0) {
      const row = await this.database.main.channel.findUnique({ where: { id: input.channel_id }, select: { id: true, type: true, setting: true } });
      if (row === null) throw new RequestPluginInputError('Channel does not exist');
      channel = { id: row.id, type: row.type };
      try {
        bound = parseChannelSettings(unmarshal(row.setting || '{}')).request_plugins ?? [];
      } catch {
        throw new RequestPluginInputError('Invalid parameters');
      }
    }
    const plan = await this.buildPlan(instances, {
      requestId: 'request_plugin_dry_run',
      format: input.format,
      path: typeof input.path === 'string' ? input.path : '',
      model: input.model,
      upstreamModel: input.model,
      group: typeof input.group === 'string' ? input.group : '',
      channel,
      boundInstanceIds: bound,
      user: input.user ?? { id: 0, username: '' },
    }) as RequestPluginPlanImpl;
    const [relayModelSettings, claudeSettings, geminiSettings] = await Promise.all([
      loadRelayModelSettings(this.database.main),
      loadClaudeSettings(this.database.main),
      loadGeminiSettings(this.database.main),
    ]);
    const modifierEffort = modelModifierEffort(input.model, {
      relay: relayModelSettings,
      claudeThinkingAdapterEnabled: claudeSettings.thinkingAdapterEnabled,
      geminiThinkingAdapterEnabled: geminiSettings.thinkingAdapterEnabled,
    });
    const reasoningBefore = modifierEffort || reasoningEffortFromBody(input.format, input.body);
    const result: RequestPluginDryRunResult = {
      rejected: null,
      failed: null,
      steps: [],
      record: [],
      body: cloneJson(input.body),
      headers: { set: {}, remove: [] },
      reasoning_effort_before: reasoningBefore,
    };
    if (input.reply !== undefined && input.reply !== null) result.reply = { text: input.reply };
    let current: RequestPluginHookRequest = { body: input.body, json: true, headers: {}, reasoningEffort: modifierEffort || undefined };
    try {
      current = hookOutcome(await plan.runIngress(current));
      current = hookOutcome(await plan.runRequest({ ...current, reasoningEffort: modifierEffort || reasoningEffortFromBody(input.format, current.body) }));
      plan.setAttempt({ channel, boundInstanceIds: bound });
      current = hookOutcome(await plan.runLateIngress(current));
      current = hookOutcome(await plan.runOutbound(current));
      current = hookOutcome(await plan.runEgress(current));
      if (plan.hasReasoningEffect() && current.reasoningEffort !== undefined) result.reasoning_effort = current.reasoningEffort;
    } catch (error) {
      if (error instanceof RelayError) {
        const code = error.code;
        if (code === 'request_rejected') {
          result.rejected = rejectionFromError(error, plan.audit(true).steps);
        } else if (code === 'request_plugin_failed') {
          result.failed = failureFromSteps(plan.audit(true).steps);
        }
      }
    }
    result.body = current.body;
    const audit = plan.audit(true);
    result.headers = headerView(current.headers ?? {}, audit.record);
    result.steps = audit.steps;
    result.record = audit.record;
    if (result.reply !== undefined && result.rejected === null && result.failed === null && DRY_RUN_REPLY_FORMATS.has(input.format)) {
      const session = plan.openReply(false);
      let reply: NonNullable<RequestPluginDryRunResult['reply']> = { text: input.reply ?? '' };
      const pushed = await session.push([{ index: 0, text: reply.text, final: true }]);
      if (pushed.outputs.length > 0) {
        reply = { text: pushed.outputs.filter((output) => output.index === 0).map((output) => output.text).join('') };
      }
      if (pushed.stopped !== undefined) {
        if (pushed.failure !== undefined) {
          result.failed = failureFromSteps(plan.audit(true).steps);
        } else {
          const rejection = rejectionFromSteps(plan.audit(true).steps, pushed.stopped);
          reply = { ...reply, ...(rejection === null ? {} : { stopped: rejection }) };
        }
      }
      result.reply = reply;
      const replyAudit = plan.audit(true);
      result.steps = replyAudit.steps;
      result.record = replyAudit.record;
      result.headers = headerView(current.headers ?? {}, replyAudit.record);
    } else if (result.reply !== undefined && (result.rejected !== null || result.failed !== null)) {
      result.reply = null;
    }
    return result;
  }

  private async normalizeInstances(value: unknown, saved: RequestPluginInstance[]): Promise<RequestPluginInstance[]> {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new RequestPluginInputError('Invalid parameters');
    const ids = new Set<string>();
    const suppliedIds = new Set<string>();
    for (const item of value) {
      if (!isRecord(item)) throw new RequestPluginInputError('Invalid parameters');
      const id = optionalString(item['id']);
      if (id !== '') {
        if (suppliedIds.has(id)) throw new RequestPluginInputError(`Request plugin instance id ${id} is used more than once`);
        suppliedIds.add(id);
      }
    }
    const savedScopes = new Map(saved.filter((item) => item.pluginScope !== null).map((item) => [item.id, item.pluginScope]));
    const normalized: RequestPluginInstance[] = [];
    for (const item of value) {
      if (!isRecord(item)) throw new RequestPluginInputError('Invalid parameters');
      const name = optionalString(item['name']).trim();
      if (name === '' || runeCount(name) > 64) throw new RequestPluginInputError('Request plugin instance names must be 1 to 64 characters');
      let id = optionalString(item['id']);
      if (id !== '' && ids.has(id)) throw new RequestPluginInputError(`Request plugin instance id ${id} is used more than once`);
      if (id === '') {
        do { id = randomRequestPluginId(); } while (ids.has(id));
      }
      ids.add(id);
      const pluginKey = optionalString(item['plugin']);
      const enabled = optionalBoolean(item['enabled']);
      const global = optionalBoolean(item['global']);
      const rawGroups = item['groups'];
      if (rawGroups !== undefined && rawGroups !== null && (!Array.isArray(rawGroups) || rawGroups.some((group) => typeof group !== 'string'))) throw new RequestPluginInputError('Invalid parameters');
      const groups = rawGroups === undefined || rawGroups === null ? [] : [...rawGroups] as string[];
      if (groups.some((group) => group.trim() === '')) throw new RequestPluginInputError(`Request plugin instance ${name} has an empty group`);
      const rawModels = item['models'];
      if (rawModels !== undefined && rawModels !== null && (!Array.isArray(rawModels) || rawModels.some((model) => typeof model !== 'string'))) throw new RequestPluginInputError('Invalid parameters');
      const models: string[] = [];
      for (const rawModel of rawModels ?? []) {
        const model = (rawModel as string).trim();
        if (model === '') throw new RequestPluginInputError(`Request plugin instance ${name} has an empty model name`);
        if (runeCount(model) > MAX_REQUEST_PLUGIN_MODEL_RUNES) throw new RequestPluginInputError(`Request plugin instance ${name} has a model name longer than ${MAX_REQUEST_PLUGIN_MODEL_RUNES} characters`);
        if (!models.includes(model)) models.push(model);
      }
      if (models.length > MAX_REQUEST_PLUGIN_MODELS) throw new RequestPluginInputError(`Request plugin instance ${name} lists more than ${MAX_REQUEST_PLUGIN_MODELS} models`);
      let pluginScope: RequestPluginScope | null = null;
      if (item['plugin_scope'] !== undefined && item['plugin_scope'] !== null) {
        pluginScope = parseScope(item['plugin_scope']);
        if (pluginScope === null) throw new RequestPluginInputError('Invalid parameters');
      }
      const plugin = this.runtime.getIgnoringMasterSwitch(pluginKey);
      if (plugin !== null && !hasRequestProcessingPart(plugin)) throw new RequestPluginInputError(`Plugin ${pluginKey} has no request processing hooks`);
      if (pluginScope !== null) {
        const declared = plugin === null ? null : parseDeclaredScope(plugin.meta['scope']);
        const previous = savedScopes.get(id) ?? null;
        if (!(declared !== null && equalScope(pluginScope, declared)) && !(previous !== null && equalScope(pluginScope, previous))) {
          throw new RequestPluginInputError(`Plugin ${pluginKey} changed where it runs; review it again before saving`);
        }
      }
      let config = item['config'] === undefined || item['config'] === null ? {} : cloneJson(item['config']);
      if (plugin === null) {
        if (enabled) throw new RequestPluginInputError(`Plugin ${pluginKey} is not installed or is turned off`);
      } else {
        try {
          config = await this.runtime.validateRequestConfig(plugin, config);
        } catch (error) {
          throw new RequestPluginInputError(`Request plugin instance ${name} has an invalid config: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      normalized.push({
        id,
        name,
        plugin: pluginKey,
        enabled,
        global: pluginScope === null && global,
        groups: pluginScope === null ? groups : [],
        models: pluginScope === null ? models : [],
        config,
        pluginScope,
      });
    }
    return normalized;
  }

  private async buildPlan(instances: RequestPluginInstance[], input: RequestPluginPlanInput): Promise<RequestPluginPlan> {
    const keys = [...new Set(instances.filter((instance) => instance.enabled).map((instance) => instance.plugin))];
    const activeKeys = await this.activePluginKeys(keys);
    const generation = this.runtime.currentGeneration();
    const plugins = new Map<string, LoadedPlugin | null>();
    const loadErrors = new Map<string, string>();

    for (const key of keys) {
      const admitted = generation?.plugins.find((plugin) => plugin.key === key);
      const plugin = this.runtime.getIgnoringMasterSwitch(key);
      const routingFailed = generation?.errors.has(key) === true && admitted === undefined;
      const invalidScope = plugin !== null && plugin.meta['scope'] !== undefined && plugin.meta['scope'] !== null && parseDeclaredScope(plugin.meta['scope']) === null;
      if (plugin !== null && !routingFailed && !invalidScope && hasRequestProcessingPart(plugin)) {
        plugins.set(key, plugin);
      } else {
        plugins.set(key, null);
        if (routingFailed) loadErrors.set(key, 'routing rejected');
        else if (invalidScope) loadErrors.set(key, 'invalid plugin scope');
        else if (activeKeys.has(key) || this.runtime.unloadedOverrideErrors().has(key)) loadErrors.set(key, 'plugin not loaded');
      }
    }

    const planned: PlannedInstance[] = [];
    for (const instance of instances) {
      if (!instance.enabled) continue;
      const currentPlugin = plugins.get(instance.plugin) ?? null;
      const currentUnavailable = currentPlugin === null && loadErrors.has(instance.plugin);
      if (currentPlugin === null && !currentUnavailable) continue;
      const optional = currentPlugin?.meta['optional'] === true;
      const prepared = currentPlugin === null
        ? { config: {}, allowedHosts: [] }
        : prepareConfig(currentPlugin, instance.config);
      planned.push({
        instance,
        plugin: currentPlugin,
        optional,
        config: prepared.config,
        allowedHosts: prepared.allowedHosts,
        declaredScope: currentPlugin === null ? null : parseDeclaredScope(currentPlugin.meta['scope']),
        unavailable: currentUnavailable,
      });
    }

    return new RequestPluginPlanImpl(input, planned, this.runtime, this.loadCurrentInstance.bind(this));
  }

  private async loadInstances(): Promise<RequestPluginInstance[]> {
    const row = await this.database.main.option.findUnique({
      where: { key: OPTION_KEY },
      select: { value: true },
    });
    if (row === null) return [];
    let value: unknown;
    try {
      value = unmarshal(row.value);
    } catch {
      return [];
    }
    if (!Array.isArray(value)) return [];
    const result: RequestPluginInstance[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      const instance = parseInstance(item);
      if (instance === null || seen.has(instance.id)) continue;
      seen.add(instance.id);
      result.push(instance);
    }
    return result;
  }

  private async activePluginKeys(keys: readonly string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await this.database.main.taskPlugin.findMany({
      where: { key: { in: [...keys] }, enabled: true, active: true },
      select: { key: true },
    });
    return new Set(rows.map((row) => row.key));
  }

  private async loadCurrentInstance(id: string): Promise<RequestPluginInstance | null> {
    const instances = await this.loadInstances();
    return instances.find((instance) => instance.id === id && instance.enabled) ?? null;
  }
}

class RequestPluginPlanImpl implements RequestPluginPlan {
  private readonly state: RequestPluginPlanInput;
  private readonly planned: PlannedInstance[];
  private readonly byId: Map<string, PlannedInstance>;
  private readonly runtime: PluginRuntime;
  private readonly loadCurrentInstance: (id: string) => Promise<RequestPluginInstance | null>;
  private readonly steps: RequestPluginAdminStep[] = [];
  private readonly record: RequestPluginPublicRecord[] = [];
  private readonly ingressRan = new Set<string>();
  private initialIngressRan = false;
  private upstreamFormat: string;
  private reasoningEffect = false;
  private taskBase: NormalizedRequest | null = null;
  private readonly mediaPool = new RequestMediaPool();

  constructor(
    input: RequestPluginPlanInput,
    planned: PlannedInstance[],
    runtime: PluginRuntime,
    loadCurrentInstance: (id: string) => Promise<RequestPluginInstance | null>,
  ) {
    this.state = {
      ...input,
      group: input.group ?? '',
      attempt: input.attempt ?? 0,
      boundInstanceIds: [...(input.boundInstanceIds ?? [])],
      startedAt: input.startedAt ?? Date.now(),
    };
    this.upstreamFormat = input.format;
    this.planned = planned;
    this.byId = new Map(planned.map((item) => [item.instance.id, item]));
    this.runtime = runtime;
    this.loadCurrentInstance = loadCurrentInstance;
  }

  setModel(model: string): void {
    this.state.model = model;
  }

  setAttempt(attempt: RequestPluginAttempt): void {
    if (attempt.group !== undefined) this.state.group = attempt.group;
    if (attempt.channel !== undefined) this.state.channel = attempt.channel;
    if (attempt.boundInstanceIds !== undefined) this.state.boundInstanceIds = [...attempt.boundInstanceIds];
    if (attempt.upstreamModel !== undefined) this.state.upstreamModel = attempt.upstreamModel;
    if (attempt.attempt !== undefined) this.state.attempt = attempt.attempt;
  }

  setUpstreamFormat(format: string): void {
    this.upstreamFormat = format;
  }

  hasReplyHook(): boolean {
    return this.state.submission !== true && this.scope('reply').length > 0;
  }

  hasReportHook(): boolean {
    return this.scope('report').some((item) => item.plugin?.exports.includes('report') === true);
  }

  async runIngress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome> {
    const normalized = normalizeRequest(input);
    if (this.initialIngressRan) return outcomeOf(normalized);
    this.initialIngressRan = true;
    const result = await this.runStage('ingress', normalized, false, signal);
    if (this.state.submission === true) this.taskBase = cloneNormalized(result);
    return result;
  }

  async runTaskIngress(signal?: AbortSignal): Promise<RequestPluginStageOutcome> {
    const input = this.taskBase ?? { body: undefined, readable: false, headers: {}, form: false };
    return this.runStage('ingress', cloneNormalized(input), true, signal);
  }

  async runLateIngress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome> {
    return this.runStage('ingress', normalizeRequest(input), true, signal);
  }

  async runRequest(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome> {
    const normalized = normalizeRequest(input);
    if (this.state.submission === true) return outcomeOf(normalized);
    return this.runStage('request', normalized, false, signal);
  }

  async runOutbound(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome> {
    let normalized = normalizeRequest(input);
    if (this.state.submission === true) return outcomeOf(normalized);
    normalized = await this.runStage('ingress', normalized, true, signal, this.upstreamFormat);
    return this.runStage('outbound', normalized, false, signal, this.upstreamFormat);
  }

  async runEgress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome> {
    return this.runStage('egress', normalizeRequest(input), false, signal, this.upstreamFormat);
  }

  async runTaskEgress(input: RequestPluginHookRequest, signal?: AbortSignal): Promise<RequestPluginStageOutcome> {
    return this.runStage('egress', normalizeRequest(input), false, signal, 'task');
  }

  openReply(stream = true): RequestPluginReplySession {
    if (this.state.submission === true) return new RequestPluginReplySessionImpl(this, [], this.runtime, stream);
    return new RequestPluginReplySessionImpl(this, this.scope('reply'), this.runtime, stream);
  }

  captureTaskReport(input?: RequestPluginHookRequest): TaskRequestPlugins | null {
    const targets = this.scope('report').filter((item) => item.plugin?.exports.includes('report') === true);
    if (targets.length === 0) return null;
    const stored: TaskRequestPlugins = {
      instances: targets.map((item) => item.instance.id),
      format: this.state.format,
      attempt: this.state.attempt ?? 0,
      username: this.state.user?.username ?? '',
      started_at: this.state.startedAt ?? Date.now(),
      record: capPublicRecord(this.record) as TaskRequestPlugins['record'],
    };
    if (this.state.channel !== undefined) stored.channel_type = this.state.channel.type;
    if (this.state.token !== undefined && this.state.token.id > 0) stored.token_name = this.state.token.name;
    const source = input ?? this.taskBase;
    if (source === undefined || source === null) return stored;
    // A captured request needs a JSON body: the hook request says so, and an
    // earlier normalized stage records it in `readable`.
    if ('readable' in source ? !source.readable : source.json !== true) return stored;
    const normalized = normalizeRequest(source);
    if (!normalized.readable) return stored;
    const scanned = scanInlineMedia(normalized.body);
    const encoded = Buffer.from(marshal(scanned.body));
    if (encoded.length > MAX_TASK_REQUEST_BYTES) return stored;
    stored.request = scanned.body as TaskRequestPlugins['request'];
    if (scanned.media.length > 0) {
      stored.media = scanned.media.map((item) => ({
        index: item.index,
        path: item.path,
        mimeType: item.mime,
        bytes: inlineMediaSize(item.data),
      })) as TaskRequestPlugins['media'];
    }
    return stored;
  }

  async report(record: RequestPluginReportRecord, options: RequestPluginReportOptions = {}): Promise<void> {
    const targets: ReportTarget[] = options.instanceIds === undefined
      ? this.scope('report')
        .filter((item): item is PlannedInstance & { plugin: LoadedPlugin } => item.plugin !== null && item.plugin.exports.includes('report') === true)
        .map((item) => ({ planned: item, plugin: item.plugin }))
      : await this.currentReportTargets(options.instanceIds);
    for (const target of targets) {
      if (options.signal?.aborted === true) return;
      try {
        await this.runtime.call(target.plugin, 'report', undefined, {
          hook: 'report',
          input: undefined,
          hookArgs: [this.context('report', target.planned, this.upstreamFormat), cloneJson(record)],
          allowedHosts: target.planned.allowedHosts,
          keywordConfig: target.planned.config,
          keywordFields: target.plugin.configSchema?.keywordFields ?? [],
          keywordCacheScope: `${target.planned.instance.plugin}\0${target.planned.instance.id}`,
          signal: options.signal,
        });
      } catch (error) {
        sysError(`final request report hook failed: plugin=${target.planned.instance.plugin}, instance=${target.planned.instance.id}, error=${runtimeErrorClass(error)}`);
      }
    }
  }

  hasReasoningEffect(): boolean {
    return this.reasoningEffect;
  }

  audit(detailed = false): RequestPluginAudit {
    return {
      steps: this.steps.map((step) => {
        const copy = cloneJson(step);
        if (!detailed) delete copy.error;
        return copy;
      }),
      record: capPublicRecord(this.record),
    };
  }

  scope(stage: RequestPluginStage): PlannedInstance[] {
    const model = this.state.model;
    const { base } = parseModelModifiers(model);
    const channelType = this.state.channel?.type ?? 0;
    const result: PlannedInstance[] = [];
    const seen = new Set<string>();
    const add = (item: PlannedInstance | undefined): void => {
      if (item === undefined || seen.has(item.instance.id)) return;
      if (item.plugin === null) {
        if (stage !== 'ingress' || !item.unavailable) return;
      } else if (!exportsHook(item.plugin, stage)) return;
      if (item.instance.pluginScope === null) {
        if (item.instance.models.length > 0 && !item.instance.models.includes(model) && !item.instance.models.includes(base)) return;
      } else {
        if (!scopeCovers(item.instance.pluginScope, model, base, channelType)) return;
        if (item.plugin !== null && (item.declaredScope === null || !scopeCovers(item.declaredScope, model, base, channelType))) return;
      }
      seen.add(item.instance.id);
      result.push(item);
    };

    for (const item of this.planned) {
      if (item.instance.pluginScope !== null || item.instance.global) add(item);
    }
    if (this.state.group !== '') {
      for (const item of this.planned) {
        if (item.instance.pluginScope === null && item.instance.groups.includes(this.state.group ?? '')) add(item);
      }
    }
    for (const id of this.state.boundInstanceIds ?? []) {
      const item = this.byId.get(id);
      if (item?.instance.pluginScope === null) add(item);
    }
    return result;
  }

  private async runStage(
    stage: Exclude<RequestPluginStage, 'reply' | 'report'>,
    input: NormalizedRequest,
    late: boolean,
    signal?: AbortSignal,
    format = this.state.format,
  ): Promise<RequestPluginStageOutcome> {
    let current = cloneNormalized(input);
    let reasoningEffort = input.reasoningEffort;
    for (const item of this.scope(stage)) {
      if (stage === 'ingress') {
        if (late && this.ingressRan.has(item.instance.id)) continue;
        if (!late) this.ingressRan.add(item.instance.id);
      }
      const plugin = item.plugin;
      if (plugin === null) {
        this.logUnavailable(item);
        this.steps.push({ ...adminStep(item, stage, 'fail', 0, [], 'unavailable'), error: 'unavailable: plugin not loaded' });
        this.record.push({ plugin: item.instance.plugin, name: { en: item.instance.plugin }, stage, rejected: { code: 'request_plugin_failed' } });
        throw pluginFailure();
      }
      const step = adminStep(item, stage, 'continue');
      if (!current.readable) {
        step.action = 'unchecked';
        this.steps.push(step);
        this.record.push({ plugin: item.instance.plugin, name: pluginName(plugin), stage, unchecked: true });
        continue;
      }
      const started = Date.now();
      let validated: ValidatedStageResult;
      let callMedia: RequestCallMedia;
      try {
        const view = current.form ? { body: current.body, media: [] as InlineMedia[] } : scanInlineMedia(current.body);
        callMedia = new RequestCallMedia(this.mediaPool, view.body, view.media, current.multipart);
        const request = hookRequest(current, view, stage);
        const raw = await this.runtime.call(plugin, stage, undefined, {
          hook: stage,
          input: undefined,
          hookArgs: [this.context(stage, item, format), request],
          allowedHosts: stage === 'ingress' || stage === 'egress' ? item.allowedHosts : [],
          keywordConfig: item.config,
          keywordFields: item.plugin?.configSchema?.keywordFields ?? [],
          keywordCacheScope: `${item.instance.plugin}\0${item.instance.id}`,
          mediaSource: callMedia,
          ...(stage === 'outbound' ? {
            paramOverride: (body, override) => this.paramOverride(format, body, override),
          } : {}),
          signal,
        });
        validated = validateStageResult(raw, stage);
      } catch (error) {
        const errorClass = error instanceof InstanceFailure ? error.errorClass : runtimeErrorClass(error);
        step.action = 'fail';
        step.error_class = errorClass;
        step.error = errorDetail(errorClass, error);
        step.duration_ms = Math.max(0, Date.now() - started);
        this.steps.push(step);
        this.logFailure(item, stage, errorClass);
        if (!item.optional) {
          this.record.push({ plugin: item.instance.plugin, name: pluginName(plugin), stage, rejected: { code: 'request_plugin_failed' } });
          throw pluginFailure();
        }
        continue;
      }

      step.duration_ms = Math.max(0, Date.now() - started);
      step.findings = validated.findings.map((finding) => ({ rule: finding.rule, ...(finding.category === '' ? {} : { category: finding.category }), count: finding.count }));
      const entry: RequestPluginPublicRecord = {
        plugin: item.instance.plugin,
        name: pluginName(plugin),
        stage,
        findings: publicFindings(validated.findings),
        ...(Object.keys(validated.notice).length === 0 ? {} : { notice: validated.notice }),
      };
      const initialAttachments = callMedia.takeRecord();
      if (initialAttachments.attachments.length > 0) entry.attachments = initialAttachments.attachments;
      if (initialAttachments.moreAttachments > 0) entry.more_attachments = initialAttachments.moreAttachments;
      if (validated.action === 'reject') {
        step.action = 'reject';
        if (validated.ruleId !== '') step.rule = validated.ruleId;
        this.steps.push(step);
        entry.rejected = { code: validated.code };
        this.record.push(entry);
        throw requestRejected(validated.code, validated.message);
      }

      try {
        const applied = await applyStageEffects(current, validated.effects, stage, late, format, this.state.submission === true, callMedia, signal);
        step.effects = applied.effects;
        step.action = 'continue';
        this.steps.push(step);
        if (applied.reasoningEffort !== undefined) {
          this.reasoningEffect = true;
          reasoningEffort = applied.reasoningEffort;
          entry.reasoning_effort = applied.reasoningEffort;
        }
        Object.assign(entry, applied.record);
        const finalAttachments = callMedia.takeRecord();
        if (finalAttachments.attachments.length > 0) entry.attachments = finalAttachments.attachments;
        if (finalAttachments.moreAttachments > 0) entry.more_attachments = finalAttachments.moreAttachments;
        if (isRecorded(entry)) this.record.push(entry);
        current = applied.request;
      } catch (error) {
        const errorClass = error instanceof InstanceFailure ? error.errorClass : 'invalid_effect';
        step.action = 'fail';
        step.error_class = errorClass;
        this.steps.push(step);
        this.logFailure(item, stage, errorClass);
        if (!item.optional) {
          this.record.push({ plugin: item.instance.plugin, name: pluginName(plugin), stage, rejected: { code: 'request_plugin_failed' } });
          throw pluginFailure();
        }
      }
    }
    return { ...outcomeOf(current), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
  }

  context(
    stage: RequestPluginStage,
    item: PlannedInstance,
    format = this.state.format,
  ): Record<string, unknown> {
    return {
      stage,
      format,
      path: this.state.path,
      model: this.state.model,
      ...(this.state.upstreamModel === undefined || this.state.upstreamModel === '' ? {} : { upstreamModel: this.state.upstreamModel }),
      group: this.state.group ?? '',
      ...(this.state.channel === undefined ? {} : { channel: { id: this.state.channel.id, type: this.state.channel.type } }),
      attempt: this.state.attempt ?? 0,
      ...(this.state.user === undefined ? {} : { user: { id: this.state.user.id, username: this.state.user.username } }),
      ...(this.state.token === undefined || this.state.token.id <= 0 ? {} : { token: { id: this.state.token.id, name: this.state.token.name } }),
      instance: { id: item.instance.id, name: item.instance.name },
      config: keywordConfigView(item.config, item.plugin?.configSchema?.keywordFields ?? []),
    };
  }

  private paramOverride(
    format: string,
    body: Record<string, unknown>,
    override: Record<string, unknown>,
  ): unknown {
    const upstreamModel = this.state.upstreamModel || this.state.model;
    const attempt = this.state.attempt ?? 0;
    const context: Record<string, unknown> = {
      model: upstreamModel,
      upstream_model: upstreamModel,
      original_model: this.state.model,
      using_group: this.state.group,
      request_path: this.state.path,
      format,
      retry_index: attempt,
      is_retry: attempt > 0,
      retry: { index: attempt, is_retry: attempt > 0 },
    };
    if (this.state.channel !== undefined) {
      context['channel_id'] = this.state.channel.id;
      context['channel_type'] = this.state.channel.type;
    }
    try {
      const result = applyParamOverride(body, override, context);
      return {
        body: result.body,
        headers: {
          set: result.headerOverride,
          remove: result.removedHeaders,
        },
      };
    } catch (error) {
      if (!(error instanceof ParamOverrideError) || !error.retryable) throw error;
      let code = error.code.trim().toLowerCase();
      if (!REJECTION_CODE.test(code)) code = 'param_override';
      const message = error.message.trim();
      return { reject: { code, message: runeCount(message) > 256 ? [...message].slice(0, 256).join('') : message } };
    }
  }

  private logUnavailable(item: PlannedInstance): void {
    const now = Date.now();
    if ((unavailableLogged.get(item.instance.id) ?? 0) > now - 60_000) return;
    unavailableLogged.set(item.instance.id, now);
    sysError(logText(
      'request plugin instance %s (%s) is unavailable, its requests fail: plugin not loaded',
      item.instance.id,
      item.instance.plugin,
    ));
  }

  logFailure(item: PlannedInstance, stage: RequestPluginStage, errorClass: RequestPluginErrorClass): void {
    const message = logText('request plugin instance %s (%s) failed at %s: %s', item.instance.id, item.instance.plugin, stage, errorClass);
    if (item.optional) sysLog(message);
    else sysError(message);
  }

  appendReplyAudit(step: RequestPluginAdminStep, entry: RequestPluginPublicRecord | null): void {
    this.steps.push(step);
    if (entry !== null) this.record.push(entry);
  }

  private async currentReportTargets(ids: readonly string[]): Promise<ReportTarget[]> {
    const result: ReportTarget[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const instance = await this.loadCurrentInstance(id);
      if (instance === null) continue;
      const generation = this.runtime.currentGeneration();
      const admitted = generation?.plugins.find((plugin) => plugin.key === instance.plugin);
      const plugin = this.runtime.getIgnoringMasterSwitch(instance.plugin);
      if (plugin === null || generation?.errors.has(instance.plugin) === true && admitted === undefined || !exportsHook(plugin, 'report')) continue;
      let prepared: ReturnType<typeof prepareConfig>;
      try {
        prepared = prepareConfig(plugin, instance.config);
      } catch {
        continue;
      }
      result.push({
        planned: {
          instance,
          plugin,
          optional: plugin.meta['optional'] === true,
          config: prepared.config,
          allowedHosts: prepared.allowedHosts,
          declaredScope: null,
          unavailable: false,
        },
        plugin,
      });
    }
    return result;
  }
}

class RequestPluginReplySessionImpl implements RequestPluginReplySession {
  private readonly states: ReplyState[];
  private readonly seen = new Set<number>();
  private stopped: { code: string; message: string } | undefined;
  private failure: RelayError | undefined;
  private finalized = false;

  constructor(
    private readonly plan: RequestPluginPlanImpl,
    targets: PlannedInstance[],
    private readonly runtime: PluginRuntime,
    private readonly stream: boolean,
  ) {
    this.states = targets.map((target) => ({
      target,
      step: adminStep(target, 'reply', 'continue'),
      entry: { plugin: target.instance.plugin, name: target.plugin === null ? { en: target.instance.plugin } : pluginName(target.plugin), stage: 'reply' },
      findings: [],
      notice: {},
      pending: new Map(),
      marks: new Map(),
      offsets: new Map(),
      passed: false,
      action: '',
      errorClass: '',
      rejected: '',
      masked: 0,
      duration: 0,
    }));
  }

  async push(outputs: readonly RequestPluginReplyOutput[], signal?: AbortSignal): Promise<RequestPluginReplyResult> {
    if (this.finalized) return { outputs: [], ...(this.stopped === undefined ? {} : { stopped: this.stopped }), ...(this.failure === undefined ? {} : { failure: this.failure }) };
    const updates = new Map<number, { text: string; final: boolean }>();
    for (const output of outputs) {
      if (!Number.isInteger(output.index) || output.index < 0 || typeof output.text !== 'string') throw new TypeError('invalid reply output');
      this.seen.add(output.index);
      updates.set(output.index, { text: output.text, final: output.final === true });
    }

    for (const state of this.states) {
      if (state.passed || state.action === 'stop' || state.action === 'fail') continue;
      const plugin = state.target.plugin;
      if (plugin === null) continue;
      const calls = [...updates].map(([index, update]) => ({
        index,
        text: (state.pending.get(index) ?? '') + update.text,
        offset: state.offsets.get(index) ?? 0,
        final: update.final,
      })).filter((output) => output.text !== '' || output.final);
      if (calls.length === 0) continue;
      const started = Date.now();
      let result: ValidatedReplyResult;
      try {
        const raw = await this.runtime.call(plugin, 'reply', undefined, {
          hook: 'reply',
          input: undefined,
          hookArgs: [
            this.plan.context('reply', state.target),
            { stream: this.stream, outputs: calls },
          ],
          allowedHosts: state.target.allowedHosts,
          keywordConfig: state.target.config,
          keywordFields: plugin.configSchema?.keywordFields ?? [],
          keywordCacheScope: `${state.target.instance.plugin}\0${state.target.instance.id}`,
          signal,
        });
        result = validateReplyResult(raw, new Map(calls.map((output) => [output.index, output.text.length])));
      } catch (error) {
        const errorClass = error instanceof InstanceFailure ? error.errorClass : runtimeErrorClass(error);
        state.duration += Math.max(0, Date.now() - started);
        state.action = 'fail';
        state.errorClass = errorClass;
        state.step.error_class = errorClass;
        state.step.error = errorDetail(errorClass, error);
        this.plan.logFailure(state.target, 'reply', errorClass);
        if (!state.target.optional) {
          state.entry.rejected = { code: 'request_plugin_failed' };
          state.rejected = 'request_plugin_failed';
          this.failure = pluginFailure();
          this.stopped = { code: 'request_plugin_failed', message: 'A request plugin failed' };
          this.finalize();
          return { outputs: [...updates].map(([index, update]) => ({ index, text: update.text })), stopped: this.stopped, failure: this.failure };
        }
        state.passed = true;
        for (const call of calls) {
          const update = updates.get(call.index);
          if (update !== undefined) update.text = call.text;
          state.pending.delete(call.index);
          state.marks.delete(call.index);
        }
        continue;
      }
      state.action = 'continue';
      state.duration += Math.max(0, Date.now() - started);
      addFindings(state.findings, result.findings);
      if (Object.keys(result.notice).length > 0) state.notice = result.notice;
      if (result.action === 'stop') {
        state.action = 'stop';
        state.entry.rejected = { code: result.code };
        state.rejected = result.code;
        this.stopped = { code: result.code, message: result.message === '' ? 'Response stopped by policy' : result.message };
        this.finalize();
        return { outputs: [...updates].map(([index, update]) => ({ index, text: update.text })), stopped: this.stopped };
      }
      if (result.action === 'pass') {
        state.passed = true;
        for (const call of calls) {
          const update = updates.get(call.index);
          if (update !== undefined) update.text = call.text;
          state.pending.delete(call.index);
          state.marks.delete(call.index);
        }
        continue;
      }
      for (const call of calls) {
        const masks = [...(state.marks.get(call.index) ?? []), ...result.masks.filter((mask) => mask.index === call.index)];
        const release = releaseReplyText(call.text, masks, result.hold, call.final);
        state.pending.set(call.index, release.held);
        state.marks.set(call.index, release.remaining);
        state.offsets.set(call.index, (state.offsets.get(call.index) ?? 0) + release.units);
        state.masked += release.applied.length;
        for (const mask of release.applied) {
          if (mask.category !== '') addFindings(state.findings, [{ rule: mask.category, category: mask.category, path: '', count: 1 }]);
        }
        const update = updates.get(call.index);
        if (update !== undefined) update.text = release.released;
      }
    }
    return { outputs: [...updates].map(([index, update]) => ({ index, text: update.text })) };
  }

  async finish(signal?: AbortSignal): Promise<RequestPluginReplyResult> {
    let outputs: RequestPluginReplyOutput[] = [];
    if (!this.finalized && this.stopped === undefined && this.failure === undefined) {
      const finals = [...this.seen].map((index) => ({ index, text: '', final: true }));
      if (finals.length > 0) outputs = (await this.push(finals, signal)).outputs;
    }
    this.finalize();
    return {
      outputs,
      ...(this.stopped === undefined ? {} : { stopped: this.stopped }),
      ...(this.failure === undefined ? {} : { failure: this.failure }),
    };
  }

  private finalize(): void {
    if (this.finalized) return;
    this.finalized = true;
    for (const state of this.states) {
      if (state.action === '') continue;
      state.step.action = state.action;
      state.step.effects = state.masked;
      state.step.findings = state.findings.map((finding) => ({ rule: finding.rule, ...(finding.category === '' ? {} : { category: finding.category }), count: finding.count }));
      state.step.duration_ms = state.duration;
      if (state.errorClass !== '') state.step.error_class = state.errorClass as RequestPluginErrorClass;
      if (state.rejected !== '') state.entry.rejected = { code: state.rejected };
      if (state.masked > 0) state.entry.masked = state.masked;
      if (state.findings.length > 0) state.entry.findings = publicFindings(state.findings);
      if (Object.keys(state.notice).length > 0) state.entry.notice = state.notice;
      this.plan.appendReplyAudit(state.step, isRecorded(state.entry) ? state.entry : null);
    }
  }
}

interface ReplyState {
  target: PlannedInstance;
  step: RequestPluginAdminStep;
  entry: RequestPluginPublicRecord;
  findings: ValidatedFinding[];
  notice: Record<string, string>;
  pending: Map<number, string>;
  marks: Map<number, { start: number; end: number; category: string }[]>;
  offsets: Map<number, number>;
  passed: boolean;
  action: '' | 'continue' | 'stop' | 'fail';
  errorClass: string;
  rejected: string;
  masked: number;
  duration: number;
}

interface AppliedEffects {
  request: NormalizedRequest;
  effects: number;
  reasoningEffort?: string;
  record: Partial<RequestPluginPublicRecord>;
}

function normalizeRequest(input: RequestPluginHookRequest): NormalizedRequest {
  const headers = sanitizeHeaders(input.headers);
  const common = {
    headers,
    form: input.form === true,
    ...(input.multipart === undefined ? {} : { multipart: input.multipart }),
    ...(input.summary === undefined ? {} : { summary: cloneJson(input.summary) }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  };
  if (input.body === undefined) return { body: undefined, readable: false, ...common };
  if (input.json === false && input.form !== true) return { body: input.body, readable: false, ...common };
  try {
    let body: unknown;
    if (Buffer.isBuffer(input.body)) body = unmarshal(input.body.toString('utf8'));
    else if (typeof input.body === 'string') body = unmarshal(input.body);
    else body = cloneJson(input.body);
    if (input.form === true && !isRecord(body)) return { body: input.body, readable: false, ...common };
    return { body, readable: true, ...common };
  } catch {
    return { body: input.body, readable: false, ...common };
  }
}

function cloneNormalized(input: NormalizedRequest): NormalizedRequest {
  return {
    body: input.readable ? cloneJson(input.body) : input.body,
    readable: input.readable,
    headers: { ...input.headers },
    form: input.form,
    ...(input.multipart === undefined ? {} : { multipart: input.multipart }),
    ...(input.summary === undefined ? {} : { summary: cloneJson(input.summary) }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  };
}

function outcomeOf(input: NormalizedRequest): RequestPluginStageOutcome {
  return {
    body: input.readable ? cloneJson(input.body) : input.body,
    readable: input.readable,
    headers: { ...input.headers },
    form: input.form,
    ...(input.multipart === undefined ? {} : { multipart: input.multipart }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  };
}

function hookRequest(current: NormalizedRequest, view: MediaView, stage: Exclude<RequestPluginStage, 'reply' | 'report'>): Record<string, unknown> {
  const request: Record<string, unknown> = { body: view.body };
  if (stage === 'outbound' || stage === 'egress') request.headers = { ...current.headers };
  if (current.form) request.form = true;
  if (view.media.length > 0) {
    request.media = view.media.map((item) => ({
      index: item.index,
      path: item.path,
      mimeType: item.mime,
      bytes: inlineMediaSize(item.data),
      ...(stage === 'outbound' && item.mime.startsWith('image/') ? imageDimensions(item.bytes) : {}),
    }));
  }
  if (stage === 'request') {
    const summary = current.summary ?? summarizeRequest(current.body);
    request.summary = { ...summary, reasoningEffort: current.reasoningEffort ?? summary.reasoningEffort };
  }
  return request;
}

function summarizeRequest(body: unknown): RequestPluginSummary {
  const request = isRecord(body) ? body : {};
  let messages: unknown = request['messages'];
  let contentKey = 'content';
  if (messages === undefined) {
    if (request['contents'] !== undefined) {
      messages = request['contents'];
      contentKey = 'parts';
    } else messages = request['input'];
  }
  let messageCount = 0;
  let lastUserTextLength = 0;
  let totalTextLength = 0;
  let hasImages = false;
  const measure = (value: unknown): { length: number; image: boolean } => {
    if (typeof value === 'string') return { length: runeCount(value), image: false };
    if (!Array.isArray(value)) return { length: 0, image: false };
    let length = 0;
    let image = false;
    for (const part of value) {
      if (!isRecord(part)) continue;
      if (typeof part['text'] === 'string') length += runeCount(part['text']);
      if (['image_url', 'input_image', 'image'].includes(String(part['type']))) image = true;
      for (const source of [part['inlineData'] ?? part['inline_data'], part['fileData'] ?? part['file_data']]) {
        if (!isRecord(source)) continue;
        const mime = source['mimeType'] ?? source['mime_type'];
        if (typeof mime === 'string' && mime.startsWith('image/')) image = true;
      }
    }
    return { length, image };
  };
  if (typeof messages === 'string') {
    messageCount = 1;
    lastUserTextLength = runeCount(messages);
    totalTextLength = lastUserTextLength;
  } else if (Array.isArray(messages)) {
    messageCount = messages.length;
    for (const item of messages) {
      if (!isRecord(item)) continue;
      const measured = measure(item[contentKey] ?? item['content']);
      totalTextLength += measured.length;
      hasImages ||= measured.image;
      if (item['role'] === 'user') lastUserTextLength = measured.length;
    }
  }
  for (const field of ['system', 'instructions', 'systemInstruction.parts', 'system_instruction.parts']) {
    let value: unknown = request;
    for (const segment of field.split('.')) value = isRecord(value) ? value[segment] : undefined;
    totalTextLength += measure(value).length;
  }
  let toolCount = 0;
  if (Array.isArray(request['tools'])) {
    for (const tool of request['tools']) {
      if (!isRecord(tool)) continue;
      const declarations = tool['functionDeclarations'] ?? tool['function_declarations'];
      toolCount += Array.isArray(declarations) ? declarations.length : 1;
    }
  }
  return { messageCount, toolCount, lastUserTextLength, totalTextLength, hasImages, reasoningEffort: '' };
}

async function applyStageEffects(
  input: NormalizedRequest,
  effects: Record<string, unknown>[],
  stage: Exclude<RequestPluginStage, 'reply' | 'report'>,
  late: boolean,
  format: string,
  submission: boolean,
  callMedia: RequestCallMedia,
  signal?: AbortSignal,
): Promise<AppliedEffects> {
  if (!input.readable) throw new InstanceFailure('invalid_effect');
  if (effects.length > MAX_EFFECTS) throw new InstanceFailure('invalid_effect');
  let body = cloneJson(input.body);
  const headers = { ...input.headers };
  const changes: RequestPluginPublicChange[] = [];
  const mediaChanges: RequestPluginPublicMedia[] = [];
  const patches: Array<{ ops: JsonPatchOperation[] }> = [];
  const mediaOperations: JsonPatchOperation[] = [];
  const rewritten: number[] = [];
  let moreChanges = 0;
  let operationCount = 0;
  let reasoningEffort: string | undefined;
  const media = input.form ? [] : scanInlineMedia(input.body).media;

  for (const effect of effects) {
    if (!isRecord(effect)) throw new InstanceFailure('invalid_effect');
    const type = effect['type'];
    if (typeof type !== 'string' || !STAGE_EFFECTS[stage].has(type)) throw new InstanceFailure('invalid_effect');
    if (input.form && type !== 'json.patch' && type !== 'media.text') throw new InstanceFailure('invalid_effect');

    if (type === 'reasoning.set') {
      assertOnlyMembers(effect, ['type', 'effort', 'override'], ['type', 'effort']);
      if (!Object.hasOwn(effect, 'effort')) throw new InstanceFailure('invalid_effect');
      const effort = effect['effort'] === null ? '' : effect['effort'];
      const override = effect['override'] === null ? false : effect['override'];
      if (typeof effort !== 'string' || effort.length === 0 || effort.length > 32 || override !== undefined && typeof override !== 'boolean') {
        throw new InstanceFailure('invalid_effect');
      }
      let parsed: ReturnType<typeof parseEffort>;
      try {
        parsed = parseEffort(effort);
      } catch {
        throw new InstanceFailure('invalid_effect');
      }
      if (parsed === '') throw new InstanceFailure('invalid_effect');
      if (input.reasoningEffort === undefined || input.reasoningEffort === '' || override === true) reasoningEffort = parsed;
      continue;
    }

    if (type === 'header.patch') {
      assertOnlyMembers(effect, ['type', 'set', 'remove'], ['type']);
      const set = effect['set'] ?? {};
      const remove = effect['remove'] ?? [];
      if (!isRecord(set) || !Array.isArray(remove)) throw new InstanceFailure('invalid_effect');
      const names = Object.keys(set);
      if (names.length + remove.length > MAX_HEADER_CHANGES) throw new InstanceFailure('invalid_effect');
      for (const name of remove) {
        if (typeof name !== 'string') throw new InstanceFailure('invalid_effect');
        const normalized = name.trim();
        if (!HEADER_NAME.test(normalized) || PROTECTED_HEADERS.has(normalized.toLowerCase())) throw new InstanceFailure('invalid_effect');
        delete headers[normalized.toLowerCase()];
      }
      for (const [name, rawValue] of Object.entries(set)) {
        const normalized = name.trim();
        const value = rawValue === null ? '' : rawValue;
        if (!HEADER_NAME.test(normalized) || PROTECTED_HEADERS.has(normalized.toLowerCase()) || typeof value !== 'string') {
          throw new InstanceFailure('invalid_effect');
        }
        if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value) || Buffer.byteLength(value) > 8192) throw new InstanceFailure('invalid_effect');
        headers[normalized.toLowerCase()] = value;
      }
      continue;
    }

    if (type === 'media.reencode') {
      assertOnlyMembers(effect, ['type', 'media', 'format', 'quality', 'maxSide'], ['type', 'media', 'format']);
      if (!Object.hasOwn(effect, 'media') || !Object.hasOwn(effect, 'format')) throw new InstanceFailure('invalid_effect');
      const index = effect['media'] === null ? 0 : effect['media'];
      const target = effect['format'] === null ? '' : effect['format'];
      const quality = effect['quality'] === null ? undefined : effect['quality'];
      const maxSide = effect['maxSide'] === null ? undefined : effect['maxSide'];
      if (!Number.isSafeInteger(index) || (index as number) < 0 || typeof target !== 'string' || !['auto', 'jpeg', 'png', 'webp'].includes(target)) {
        throw new InstanceFailure('invalid_effect');
      }
      if (quality !== undefined && (!Number.isSafeInteger(quality) || (quality as number) < 1 || (quality as number) > 100)) throw new InstanceFailure('invalid_effect');
      if (maxSide !== undefined && (!Number.isSafeInteger(maxSide) || (maxSide as number) < 16 || (maxSide as number) > 16384)) throw new InstanceFailure('invalid_effect');
      if (target === 'webp' && quality !== undefined) throw new InstanceFailure('invalid_effect');
      const item = media[index as number];
      if (item === undefined) throw new InstanceFailure('invalid_effect');
      try {
        const result = await reencodeInlineMedia(item, { format: target, ...(quality === undefined ? {} : { quality: quality as number }), ...(maxSide === undefined ? {} : { maxSide: maxSide as number }) }, signal ?? new AbortController().signal);
        if (result !== null) {
          mediaOperations.push(...result.ops);
          if (result.change !== undefined) mediaChanges.push({ index: index as number, ...result.change });
        }
      } catch {
        throw new InstanceFailure('media');
      }
      continue;
    }

    if (type === 'media.text') {
      assertOnlyMembers(effect, ['type', 'media', 'text'], ['type', 'media', 'text']);
      if (!Object.hasOwn(effect, 'media') || !Object.hasOwn(effect, 'text')) throw new InstanceFailure('invalid_effect');
      const index = effect['media'] === null ? 0 : effect['media'];
      const text = effect['text'] === null ? '' : effect['text'];
      if (!Number.isSafeInteger(index) || (index as number) < 0 || typeof text !== 'string' || Buffer.byteLength(text) > MAX_MEDIA_TEXT_BYTES) {
        throw new InstanceFailure('invalid_effect');
      }
      if (!callMedia.exists(index as number)) throw new InstanceFailure('invalid_effect');
      const item = media[index as number];
      const ref = mediaRef(index as number);
      if (item === undefined || !isRewritableMedia(item) || callMedia.readInPart(ref)) {
        callMedia.markNotRewritable(ref);
        continue;
      }
      const payload = Buffer.from(text).toString('base64');
      const value = item.mimePath === '' ? `data:${item.mime};base64,${payload}` : payload;
      mediaOperations.push({ op: 'replace', path: item.path, value });
      rewritten.push(index as number);
      continue;
    }

    assertOnlyMembers(effect, ['type', 'ops'], ['type', 'ops']);
    const rawOps = effect['ops'];
    if (!Array.isArray(rawOps)) throw new InstanceFailure('invalid_effect');
    operationCount += rawOps.length;
    if (operationCount > MAX_PATCH_OPERATIONS) throw new InstanceFailure('invalid_effect');
    const ops: JsonPatchOperation[] = rawOps.map((raw) => {
      if (!isRecord(raw)) throw new InstanceFailure('invalid_effect');
      const op = raw['op'];
      const path = raw['path'];
      if (typeof op !== 'string' || typeof path !== 'string') throw new InstanceFailure('invalid_effect');
      if (input.form && op !== 'replace') throw new InstanceFailure('invalid_effect');
      if (op === 'add' || op === 'replace' || op === 'test') {
        assertOnlyMembers(raw, ['op', 'path', 'value'], ['op', 'path', 'value']);
        if (!Object.hasOwn(raw, 'value') || containsMediaPlaceholder(raw['value'])) throw new InstanceFailure('invalid_effect');
        if (input.form && typeof raw['value'] !== 'string') throw new InstanceFailure('invalid_effect');
        assertJsonDepth(raw['value'], 0);
        return { op, path, value: cloneJson(raw['value']) };
      }
      if (op === 'remove') {
        assertOnlyMembers(raw, ['op', 'path'], ['op', 'path']);
        return { op, path };
      }
      if (op === 'move' || op === 'copy') {
        assertOnlyMembers(raw, ['op', 'path', 'from'], ['op', 'path', 'from']);
        if (typeof raw['from'] !== 'string') throw new InstanceFailure('invalid_effect');
        return { op, path, from: raw['from'] };
      }
      throw new InstanceFailure('invalid_effect');
    });
    patches.push({ ops });
  }

  if (mediaOperations.length > 0) body = applyJsonPatch(body, mediaOperations);
  for (const patch of patches) {
    const before = body;
    body = applyJsonPatch(body, patch.ops);
    for (const op of patch.ops) {
      if (op.op === 'test') continue;
      if (changes.length >= MAX_PUBLIC_CHANGES) {
        moreChanges += 1;
        continue;
      }
      changes.push(describeChange(op, before, body));
    }
  }

  assertJsonDepth(body, 0);
  if (Buffer.byteLength(marshal(body)) > MAX_BODY_BYTES) throw new InstanceFailure('invalid_effect');
  let multipart = input.multipart;
  if (input.form) {
    try {
      if (multipart !== undefined) {
        const raw = rebuildTaskMultipart(multipart, body as Record<string, unknown>);
        multipart = { ...multipart, raw, fields: cloneJson(body) as Record<string, string | string[]> };
      } else {
        const before = input.body as Record<string, unknown>;
        const after = body as Record<string, unknown>;
        if (!isRecord(after) || Object.keys(before).length !== Object.keys(after).length) throw new Error('form fields changed');
        for (const [name, value] of Object.entries(before)) {
          const next = after[name];
          if (Array.isArray(value)) {
            if (!Array.isArray(next) || next.length !== value.length || next.some((item) => typeof item !== 'string')) throw new Error('form field changed');
          } else if (typeof value !== 'string' || typeof next !== 'string') throw new Error('form field changed');
        }
      }
    } catch {
      throw new InstanceFailure('invalid_effect');
    }
  }
  if (stage === 'ingress') {
    const guarded = format === 'mj_proxy' ? ['model', 'stream', 'action', 'customId', 'content'] : ['model', 'stream'];
    for (const field of guarded) {
      if (!sameJsonMember(input.body, body, field)) throw new InstanceFailure('guard');
    }
  }
  if (stage === 'outbound' || late && !submission) {
    for (const field of BILLING_FIELDS) {
      if (!sameJsonMember(input.body, body, field)) throw new InstanceFailure('guard');
    }
  }

  for (const index of rewritten) callMedia.markRewritten(mediaRef(index));
  const record: Partial<RequestPluginPublicRecord> = {};
  if (changes.length > 0) record.changes = changes;
  if (moreChanges > 0) record.more_changes = moreChanges;
  const headerEntry = describeHeaderChanges(effects);
  if (headerEntry !== undefined) record.headers = headerEntry;
  if (mediaChanges.length > 0) record.media = mediaChanges.slice(0, MAX_PUBLIC_ATTACHMENTS);
  return {
    request: {
      body,
      readable: true,
      headers,
      form: input.form,
      ...(multipart === undefined ? {} : { multipart }),
      ...(input.summary === undefined ? {} : { summary: cloneJson(input.summary) }),
      ...(reasoningEffort === undefined
        ? input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }
        : { reasoningEffort }),
    },
    effects: effects.length,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    record,
  };
}

function validateStageResult(value: unknown, stage: Exclude<RequestPluginStage, 'reply' | 'report'>): ValidatedStageResult {
  if (!isRecord(value) || typeof value['action'] !== 'string') throw new InstanceFailure('invalid_result');
  const action = value['action'];
  const { findings, notice } = decodeNoticeAndFindings(value);
  if (action === 'continue') {
    assertResultMembers(value, ['action', 'effects', 'findings', 'notice'], ['action']);
    const effects = value['effects'];
    if (effects !== undefined && !Array.isArray(effects)) throw new InstanceFailure('invalid_result');
    if ((effects?.length ?? 0) > MAX_EFFECTS) throw new InstanceFailure('invalid_result');
    return { action, effects: (effects ?? []) as Record<string, unknown>[], findings, notice, code: '', message: '', ruleId: '' };
  }
  if (action === 'reject') {
    assertResultMembers(value, ['action', 'code', 'message', 'ruleId', 'findings', 'notice'], ['action', 'code']);
    const code = value['code'];
    const message = value['message'];
    const ruleId = value['ruleId'];
    if (typeof code !== 'string' || !REJECTION_CODE.test(code)) throw new InstanceFailure('invalid_result');
    if (message !== undefined && (typeof message !== 'string' || runeCount(message) > MAX_TEXT_RUNES)) throw new InstanceFailure('invalid_result');
    if (ruleId !== undefined && (typeof ruleId !== 'string' || runeCount(ruleId) > MAX_TEXT_RUNES)) throw new InstanceFailure('invalid_result');
    return {
      action,
      effects: [],
      findings,
      notice,
      code,
      message: typeof message === 'string' ? message : '',
      ruleId: typeof ruleId === 'string' ? ruleId : '',
    };
  }
  throw new InstanceFailure('invalid_result');
}

function validateReplyResult(value: unknown, lengths: Map<number, number>): ValidatedReplyResult {
  if (!isRecord(value) || typeof value['action'] !== 'string') throw new InstanceFailure('invalid_result');
  const action = value['action'];
  const { findings, notice } = decodeNoticeAndFindings(value);
  if (action === 'continue') {
    assertResultMembers(value, ['action', 'mask', 'hold', 'findings', 'notice'], ['action']);
    const hold = value['hold'] ?? 0;
    if (!Number.isInteger(hold) || (hold as number) < 0 || (hold as number) > MAX_REPLY_HOLD) throw new InstanceFailure('invalid_result');
    const rawMasks = value['mask'] ?? [];
    if (!Array.isArray(rawMasks) || rawMasks.length > MAX_REPLY_MASKS) throw new InstanceFailure('invalid_result');
    const masks = rawMasks.map((raw) => {
      if (!isRecord(raw)) throw new InstanceFailure('invalid_result');
      assertResultMembers(raw, ['index', 'start', 'end', 'category'], ['index', 'start', 'end']);
      const index = raw['index'];
      const start = raw['start'];
      const end = raw['end'];
      const category = raw['category'];
      if (!Number.isInteger(index) || !lengths.has(index as number) || !Number.isInteger(start) || !Number.isInteger(end)) {
        throw new InstanceFailure('invalid_result');
      }
      if ((start as number) < 0 || (start as number) >= (end as number) || (end as number) > (lengths.get(index as number) ?? 0)) {
        throw new InstanceFailure('invalid_result');
      }
      if (category !== undefined && (typeof category !== 'string' || runeCount(category) > MAX_TEXT_RUNES)) throw new InstanceFailure('invalid_result');
      return { index: index as number, start: start as number, end: end as number, category: typeof category === 'string' ? category : '' };
    });
    return { action, masks, hold: hold as number, findings, notice, code: '', message: '' };
  }
  if (action === 'pass') {
    assertResultMembers(value, ['action'], ['action']);
    return { action, masks: [], hold: 0, findings, notice, code: '', message: '' };
  }
  if (action === 'stop') {
    assertResultMembers(value, ['action', 'code', 'message', 'findings', 'notice'], ['action', 'code']);
    const code = value['code'];
    const message = value['message'];
    if (typeof code !== 'string' || !REJECTION_CODE.test(code)) throw new InstanceFailure('invalid_result');
    if (message !== undefined && (typeof message !== 'string' || runeCount(message) > MAX_TEXT_RUNES)) throw new InstanceFailure('invalid_result');
    return { action, masks: [], hold: 0, findings, notice, code, message: typeof message === 'string' ? message : '' };
  }
  throw new InstanceFailure('invalid_result');
}

function decodeNoticeAndFindings(value: Record<string, unknown>): { findings: ValidatedFinding[]; notice: Record<string, string> } {
  const notice = decodeNotice(value['notice']);
  const raw = value['findings'];
  if (raw === undefined) return { findings: [], notice };
  if (!Array.isArray(raw) || raw.length > MAX_FINDINGS) throw new InstanceFailure('invalid_result');
  const findings = raw.map((item) => {
    if (!isRecord(item)) throw new InstanceFailure('invalid_result');
    assertResultMembers(item, ['rule', 'category', 'path', 'count'], ['rule', 'count']);
    const rule = item['rule'];
    const category = item['category'];
    const path = item['path'];
    const count = item['count'];
    if (typeof rule !== 'string' || rule === '' || runeCount(rule) > MAX_TEXT_RUNES || !Number.isInteger(count) || (count as number) < 0) {
      throw new InstanceFailure('invalid_result');
    }
    if (category !== undefined && (typeof category !== 'string' || runeCount(category) > MAX_TEXT_RUNES)) throw new InstanceFailure('invalid_result');
    if (path !== undefined && (typeof path !== 'string' || runeCount(path) > MAX_TEXT_RUNES)) throw new InstanceFailure('invalid_result');
    return {
      rule,
      category: typeof category === 'string' ? category : '',
      path: typeof path === 'string' ? path : '',
      count: count as number,
    };
  });
  return { findings, notice };
}

function decodeNotice(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  let notice: Record<string, string>;
  if (typeof value === 'string') notice = { en: value };
  else if (isRecord(value)) {
    notice = {};
    for (const [locale, text] of Object.entries(value)) {
      if (typeof text !== 'string') throw new InstanceFailure('invalid_result');
      notice[locale] = text;
    }
  } else throw new InstanceFailure('invalid_result');
  if (Object.keys(notice).length > MAX_NOTICE_LOCALES || !Object.hasOwn(notice, 'en')) throw new InstanceFailure('invalid_result');
  for (const [locale, text] of Object.entries(notice)) {
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale) || text.trim() === '' || runeCount(text) > MAX_NOTICE_RUNES) {
      throw new InstanceFailure('invalid_result');
    }
  }
  return notice;
}

function releaseReplyText(
  text: string,
  masks: { start: number; end: number; category: string }[],
  hold: number,
  final: boolean,
): { released: string; held: string; units: number; applied: { start: number; end: number; category: string }[]; remaining: { start: number; end: number; category: string }[] } {
  const sorted = [...masks].sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: { start: number; end: number; category: string }[] = [];
  for (const mask of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && mask.start < last.end) {
      last.end = Math.max(last.end, mask.end);
      continue;
    }
    merged.push({ ...mask });
  }
  let cut = final ? text.length : Math.max(0, text.length - hold);
  for (const mask of merged) {
    if (mask.start < cut && cut < mask.end) cut = mask.end;
  }
  let from = 0;
  let released = '';
  const applied: { start: number; end: number; category: string }[] = [];
  for (const mask of merged) {
    if (mask.end > cut) break;
    released += text.slice(from, mask.start) + '***';
    from = mask.end;
    applied.push(mask);
  }
  released += text.slice(from, cut);
  return {
    released,
    held: text.slice(cut),
    units: cut,
    applied,
    remaining: merged.filter((mask) => mask.end > cut).map((mask) => ({ ...mask, start: mask.start - cut, end: mask.end - cut })),
  };
}

function prepareConfig(plugin: LoadedPlugin, value: unknown): { config: Record<string, unknown>; allowedHosts: string[] } {
  const config = isRecord(value) ? cloneJson(value) : {};
  const allowedHosts = new Set(stringArray(plugin.meta['allowedHosts']));
  if (plugin.configSchema !== undefined) {
    for (const host of plugin.configSchema.urlHosts(config)) allowedHosts.add(host);
  }
  return { config, allowedHosts: [...allowedHosts] };
}

function applyJsonPatch(document: unknown, operations: readonly JsonPatchOperation[]): unknown {
  let root = cloneJson(document);
  for (const operation of operations) {
    const tokens = parsePointer(operation.path);
    if (operation.op === 'test') {
      const actual = getAt(root, tokens);
      if (!actual.exists || !jsonEqual(actual.value, operation.value)) throw new InstanceFailure('invalid_effect');
      continue;
    }
    if (operation.op === 'move' || operation.op === 'copy') {
      const from = parsePointer(operation.from ?? '');
      if (operation.op === 'move' && isPrefix(from, tokens)) throw new InstanceFailure('invalid_effect');
      const source = getAt(root, from);
      if (!source.exists) throw new InstanceFailure('invalid_effect');
      if (operation.op === 'move') root = removeAt(root, from);
      root = addAt(root, tokens, cloneJson(source.value), true);
      continue;
    }
    if (operation.op === 'remove') {
      if (!getAt(root, tokens).exists) throw new InstanceFailure('invalid_effect');
      root = removeAt(root, tokens);
      continue;
    }
    if (operation.op === 'add') {
      root = addAt(root, tokens, cloneJson(operation.value), true);
      continue;
    }
    if (!getAt(root, tokens).exists) throw new InstanceFailure('invalid_effect');
    root = replaceAt(root, tokens, cloneJson(operation.value));
  }
  return root;
}

function parsePointer(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) throw new InstanceFailure('invalid_effect');
  return pointer.slice(1).split('/').map((token) => {
    if (/~(?![01])/.test(token)) throw new InstanceFailure('invalid_effect');
    return token.replaceAll('~1', '/').replaceAll('~0', '~');
  });
}

function getAt(root: unknown, tokens: readonly string[]): { exists: boolean; value?: unknown } {
  let current = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      const index = arrayIndex(token, current.length, false);
      if (!current.hasOwnProperty(index)) return { exists: false };
      current = current[index];
    } else if (isRecord(current)) {
      if (!Object.hasOwn(current, token)) return { exists: false };
      current = current[token];
    } else return { exists: false };
  }
  return { exists: true, value: current };
}

function arrayIndex(token: string, length: number, allowEnd: boolean): number {
  if (token === '-' && allowEnd) return length;
  if (!/^(0|[1-9][0-9]*)$/.test(token)) throw new InstanceFailure('invalid_effect');
  const index = Number(token);
  if (!Number.isSafeInteger(index) || index > length - (allowEnd ? 0 : 1)) throw new InstanceFailure('invalid_effect');
  return index;
}

function addAt(root: unknown, tokens: readonly string[], value: unknown, allowEnd: boolean): unknown {
  if (tokens.length === 0) return value;
  const parent = getAt(root, tokens.slice(0, -1));
  if (!parent.exists) throw new InstanceFailure('invalid_effect');
  const token = tokens[tokens.length - 1];
  if (Array.isArray(parent.value)) {
    const index = arrayIndex(token, parent.value.length, allowEnd);
    parent.value.splice(index, 0, value);
    return root;
  }
  if (isRecord(parent.value)) {
    parent.value[token] = value;
    return root;
  }
  throw new InstanceFailure('invalid_effect');
}

function removeAt(root: unknown, tokens: readonly string[]): unknown {
  if (tokens.length === 0) throw new InstanceFailure('invalid_effect');
  const parent = getAt(root, tokens.slice(0, -1));
  if (!parent.exists) throw new InstanceFailure('invalid_effect');
  const token = tokens[tokens.length - 1];
  if (Array.isArray(parent.value)) {
    const index = arrayIndex(token, parent.value.length, false);
    parent.value.splice(index, 1);
    return root;
  }
  if (isRecord(parent.value)) {
    if (!Object.hasOwn(parent.value, token)) throw new InstanceFailure('invalid_effect');
    delete parent.value[token];
    return root;
  }
  throw new InstanceFailure('invalid_effect');
}

function replaceAt(root: unknown, tokens: readonly string[], value: unknown): unknown {
  if (tokens.length === 0) return value;
  const parent = getAt(root, tokens.slice(0, -1));
  if (!parent.exists) throw new InstanceFailure('invalid_effect');
  const token = tokens[tokens.length - 1];
  if (Array.isArray(parent.value)) {
    const index = arrayIndex(token, parent.value.length, false);
    parent.value[index] = value;
    return root;
  }
  if (isRecord(parent.value)) {
    if (!Object.hasOwn(parent.value, token)) throw new InstanceFailure('invalid_effect');
    parent.value[token] = value;
    return root;
  }
  throw new InstanceFailure('invalid_effect');
}

function isPrefix(prefix: readonly string[], value: readonly string[]): boolean {
  return prefix.length <= value.length && prefix.every((token, index) => token === value[index]);
}

function describeChange(operation: JsonPatchOperation, before: unknown, after: unknown): RequestPluginPublicChange {
  const change: RequestPluginPublicChange = {
    op: operation.op,
    path: dottedPath(operation.path, before, after),
  };
  if ((operation.op === 'move' || operation.op === 'copy') && operation.from !== undefined) change.from = dottedPath(operation.from, before, after);
  if (operation.op === 'add' || operation.op === 'replace') describePublicValue(change, operation.value);
  return change;
}

function describePublicValue(change: RequestPluginPublicChange, value: unknown): void {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string' && runeCount(value) <= 64) {
    change.value = value;
    return;
  }
  if (typeof value === 'string') {
    change.type = 'string';
    change.length = runeCount(value);
  } else if (Array.isArray(value)) {
    change.type = 'array';
    change.length = value.length;
  } else {
    change.type = 'object';
    change.length = Object.keys(value as Record<string, unknown>).length;
  }
}

function dottedPath(pointer: string, ...bodies: unknown[]): string {
  const tokens = parsePointer(pointer);
  const values = [...bodies];
  let path = '';
  for (const token of tokens) {
    const parent = values.find((value) => Array.isArray(value) || isRecord(value));
    if (Array.isArray(parent)) path += `[${token}]`;
    else {
      if (path !== '') path += '.';
      path += token;
    }
    for (let index = 0; index < values.length; index += 1) values[index] = childValue(values[index], token);
  }
  return [...path].slice(0, 256).join('');
}

function childValue(value: unknown, token: string): unknown {
  if (Array.isArray(value)) {
    const index = /^(0|[1-9][0-9]*)$/.test(token) ? Number(token) : -1;
    return index >= 0 && index < value.length ? value[index] : undefined;
  }
  return isRecord(value) ? value[token] : undefined;
}

function describeHeaderChanges(effects: Record<string, unknown>[]): RequestPluginPublicRecord['headers'] {
  const set = new Set<string>();
  const remove = new Set<string>();
  for (const effect of effects) {
    if (effect['type'] !== 'header.patch') continue;
    for (const name of Object.keys(isRecord(effect['set']) ? effect['set'] as Record<string, unknown> : {})) set.add(name.trim().toLowerCase());
    for (const name of Array.isArray(effect['remove']) ? effect['remove'] : []) if (typeof name === 'string') remove.add(name.trim().toLowerCase());
  }
  if (set.size === 0 && remove.size === 0) return undefined;
  return { set: [...set].sort(), remove: [...remove].sort() };
}

function sameJsonMember(left: unknown, right: unknown, path: string): boolean {
  const tokens = path.split('.');
  const previous = getAt(left, tokens);
  const next = getAt(right, tokens);
  return previous.exists === next.exists && (!previous.exists || jsonEqual(previous.value, next.value));
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number') return left === right;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
  }
  return false;
}

function assertJsonDepth(value: unknown, depth: number): void {
  if (depth > MAX_JSON_DEPTH) throw new InstanceFailure('invalid_effect');
  if (Array.isArray(value)) {
    for (const item of value) assertJsonDepth(item, depth + 1);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) assertJsonDepth(item, depth + 1);
  }
}

function containsMediaPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return MEDIA_PLACEHOLDER.test(value);
  if (Array.isArray(value)) return value.some(containsMediaPlaceholder);
  if (isRecord(value)) return Object.values(value).some(containsMediaPlaceholder);
  return false;
}

function instanceView(instance: RequestPluginInstance): RequestPluginInstanceView {
  return {
    id: instance.id,
    name: instance.name,
    plugin: instance.plugin,
    enabled: instance.enabled,
    global: instance.global,
    groups: [...instance.groups],
    models: [...instance.models],
    config: cloneJson(instance.config),
    ...(instance.pluginScope === null ? {} : {
      plugin_scope: {
        models: [...instance.pluginScope.models],
        channel_types: [...instance.pluginScope.channelTypes],
      },
    }),
  };
}

function randomRequestPluginId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return `rp_${[...randomBytes(5)].map((byte) => alphabet[byte & 31]).join('')}`;
}

function optionalString(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new RequestPluginInputError('Invalid parameters');
  return value;
}

function optionalBoolean(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new RequestPluginInputError('Invalid parameters');
  return value;
}

function equalScope(left: RequestPluginScope, right: RequestPluginScope): boolean {
  return sameItems(left.models, right.models) && sameItems(left.channelTypes, right.channelTypes);
}

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item));
}

interface ModelModifierSettings {
  relay: RelayModelSettings;
  claudeThinkingAdapterEnabled: boolean;
  geminiThinkingAdapterEnabled: boolean;
}

function modelModifierEffort(model: string, settings: ModelModifierSettings): string {
  try {
    if (shouldPreserveThinkingSuffix(model, settings.relay)) return '';
    const explicit = parseExplicitModelModifiers(model);
    if (explicit.hasThinking) return effectiveEffort(explicit.intent);
    if (shouldPreserveThinkingSuffix(explicit.base, settings.relay)) return '';
    const legacy = parseLegacyModelSuffix(
      explicit.base,
      settings.claudeThinkingAdapterEnabled,
      settings.geminiThinkingAdapterEnabled,
      (name) => shouldPreserveEffortTail(name, settings.relay),
    );
    return legacy.found ? effectiveEffort(legacy.intent) : '';
  } catch {
    return '';
  }
}

function reasoningEffortFromBody(format: string, body: unknown): string {
  if (!isRecord(body)) return '';
  const firstString = (path: string): { exists: boolean; value: string } => {
    const value = getAt(body, path.split('.'));
    if (!value.exists) return { exists: false, value: '' };
    return { exists: true, value: typeof value.value === 'string' ? value.value.trim() : '' };
  };
  const fromBudget = (path: string): { exists: boolean; value: string } => {
    const value = getAt(body, path.split('.'));
    if (!value.exists) return { exists: false, value: '' };
    if (typeof value.value !== 'number') return { exists: true, value: '' };
    const budget = value.value;
    return { exists: true, value: budget === 0 ? 'none' : budget < 0 || budget > 8192 ? 'high' : budget <= 1024 ? 'low' : 'medium' };
  };
  if (format === 'openai') {
    const direct = firstString('reasoning_effort');
    if (direct.exists && direct.value !== '') return direct.value;
    const reasoning = isRecord(body['reasoning']) ? body['reasoning'] : {};
    if (Object.hasOwn(reasoning, 'enabled')) {
      if (typeof reasoning['enabled'] !== 'boolean') return '';
      if (!reasoning['enabled']) return 'none';
      const effort = firstString('reasoning.effort');
      if (effort.exists && effort.value !== '') return effort.value;
      const budget = fromBudget('reasoning.max_tokens');
      if (budget.exists) return budget.value;
      return 'high';
    }
    const effort = firstString('reasoning.effort');
    if (effort.exists && effort.value !== '') return effort.value;
    return fromBudget('reasoning.max_tokens').value;
  }
  if (format === 'openai_responses') return firstString('reasoning.effort').value;
  if (format === 'claude') {
    const effort = firstString('output_config.effort');
    if (effort.exists && effort.value !== '') return effort.value;
    const type = firstString('thinking.type');
    if (type.value === 'disabled') return 'none';
    const budget = fromBudget('thinking.budget_tokens');
    if (budget.exists) return budget.value;
    return type.value === 'enabled' || type.value === 'adaptive' ? 'high' : '';
  }
  if (format === 'gemini') {
    for (const path of ['generationConfig.thinkingConfig.thinkingLevel', 'generation_config.thinking_config.thinking_level']) {
      const level = firstString(path);
      if (level.exists) return level.value;
    }
    for (const path of ['generationConfig.thinkingConfig.thinkingBudget', 'generation_config.thinking_config.thinking_budget']) {
      const budget = fromBudget(path);
      if (budget.exists) return budget.value;
    }
  }
  return '';
}

function hookOutcome(outcome: RequestPluginStageOutcome): RequestPluginHookRequest {
  return {
    body: outcome.body,
    json: outcome.readable,
    headers: outcome.headers,
    ...(outcome.reasoningEffort === undefined ? {} : { reasoningEffort: outcome.reasoningEffort }),
  };
}

function headerView(headers: Record<string, string>, records: readonly RequestPluginPublicRecord[]): RequestPluginDryRunResult['headers'] {
  const set: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) set[canonicalHeaderKey(name)] = value;
  const remove: string[] = [];
  for (const record of records) {
    for (const raw of record.headers?.remove ?? []) {
      const name = canonicalHeaderKey(raw);
      if (!Object.hasOwn(headers, name.toLowerCase()) && !remove.includes(name)) remove.push(name);
    }
  }
  return { set, remove };
}

function canonicalHeaderKey(name: string): string {
  return name.trim().split('-').map((part) => part === '' ? '' : part[0].toUpperCase() + part.slice(1).toLowerCase()).join('-');
}

function rejectionFromError(error: RelayError, steps: readonly RequestPluginAdminStep[]): RequestPluginDryRunResult['rejected'] {
  const instance = [...steps].reverse().find((step) => step.action === 'reject')?.instance ?? '';
  const match = / \(code: ([a-z0-9_.-]{1,64})\)$/.exec(error.message);
  const code = match?.[1] ?? 'request_rejected';
  const message = match === null ? error.message : error.message.slice(0, match.index);
  return { instance, code, message };
}

function rejectionFromSteps(
  steps: readonly RequestPluginAdminStep[],
  stopped?: { code: string; message: string },
): RequestPluginDryRunResult['rejected'] {
  const instance = [...steps].reverse().find((step) => step.action === 'stop' || step.action === 'reject')?.instance ?? '';
  return { instance, code: stopped?.code ?? 'request_rejected', message: stopped?.message ?? '' };
}

function failureFromSteps(steps: readonly RequestPluginAdminStep[]): RequestPluginDryRunResult['failed'] {
  const step = [...steps].reverse().find((item) => item.action === 'fail');
  return {
    instance: step?.instance ?? '',
    error: step?.error ?? step?.error_class ?? 'error',
  };
}

function errorDetail(errorClass: RequestPluginErrorClass, error: unknown): string {
  const message = error instanceof Error && error.message !== '' ? error.message : String(error);
  return `${errorClass}: ${message}`;
}

function parseInstance(value: unknown): RequestPluginInstance | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || value['id'] === '' || typeof value['name'] !== 'string' || typeof value['plugin'] !== 'string' || typeof value['enabled'] !== 'boolean') return null;
  const rawScope = value['plugin_scope'];
  let pluginScope: RequestPluginScope | null = null;
  if (rawScope !== undefined && rawScope !== null) {
    pluginScope = parseScope(rawScope);
    if (pluginScope === null) return null;
  }
  return {
    id: value['id'],
    name: value['name'],
    plugin: value['plugin'],
    enabled: value['enabled'],
    global: value['global'] === true,
    groups: stringArray(value['groups']),
    models: stringArray(value['models']),
    config: value['config'] ?? null,
    pluginScope,
  };
}

function parseDeclaredScope(value: unknown): RequestPluginScope | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return null;
  for (const key of Object.keys(value)) if (key !== 'models' && key !== 'channelTypes') return null;
  const models = stringArray(value['models']);
  const channelTypes = Array.isArray(value['channelTypes'])
    ? value['channelTypes'].filter((item): item is number => Number.isInteger(item) && (item as number) > 0)
    : [];
  if (value['models'] !== undefined && (!Array.isArray(value['models']) || models.length !== value['models'].length)) return null;
  if (value['channelTypes'] !== undefined && (!Array.isArray(value['channelTypes']) || channelTypes.length !== value['channelTypes'].length)) return null;
  if (models.length === 0 && channelTypes.length === 0) return null;
  if (models.length > 100 || models.some((model) => model === '' || model.trim() !== model || runeCount(model) > 128) || channelTypes.length > 64) return null;
  if (new Set(models).size !== models.length || new Set(channelTypes).size !== channelTypes.length) return null;
  return { models, channelTypes };
}

function parseScope(value: unknown): RequestPluginScope | null {
  if (!isRecord(value)) return null;
  const rawModels = value['models'];
  if (rawModels !== undefined && rawModels !== null && !Array.isArray(rawModels)) return null;
  const models: string[] = [];
  for (const item of rawModels ?? []) {
    if (item === null) models.push('');
    else if (typeof item === 'string') models.push(item);
    else return null;
  }
  const rawTypes = value['channel_types'];
  if (rawTypes !== undefined && rawTypes !== null && !Array.isArray(rawTypes)) return null;
  const channelTypes: number[] = [];
  for (const item of rawTypes ?? []) {
    if (item === null) channelTypes.push(0);
    else if (typeof item === 'number' && Number.isSafeInteger(item)) channelTypes.push(item);
    else return null;
  }
  return { models, channelTypes };
}

function scopeCovers(scope: RequestPluginScope, model: string, base: string, channelType: number): boolean {
  if (scope.models.length > 0 && !scope.models.includes(model) && !scope.models.includes(base)) return false;
  return scope.channelTypes.length === 0 || channelType > 0 && scope.channelTypes.includes(channelType);
}

function hasRequestProcessingPart(plugin: LoadedPlugin): boolean {
  return REQUEST_PLUGIN_STAGES.some((stage) => exportsHook(plugin, stage));
}

function exportsHook(plugin: LoadedPlugin, stage: RequestPluginStage): boolean {
  return plugin.exports.includes(stage) && plugin.exportTypes[stage] === 'function';
}

function pluginName(plugin: LoadedPlugin): Record<string, string> {
  if (isRecord(plugin.meta['name_i18n'])) {
    const result: Record<string, string> = {};
    for (const [locale, name] of Object.entries(plugin.meta['name_i18n'])) if (typeof name === 'string') result[locale] = name;
    if (Object.keys(result).length > 0) return result;
  }
  return { en: typeof plugin.meta['name'] === 'string' ? plugin.meta['name'] : plugin.key };
}

function adminStep(
  item: PlannedInstance,
  stage: RequestPluginStage,
  action: RequestPluginAdminStep['action'],
  effects = 0,
  findings: readonly RequestPluginFinding[] = [],
  errorClass?: RequestPluginErrorClass,
): RequestPluginAdminStep {
  return {
    instance: item.instance.id,
    name: item.instance.name,
    plugin: item.instance.plugin,
    ...(item.plugin === null ? {} : { version: item.plugin.version }),
    stage,
    action,
    effects,
    ...(findings.length === 0 ? {} : { findings: [...findings] }),
    duration_ms: 0,
    ...(errorClass === undefined ? {} : { error_class: errorClass }),
  };
}

function publicFindings(findings: readonly ValidatedFinding[]): { category?: string; count: number }[] {
  const result: { category?: string; count: number }[] = [];
  for (const finding of findings) {
    const previous = result.find((item) => item.category === (finding.category === '' ? undefined : finding.category));
    if (previous === undefined) result.push({ ...(finding.category === '' ? {} : { category: finding.category }), count: finding.count });
    else previous.count += finding.count;
  }
  return result;
}

function addFindings(target: ValidatedFinding[], findings: readonly ValidatedFinding[]): void {
  for (const finding of findings) {
    const previous = target.find((item) => item.rule === finding.rule && item.category === finding.category);
    if (previous !== undefined) previous.count += finding.count;
    else if (target.length < MAX_FINDINGS) target.push({ ...finding });
  }
}

function isRecorded(entry: RequestPluginPublicRecord): boolean {
  return entry.changes !== undefined && entry.changes.length > 0 || entry.headers !== undefined || entry.reasoning_effort !== undefined ||
    entry.media !== undefined && entry.media.length > 0 || entry.attachments !== undefined && entry.attachments.length > 0 ||
    entry.masked !== undefined && entry.masked > 0 || entry.findings !== undefined && entry.findings.length > 0 || entry.rejected !== undefined || entry.unchecked === true;
}

function capPublicRecord(record: readonly RequestPluginPublicRecord[]): RequestPluginPublicRecord[] {
  const items = [...record];
  let counted = 0;
  const last = items.at(-1);
  if (isRecord(last) && typeof last['truncated'] === 'number' && last['truncated'] > 0) {
    counted = last['truncated'] as number;
    items.pop();
  }
  const kept = items.slice(0, MAX_PUBLIC_RECORDS);
  while (true) {
    const dropped = items.length - kept.length + counted;
    const capped = dropped > 0 ? [...kept, { truncated: dropped }] : kept;
    if (kept.length === 0 || Buffer.byteLength(marshal(capped)) <= MAX_PUBLIC_RECORD_BYTES) return capped;
    kept.pop();
  }
}

function sanitizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.trim().toLowerCase();
    if (value !== undefined && !PROTECTED_HEADERS.has(lower)) result[lower] = value;
  }
  return result;
}

function requestRejected(code: string, message: string): RelayError {
  const text = message === '' ? 'Request rejected by policy' : message;
  return new RelayError(400, {
    message: `${text} (code: ${code})`,
    type: 'invalid_request_error',
    param: '',
    code: 'request_rejected',
  }, true);
}

function pluginFailure(): RelayError {
  return new RelayError(500, {
    message: 'A request plugin failed',
    type: 'new_api_error',
    param: '',
    code: 'request_plugin_failed',
  }, true);
}

function runtimeErrorClass(error: unknown): RequestPluginErrorClass {
  const kind = pluginErrorKind(error);
  if (kind === 'admission') return 'timeout';
  if (kind === 'throw' || kind === 'timeout' || kind === 'canceled' || kind === 'memory' || kind === 'invalid_result') return kind;
  return 'error';
}

function assertOnlyMembers(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new InstanceFailure('invalid_effect');
  for (const key of required) if (!Object.hasOwn(value, key)) throw new InstanceFailure('invalid_effect');
}

function assertResultMembers(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new InstanceFailure('invalid_result');
  for (const key of required) if (!Object.hasOwn(value, key)) throw new InstanceFailure('invalid_result');
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return unmarshal(marshal(value)) as T;
}

function runeCount(value: string): number {
  return [...value].length;
}

function escapePointer(value: string): string {
  return value.replaceAll('~', '~0').replaceAll('/', '~1');
}
