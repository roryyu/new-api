import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Prisma, Task } from '../../generated/sqlite';
import { marshal } from '../common/json';
import type { ChannelSettings } from '../relaykit/dto/channel-settings';
import {
  sendChannelHttp,
  type ChannelHttpRequest,
  type ChannelHttpResponse,
  type ChannelHttpMethod,
  type ChannelHttpStreamResponse,
} from './channel-http';

export const TASK_POLL_MAX_RESPONSE_BYTES = Number.MAX_SAFE_INTEGER;
export const TASK_POLLING_ADAPTOR_FACTORY = Symbol('TASK_POLLING_ADAPTOR_FACTORY');

export interface TaskPollingInitContext {
  channelType: number;
  channelId: number;
  baseUrl: string;
  apiKey: string;
  keyIndex?: number;
  proxy: string;
  settings: ChannelSettings;
  headersOverride: unknown;
  channelOther: unknown;
  http: TaskPollingHttpClient;
}

export interface TaskPollingHttpClient {
  request(settings: ChannelSettings, request: ChannelHttpRequest, maxBytes?: number): Promise<ChannelHttpResponse>;
}

export interface TaskPollResult {
  code?: number;
  taskId?: string;
  status: string;
  reason?: string;
  url?: string;
  remoteUrl?: string;
  progress?: string;
  completionTokens?: number;
  totalTokens?: number;
  usageFacts?: Record<string, unknown> | null;
  pluginState?: Prisma.InputJsonValue | null;
}

export interface BatchTaskPollResult {
  taskInfo: TaskPollResult;
  action?: string;
  submitTime?: bigint;
  startTime?: bigint;
  finishTime?: bigint;
  data?: Prisma.InputJsonValue | null;
}

export interface TaskPollingAdaptor {
  init(context: TaskPollingInitContext): void;
  fetchTask(
    baseUrl: string,
    key: string,
    task: Task,
    proxy: string,
    signal: AbortSignal,
  ): Promise<ChannelHttpResponse>;
  parseTaskResult(
    task: Task,
    response: ChannelHttpResponse,
    body: Buffer,
    signal: AbortSignal,
  ): Promise<TaskPollResult>;
  adjustBillingOnComplete(task: Task, result: TaskPollResult, signal: AbortSignal): number | Promise<number>;
}

export interface BatchTaskPollingAdaptor extends TaskPollingAdaptor {
  fetchMode(): string;
  fetchBatchTasks(
    baseUrl: string,
    key: string,
    tasks: Task[],
    proxy: string,
    signal: AbortSignal,
  ): Promise<ChannelHttpResponse>;
  parseBatchResult(
    tasks: Task[],
    response: ChannelHttpResponse,
    body: Buffer,
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, BatchTaskPollResult>>;
}

export interface TaskUploadFile {
  ref: string;
  field: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface TaskOriginContext {
  taskId: string;
  upstreamTaskId: string;
  action: string;
  status: string;
  data: Prisma.InputJsonValue | null;
}

export interface TaskSubmissionContext {
  taskId: string;
  userId: number;
  group: string;
  action: string;
  platform: string;
  pluginKey: string;
  model: string;
  originModel: string;
  upstreamModel: string;
  properties: Record<string, unknown>;
  request: Record<string, unknown>;
  requestHeaders?: Record<string, string>;
  files?: TaskUploadFile[];
  fileContents?: Record<string, Buffer>;
  originTaskId?: string;
  originTasks?: TaskOriginContext[];
  replyLimit?: number;
}

export interface TaskSubmissionSseClient {
  write(frame: string): boolean | Promise<boolean>;
  cut(): void;
}

export interface TaskSubmitResult {
  taskId?: string;
  data?: Prisma.InputJsonValue | null;
  state?: Prisma.InputJsonValue | null;
  immediate?: TaskPollResult | null;
  settleAtReservation?: boolean;
}

export interface TaskSubmitRequest {
  url: string;
  method?: ChannelHttpMethod;
  headers?: Record<string, string>;
  body?: unknown;
  responseType?: 'json' | 'sse';
  action?: string;
  model?: string;
  rewriteModel?: string;
}

export interface TaskArtifact {
  key: string;
  type: 'video' | 'audio' | 'image' | 'file';
  mime_type?: string;
  content_path?: Array<string | number>;
  remote_url?: string;
  descriptor?: ChannelHttpRequest;
  credentialless?: boolean;
}

export interface TaskContentRequest extends ChannelHttpRequest {
  contentPath?: Array<string | number>;
  mimeType?: string;
  credentialless?: boolean;
}

export interface TaskArtifactClientRequest {
  method: string;
  headers: Record<string, string>;
}

/**
 * A poller that also exposes the artifact hooks, mirroring Go's
 * `service.TaskArtifactProvider` interface assertion on a channel adaptor
 * (controller/task.go, service/task_artifact.go).
 */
export interface TaskArtifactProvider extends TaskPollingAdaptor {
  listArtifacts?(task: Task, signal: AbortSignal): Promise<TaskArtifact[]>;
  buildContentRequest?(task: Task, artifactKey: string, clientRequest: TaskArtifactClientRequest, signal: AbortSignal): Promise<TaskContentRequest | null>;
  toOpenAIVideo?(task: Task): Record<string, unknown>;
}

export interface TaskSubmissionAdaptor extends TaskArtifactProvider {
  buildSubmitRequest(context: TaskSubmissionContext, signal: AbortSignal): Promise<TaskSubmitRequest>;
  submit?(context: TaskSubmissionContext, response: ChannelHttpStreamResponse, client: TaskSubmissionSseClient, signal: AbortSignal): Promise<TaskSubmitResult>;
  parseSubmitResponse(context: TaskSubmissionContext, response: ChannelHttpResponse, body: Buffer, signal: AbortSignal): Promise<TaskSubmitResult>;
  adjustBillingOnSubmit?(context: TaskSubmissionContext, result: TaskSubmitResult, signal: AbortSignal): Record<string, number> | Promise<Record<string, number>>;
  parseSubmitEvent?(context: TaskSubmissionContext, response: ChannelHttpResponse, body: Buffer, signal: AbortSignal): Promise<TaskSubmitResult>;
  extractUsageFacts?(context: TaskSubmissionContext, signal: AbortSignal): Promise<Record<string, unknown>>;
  estimateBilling?(context: TaskSubmissionContext, signal: AbortSignal): Promise<Record<string, number>>;
  usageSchema?(upstreamModel: string, model: string): Record<string, unknown>;
  relaysModel?(model: string): boolean;
  pluginMetadata?(): Record<string, unknown> | null;
  credentialAccount?(): string;
}

export type TaskPollingAdaptorFactory = (platform: string, plugin?: import('../plugin-runtime/runtime').LoadedPlugin) => TaskArtifactProvider | null | undefined;

@Injectable()
export class TaskAdaptorRegistry {
  constructor(
    @Optional()
    @Inject(TASK_POLLING_ADAPTOR_FACTORY)
    private readonly factory: TaskPollingAdaptorFactory | null = null,
  ) {}

  get(platform: string, plugin?: import('../plugin-runtime/runtime').LoadedPlugin): TaskArtifactProvider | null {
    return this.factory?.(platform, plugin) ?? null;
  }

  getSubmission(platform: string, plugin?: import('../plugin-runtime/runtime').LoadedPlugin): TaskSubmissionAdaptor | null {
    const adaptor = this.get(platform, plugin);
    return adaptor !== null && isTaskSubmissionAdaptor(adaptor) ? adaptor : null;
  }

  hasFactory(): boolean {
    return this.factory !== null;
  }
}

/** Go asserts a poller to the submitter interface; the two required hooks are the discriminator. */
function isTaskSubmissionAdaptor(adaptor: TaskArtifactProvider): adaptor is TaskSubmissionAdaptor {
  const candidate: Partial<TaskSubmissionAdaptor> = adaptor;
  return typeof candidate.buildSubmitRequest === 'function' && typeof candidate.parseSubmitResponse === 'function';
}

@Injectable()
export class TaskPollingHttp implements TaskPollingHttpClient {
  request(settings: ChannelSettings, request: ChannelHttpRequest, maxBytes = TASK_POLL_MAX_RESPONSE_BYTES): Promise<ChannelHttpResponse> {
    return sendChannelHttp({ setting: marshal(settings) }, { ...request, maxBytes });
  }
}
