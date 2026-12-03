import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Midjourney, Prisma } from '../../generated/sqlite';

import { apiSuccess } from '../common/api-response';
import {
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  CHANNEL_TYPE_MIDJOURNEY,
  CHANNEL_TYPE_MIDJOURNEY_PLUS,
  quotaPerUnit,
  ROLE_ADMIN_USER,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { quotaFromFloatStrict } from '../common/quota-math';
import { newMessage } from '../common/message';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { t } from '../i18n';
import {
  MsgRelayGroupSaturated,
  MsgRelayModelPriceNotConfigured,
  MsgRelayModelPriceNotConfiguredAdmin,
  MsgRelayTaskChannelDisabled,
} from '../i18n/keys';
import { ChannelSelectionError, RelayChannelRouter } from '../model/channel-select';
import { ChannelAffinityService } from './channel-affinity';
import { sendChannelHttp } from './channel-http';
import { MidjourneyBillingService, type MidjourneyBillingTask, type MidjourneyRelayInfo } from './midjourney';
import type { RelayAccess } from './relay-access';
import { loadArtifactFetchPolicy, validateArtifactTarget } from './task-artifact';
import { DEFAULT_MODEL_PRICES, DEFAULT_MODEL_RATIOS } from '../setting/ratio-setting/default-pricing';
import { groupRatio, loadGroupSettings } from '../setting/ratio-setting/group';
import { loadPricingSettings } from '../setting/ratio-setting/pricing';
import { getQuotaSetting } from '../setting/operation-setting/quota-setting';
import { WebSocketManagerService } from './websocket-manager';

// options the host does not carry yet; the original implementation ships them
// defaulted off except `MjForwardUrlEnabled`, which is read from the option
// table at request time below.
const MJ_ACCOUNT_FILTER_ENABLED = false;
const MJ_NOTIFY_ENABLED = false;
const MJ_MODE_CLEAR_ENABLED = false;
const MJ_ACTION_CHECK_SUCCESS_ENABLED = false;
const MJ_FORWARD_URL_ENABLED_DEFAULT = true;

const MJ_SUBMIT_TIMEOUT_MS = 60_000;
const MJ_IMAGE_SEED_TIMEOUT_MS = 30_000;
const MJ_CHANNEL_TYPES = [CHANNEL_TYPE_MIDJOURNEY, CHANNEL_TYPE_MIDJOURNEY_PLUS] as const;

const MJ_ERROR_UNKNOWN = 5;
const MJ_REQUEST_ERROR = 4;

const MJ_ACTION_IMAGINE = 'IMAGINE';
const MJ_ACTION_DESCRIBE = 'DESCRIBE';
const MJ_ACTION_BLEND = 'BLEND';
const MJ_ACTION_UPSCALE = 'UPSCALE';
const MJ_ACTION_VARIATION = 'VARIATION';
const MJ_ACTION_REROLL = 'REROLL';
const MJ_ACTION_INPAINT = 'INPAINT';
const MJ_ACTION_MODAL = 'MODAL';
const MJ_ACTION_ZOOM = 'ZOOM';
const MJ_ACTION_CUSTOM_ZOOM = 'CUSTOM_ZOOM';
const MJ_ACTION_SHORTEN = 'SHORTEN';
const MJ_ACTION_HIGH_VARIATION = 'HIGH_VARIATION';
const MJ_ACTION_LOW_VARIATION = 'LOW_VARIATION';
const MJ_ACTION_PAN = 'PAN';
const MJ_ACTION_SWAP_FACE = 'SWAP_FACE';
const MJ_ACTION_UPLOAD = 'UPLOAD';
const MJ_ACTION_VIDEO = 'VIDEO';
const MJ_ACTION_EDITS = 'EDITS';

/** `dto.MidjourneyRequest`. */
export interface MidjourneyRequest {
  prompt: string;
  customId: string;
  botType: string;
  notifyHook: string;
  action: string;
  index: number;
  state: string;
  taskId: string;
  base64Array: string[] | null;
  content: string;
  maskBase64: string;
}

/** `dto.MidjourneyResponse`. */
export interface MidjourneyResponse {
  code: number;
  description: string;
  properties: unknown;
  result: string;
}

/** The `*dto.MidjourneyResponse` error a relay handler hands back to the writer. */
export interface MidjourneyError {
  code: number;
  description: string;
  result: string;
}

export type MjRelayKind =
  | 'submit-action'
  | 'submit-modal'
  | 'submit-shorten'
  | 'submit-imagine'
  | 'submit-change'
  | 'submit-simple-change'
  | 'submit-describe'
  | 'submit-blend'
  | 'submit-edits'
  | 'submit-video'
  | 'submit-upload'
  | 'swap-face'
  | 'task-fetch'
  | 'image-seed'
  | 'task-list';

type MjChannelSelection = Awaited<ReturnType<RelayChannelRouter['select']>>;

interface MjPriceData {
  quota: number;
  modelPrice: number;
  groupRatio: number;
}

@Injectable()
export class MidjourneyRelayService {
  constructor(
    private readonly database: DatabaseService,
    private readonly billing: MidjourneyBillingService,
    private readonly affinity: ChannelAffinityService,
    private readonly sockets: WebSocketManagerService,
  ) {}

  /**
   * `controller.RelayMidjourney` + `relay.RelayMidjourney*`: the relay handler
   * returns an MJ error for the controller writer, or null after it wrote the
   * success response itself.
   */
  async handle(
    kind: MjRelayKind,
    req: Request,
    res: Response,
    access: RelayAccess,
    requestUrl: string,
  ): Promise<MidjourneyError | null> {
    switch (kind) {
      case 'task-fetch':
        return this.taskFetch(req, res, access);
      case 'task-list':
        return this.taskFetchByCondition(req, res, access);
      case 'image-seed':
        return this.imageSeed(req, res, access, requestUrl);
      default:
        return this.relaySubmit(kind, req, res, access, requestUrl);
    }
  }

  /** `relay.RelayMidjourneyImage` — public upstream image proxy. */
  async image(res: Response, taskId: string): Promise<void> {
    const task = await this.database.main.midjourney.findFirst({ where: { mj_id: taskId } });
    if (task === null) {
      res.status(400).json({ error: 'midjourney_task_not_found' });
      return;
    }
    const url = task.image_url;
    // The original implementation validates the URL through the site fetch policy on every path: fully
    // SSRF-protected when no channel proxy is used, and a one-shot check when
    // the connection is made by the channel proxy.
    try {
      const policy = await loadArtifactFetchPolicy(this.database);
      await validateArtifactTarget(new URL(url), policy);
    } catch (error) {
      res.status(403).json({ error: `request blocked: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    const channel = await this.database.main.channel.findUnique({ where: { id: task.channel_id } });
    let status: number;
    let body: Buffer;
    let contentType: string;
    try {
      if (channel === null) {
        const clientResponse = await fetch(url);
        status = clientResponse.status;
        body = Buffer.from(await clientResponse.arrayBuffer());
        contentType = clientResponse.headers.get('content-type') ?? '';
      } else {
        const channelResponse = await sendChannelHttp({ setting: channel.setting ?? '' }, { method: 'GET', url });
        status = channelResponse.status;
        body = channelResponse.body;
        contentType = headerValue(channelResponse.headers, 'content-type');
      }
    } catch {
      res.status(500).json({ error: 'http_get_image_failed' });
      return;
    }
    if (status !== 200) {
      res.status(status).json({ error: body.toString('utf8') });
      return;
    }
    res.setHeader('Content-Type', contentType !== '' ? contentType : 'image/jpeg');
    res.send(body);
  }

  /** `GET /api/mj/self` — `controller.GetUserMidjourney`. */
  async dashboardSelf(req: Request, res: Response, userId: number): Promise<void> {
    await this.dashboardList(req, res, userId);
  }

  /** `GET /api/mj` — `controller.GetAllMidjourney`. */
  async dashboardAll(req: Request, res: Response): Promise<void> {
    await this.dashboardList(req, res, null);
  }

  private async dashboardList(req: Request, res: Response, userId: number | null): Promise<void> {
    const { page, pageSize } = pageQuery(req);
    const startIdx = (page - 1) * pageSize;
    const where: Prisma.MidjourneyWhereInput = {};
    if (userId !== null) where.user_id = userId;
    const mjId = queryText(req, 'mj_id');
    if (mjId !== '') where.mj_id = mjId;
    if (userId === null) {
      // The original implementation passes the raw `channel_id` string into `channel_id =?`; a
      // non-numeric value matches nothing.
      const channelIdText = queryText(req, 'channel_id');
      if (channelIdText !== '' && queryInteger(req, 'channel_id') === null) {
        apiSuccess(res, { page, page_size: pageSize, total: 0, items: [] });
        return;
      }
      const channelId = queryInteger(req, 'channel_id');
      if (channelId !== null) where.channel_id = channelId;
    }
    const start = queryInteger(req, 'start_timestamp');
    const end = queryInteger(req, 'end_timestamp');
    const submitTime: Prisma.IntFilter = {};
    if (start !== null) submitTime.gte = start;
    if (end !== null) submitTime.lte = end;
    if (submitTime.gte !== undefined || submitTime.lte !== undefined) where.submit_time = submitTime;

    const [rows, total] = await Promise.all([
      this.database.main.midjourney.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: startIdx,
        take: pageSize,
      }),
      this.database.main.midjourney.count({ where }),
    ]);

    const forward = await this.mjForwardSettings();
    const items = rows.map((row) => dashboardTaskJson(row, forward.enabled ? forward.serverAddress : null));
    apiSuccess(res, { page, page_size: pageSize, total, items });
  }

  private async mjForwardSettings(): Promise<{ enabled: boolean; serverAddress: string }> {
    const rows = await this.database.main.option.findMany({
      where: { key: { in: ['MjForwardUrlEnabled', 'ServerAddress'] } },
      select: { key: true, value: true },
    });
    let enabled = MJ_FORWARD_URL_ENABLED_DEFAULT;
    let serverAddress = '';
    for (const row of rows) {
      if (row.key === 'MjForwardUrlEnabled') {
        const value = row.value.trim().toLowerCase();
        if (value !== '') enabled = value === 'true' || value === '1';
      } else if (row.key === 'ServerAddress') {
        serverAddress = row.value.trim();
      }
    }
    return { enabled, serverAddress };
  }

  /** `relay.RelayMidjourneyTask` — local task fetch, no upstream call. */
  private async taskFetch(req: Request, res: Response, access: RelayAccess): Promise<MidjourneyError | null> {
    const taskId = String(req.params['id'] ?? '');
    const originTask = await this.database.main.midjourney.findFirst({
      where: { user_id: access.user.id, mj_id: taskId },
    });
    if (originTask === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'task_no_found');
    const forward = await this.mjForwardSettings();
    const dto = mjTaskDto(originTask, forward.enabled ? forward.serverAddress : null);
    res.setHeader('Content-Type', 'application/json');
    res.status(200).send(marshal(dto));
    return null;
  }

  /** `RelayModeMidjourneyTaskFetchByCondition` — local task list, no upstream call. */
  private async taskFetchByCondition(req: Request, res: Response, access: RelayAccess): Promise<MidjourneyError | null> {
    let list: string[] = [];
    try {
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      const value = unmarshal((rawBody !== undefined ? rawBody : Buffer.from('')).toString('utf8'));
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const ids = (value as Record<string, unknown>)['ids'];
        if (ids !== undefined && ids !== null) {
          if (!Array.isArray(ids) || !ids.every((entry) => typeof entry === 'string')) {
            return mjErrorWrapper(MJ_REQUEST_ERROR, 'do_request_failed');
          }
          list = ids as string[];
        }
      } else {
        return mjErrorWrapper(MJ_REQUEST_ERROR, 'do_request_failed');
      }
    } catch {
      return mjErrorWrapper(MJ_REQUEST_ERROR, 'do_request_failed');
    }
    const tasks: Record<string, unknown>[] = [];
    if (list.length > 0) {
      const originTasks = await this.database.main.midjourney.findMany({
        where: { user_id: access.user.id, mj_id: { in: list } },
      });
      const forward = await this.mjForwardSettings();
      for (const originTask of originTasks) tasks.push(mjTaskDto(originTask, forward.enabled ? forward.serverAddress : null));
    }
    res.setHeader('Content-Type', 'application/json');
    res.status(200).send(marshal(tasks));
    return null;
  }

  /** `relay.RelayMidjourneyTaskImageSeed` — forwards the seed query upstream. */
  private async imageSeed(req: Request, res: Response, access: RelayAccess, requestUrl: string): Promise<MidjourneyError | null> {
    const taskId = String(req.params['id'] ?? '');
    const originTask = await this.database.main.midjourney.findFirst({
      where: { user_id: access.user.id, mj_id: taskId },
    });
    if (originTask === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'task_no_found');
    const channel = await this.database.main.channel.findUnique({ where: { id: originTask.channel_id } });
    if (channel === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'get_channel_info_failed');
    if (channel.status !== CHANNEL_STATUS_ENABLED) {
      return mjErrorWrapper(MJ_REQUEST_ERROR, t(null, MsgRelayTaskChannelDisabled));
    }
    const requestPath = mjRequestPath(requestUrl);
    const result = await this.doMjHttpRequest({
      method: 'GET',
      url: `${channel.base_url ?? ''}${requestPath}`,
      contentType: headerValue(req.headers, 'content-type'),
      accept: headerValue(req.headers, 'accept'),
      secret: '',
      timeoutMs: MJ_IMAGE_SEED_TIMEOUT_MS,
      channelSetting: channel.setting ?? '',
    });
    if (result.error !== null) return result.error;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.status(result.statusCode).send(marshal(result.response));
    return null;
  }

  /**
   * `relay.RelayMidjourneySubmit` / `relay.RelaySwapFace` after the
   * distributor's channel selection.
   */
  private async relaySubmit(
    kind: MjRelayKind,
    req: Request,
    res: Response,
    access: RelayAccess,
    requestUrl: string,
  ): Promise<MidjourneyError | null> {
    const selected = await this.selectSubmitChannel(access, kind, req, requestUrl);
    if (selected instanceof SelectionFailure) return selected.error;
    const startedAt = Date.now();
    return kind === 'swap-face'
      ? this.swapFace(req, res, access, selected.router, selected.selection, requestUrl, startedAt)
      : this.submit(kind, req, res, access, requestUrl, selected.router, selected.selection, startedAt);
  }

  /** The distributor stage for submits: derive the MJ model, pick a channel. */
  private async selectSubmitChannel(
    access: RelayAccess,
    kind: MjRelayKind,
    req: Request,
    requestUrl: string,
  ): Promise<{ router: RelayChannelRouter; selection: MjChannelSelection } | SelectionFailure> {
    let model = '';
    if (kind === 'swap-face') {
      model = covertMjpActionToModelName(MJ_ACTION_SWAP_FACE);
    } else {
      const midj = parseMidjourneyRequest(req);
      if (midj === null) return new SelectionFailure(mjErrorWrapper(MJ_REQUEST_ERROR, 'bind_request_body_failed'));
      const derived = mjRequestModel(kind, midj);
      if (derived.error !== null) return new SelectionFailure(derived.error);
      model = derived.model;
    }
    const router = new RelayChannelRouter(
      access.group,
      access.autoGroups,
      access.token.cross_group_retry,
      access.pinnedChannelId,
      access.retry.times,
      this.affinity,
    );
    try {
      const selection = await router.select(this.database.main, model, MJ_CHANNEL_TYPES, requestUrl);
      return { router, selection };
    } catch (error) {
      if (error instanceof ChannelSelectionError) {
        return new SelectionFailure(mjErrorWrapper(MJ_REQUEST_ERROR, error.message));
      }
      throw error;
    }
  }

  /** `relay.RelaySwapFace`. */
  private async swapFace(
    req: Request,
    res: Response,
    access: RelayAccess,
    router: RelayChannelRouter,
    selection: MjChannelSelection,
    requestUrl: string,
    startedAt: number,
  ): Promise<MidjourneyError | null> {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    let swap: Record<string, unknown> | null = null;
    try {
      const value = unmarshal((rawBody !== undefined ? rawBody : Buffer.from('')).toString('utf8'));
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) swap = value as Record<string, unknown>;
    } catch {
      swap = null;
    }
    if (swap === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'bind_request_body_failed');
    const sourceBase64 = stringValue(swap, 'sourceBase64');
    const targetBase64 = stringValue(swap, 'targetBase64');
    if (sourceBase64 === null || targetBase64 === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'bind_request_body_failed');
    if (sourceBase64 === '' || targetBase64 === '') {
      return mjErrorWrapper(MJ_REQUEST_ERROR, 'sour_base64_and_target_base64_is_required');
    }

    const modelName = covertMjpActionToModelName(MJ_ACTION_SWAP_FACE);
    const price = await this.mjPriceData(access, selection.group, modelName);
    if (price.error !== null) return price.error;

    const userQuota = await this.userQuota(access.user.id);
    if (userQuota.error !== null) return userQuota.error;
    if (userQuota.quota - price.data.quota < 0) {
      return { code: MJ_REQUEST_ERROR, description: 'quota_not_enough', result: '' };
    }

    const requestPath = mjRequestPath(requestUrl);
    const result = await this.doMjHttpRequest({
      method: 'POST',
      url: `${selection.channel.base_url ?? ''}${requestPath}`,
      contentType: headerValue(req.headers, 'content-type'),
      accept: headerValue(req.headers, 'accept'),
      secret: selection.usingKey,
      rawBody: rawBody !== undefined ? rawBody.toString('utf8') : '',
      timeoutMs: MJ_SUBMIT_TIMEOUT_MS,
      channelSetting: selection.channel.setting ?? '',
    });
    if (result.error !== null) return result.error;
    const accepted = result.statusCode === 200 && result.response.code === 1;

    const task: MidjourneyBillingTask = {
      id: 0,
      user_id: access.user.id,
      channel_id: selection.channel.id,
      mj_id: result.response.result,
      action: MJ_ACTION_SWAP_FACE,
      quota: 0,
      token_id: 0,
      billing_channel_id: 0,
    };
    let prepared = false;
    try {
      prepared = this.billing.prepareMidjourneyTaskBilling(
        this.relayInfo(access, task.channel_id),
        task,
        price.data.quota,
        result.statusCode === 200 && result.response.code === 1,
      );
    } catch (error) {
      sysError(`error consuming Midjourney quota: ${error instanceof Error ? error.message : String(error)}`);
    }
    let created: Midjourney | null = null;
    try {
      created = await this.database.main.midjourney.create({ data: {
        code: result.response.code,
        user_id: task.user_id,
        action: task.action,
        mj_id: task.mj_id,
        prompt: 'InsightFace',
        prompt_en: '',
        description: result.response.description,
        state: '',
        submit_time: BigInt(startedAt),
        start_time: BigInt(Date.now()),
        finish_time: 0n,
        image_url: '',
        video_url: '',
        video_urls: '',
        status: '',
        progress: '0%',
        fail_reason: '',
        channel_id: task.channel_id,
        quota: task.quota,
        buttons: '',
        properties: '',
        token_id: task.token_id,
        billing_channel_id: task.billing_channel_id,
      } });
    } catch {
      return mjErrorWrapper(MJ_REQUEST_ERROR, 'insert_midjourney_task_failed');
    }
    task.id = created.id;
    let applied = false;
    try {
      const settlement = await this.billing.settleMidjourneyTaskBilling(this.relayInfo(access, task.channel_id), task, prepared);
      applied = settlement.applied;
      if (settlement.error !== null) sysError(`error settling Midjourney quota: ${settlement.error.message}`);
    } catch (error) {
      sysError(`error settling Midjourney quota: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (accepted) await router.record(selection.channel.id);
    if (applied) {
      await this.recordMjConsumeLog(access, selection, modelName, task, price.data, {
        key: 'Model fixed price {{model_price}}, group ratio {{group_ratio}}, action {{action}}',
        params: { action: MJ_ACTION_SWAP_FACE },
      });
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.status(result.statusCode).send(marshal(result.response));
    return null;
  }

  /** `relay.RelayMidjourneySubmit`. */
  private async submit(
    kind: MjRelayKind,
    req: Request,
    res: Response,
    access: RelayAccess,
    requestUrl: string,
    router: RelayChannelRouter,
    selection: MjChannelSelection,
    startedAt: number,
  ): Promise<MidjourneyError | null> {
    let consumeQuota = true;
    const midj = parseMidjourneyRequest(req);
    if (midj === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'bind_request_body_failed');
    let relayMode: 'imagine' | 'describe' | 'edits' | 'shorten' | 'blend' | 'upload' | 'change' | 'simple-change' | 'modal' | 'video' =
      kindToSubmitMode(kind);
    if (kind === 'submit-action') {
      const covered = coverPlusActionToNormalAction(midj);
      if (covered !== null) return covered;
      relayMode = 'change';
    }
    if (relayMode === 'video') midj.action = MJ_ACTION_VIDEO;

    let baseURL = selection.channel.base_url ?? '';
    let taskChannelId = selection.channel.id;
    if (relayMode === 'imagine') {
      if (midj.prompt === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'prompt_is_required');
      midj.action = MJ_ACTION_IMAGINE;
    } else if (relayMode === 'describe') {
      midj.action = MJ_ACTION_DESCRIBE;
    } else if (relayMode === 'edits') {
      midj.action = MJ_ACTION_EDITS;
    } else if (relayMode === 'shorten') {
      midj.action = MJ_ACTION_SHORTEN;
    } else if (relayMode === 'blend') {
      midj.action = MJ_ACTION_BLEND;
    } else if (relayMode === 'upload') {
      midj.action = MJ_ACTION_UPLOAD;
    } else if (midj.taskId !== '') {
      let mjId = '';
      if (relayMode === 'change') {
        if (midj.taskId === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'task_id_is_required');
        else if (midj.action === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'action_is_required');
        else if (midj.index === 0) return mjErrorWrapper(MJ_REQUEST_ERROR, 'index_is_required');
        mjId = midj.taskId;
      } else if (relayMode === 'simple-change') {
        if (midj.content === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'content_is_required');
        const params = convertSimpleChangeParams(midj.content);
        if (params === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'content_parse_failed');
        mjId = params.taskId;
        midj.action = params.action;
      } else if (relayMode === 'modal') {
        mjId = midj.taskId;
        midj.action = MJ_ACTION_MODAL;
      } else if (relayMode === 'video') {
        midj.action = MJ_ACTION_VIDEO;
        if (midj.taskId === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'task_id_is_required');
        else if (midj.action === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'action_is_required');
        mjId = midj.taskId;
      }
      const originTask = await this.database.main.midjourney.findFirst({
        where: { user_id: access.user.id, mj_id: mjId },
      });
      if (originTask === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'task_not_found');
      if (MJ_ACTION_CHECK_SUCCESS_ENABLED && originTask.status !== 'SUCCESS' && relayMode !== 'modal') {
        return mjErrorWrapper(MJ_REQUEST_ERROR, 'task_status_not_success');
      }
      const originChannel = await this.database.main.channel.findUnique({ where: { id: originTask.channel_id } });
      if (originChannel === null) return mjErrorWrapper(MJ_REQUEST_ERROR, 'get_channel_info_failed');
      if (originChannel.status !== CHANNEL_STATUS_ENABLED) {
        return mjErrorWrapper(MJ_REQUEST_ERROR, t(null, MsgRelayTaskChannelDisabled));
      }
      baseURL = originChannel.base_url ?? '';
      taskChannelId = originTask.channel_id;
      midj.prompt = originTask.prompt;
    }

    if (midj.action === MJ_ACTION_INPAINT || midj.action === MJ_ACTION_CUSTOM_ZOOM) consumeQuota = false;

    const requestPath = mjRequestPath(requestUrl);
    const modelName = covertMjpActionToModelName(midj.action);
    const price = await this.mjPriceData(access, selection.group, modelName);
    if (price.error !== null) return price.error;

    const userQuota = await this.userQuota(access.user.id);
    if (userQuota.error !== null) return userQuota.error;
    if (consumeQuota && userQuota.quota - price.data.quota < 0) {
      return { code: MJ_REQUEST_ERROR, description: 'quota_not_enough', result: '' };
    }

    const result = await this.doMjHttpRequest({
      method: 'POST',
      url: `${baseURL}${requestPath}`,
      contentType: headerValue(req.headers, 'content-type'),
      accept: headerValue(req.headers, 'accept'),
      // The original implementation sends the distributor-selected channel's key (`ContextKeyChannelKey`)
      // even when an origin-task submission overrides the target channel.
      secret: selection.usingKey,
      rawBody: (req as Request & { rawBody?: Buffer }).rawBody?.toString('utf8') ?? '',
      timeoutMs: MJ_SUBMIT_TIMEOUT_MS,
      channelSetting: selection.channel.setting ?? '',
    });
    if (result.error !== null) return result.error;
    const statusCode = result.statusCode;
    const response = result.response;
    // The original implementation captures the row `code` before the code-21 rewrite below.
    const insertCode = response.code;
    let code = response.code;
    let responseBody = result.body;
    const extras = {
      imageUrl: '',
      status: '',
      progress: '0%',
      startTime: 0n,
      finishTime: 0n,
      failReason: '',
    };

    if (code === 3) {
      // No available account instance — auto-disable the task's channel.
      const channel = await this.database.main.channel.findUnique({ where: { id: taskChannelId } });
      const autoBan = channel === null || channel.auto_ban === null || channel.auto_ban === 1;
      if (channel !== null && autoBan && access.channelDisable.enabled) {
        const updated = await this.database.main.channel.updateMany({
          where: { id: taskChannelId, status: { not: CHANNEL_STATUS_MANUALLY_DISABLED } },
          data: { status: CHANNEL_STATUS_MANUALLY_DISABLED },
        });
        if (updated.count > 0) {
          await this.sockets.closeChannelsAndBroadcast([taskChannelId], 'channel disabled');
        }
      }
    }
    if (code !== 1 && code !== 21 && code !== 22) {
      extras.failReason = response.description;
      consumeQuota = false;
    }
    if (code === 21) {
      const properties = response.properties;
      if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
        const imageUrl = (properties as Record<string, unknown>)['imageUrl'];
        const status = (properties as Record<string, unknown>)['status'];
        if (typeof imageUrl === 'string' && typeof status === 'string' && imageUrl !== '') {
          extras.imageUrl = imageUrl;
          extras.status = status;
          if (status === 'SUCCESS') {
            extras.progress = '100%';
            extras.startTime = BigInt(Date.now());
            extras.finishTime = extras.startTime;
            code = 1;
          }
        }
      }
      if (midj.action !== MJ_ACTION_INPAINT && midj.action !== MJ_ACTION_CUSTOM_ZOOM) {
        responseBody = Buffer.from(responseBody.toString('utf8').replaceAll('"code":21', '"code":1'));
      }
    }
    if (code === 1 && midj.action === MJ_ACTION_UPLOAD) {
      extras.progress = '100%';
      extras.status = 'SUCCESS';
    }

    const task: MidjourneyBillingTask = {
      id: 0,
      user_id: access.user.id,
      channel_id: taskChannelId,
      mj_id: response.result,
      action: midj.action,
      quota: 0,
      token_id: 0,
      billing_channel_id: 0,
    };
    let prepared = false;
    try {
      prepared = this.billing.prepareMidjourneyTaskBilling(
        this.relayInfo(access, task.channel_id),
        task,
        price.data.quota,
        consumeQuota && statusCode === 200,
      );
    } catch (error) {
      sysError(`error consuming Midjourney quota: ${error instanceof Error ? error.message : String(error)}`);
    }
    let created: Midjourney | null = null;
    try {
      created = await this.database.main.midjourney.create({ data: {
        code: insertCode,
        user_id: task.user_id,
        action: task.action,
        mj_id: task.mj_id,
        prompt: midj.prompt,
        prompt_en: '',
        description: response.description,
        state: '',
        submit_time: BigInt(startedAt),
        start_time: extras.startTime,
        finish_time: extras.finishTime,
        image_url: extras.imageUrl,
        video_url: '',
        video_urls: '',
        status: extras.status,
        progress: extras.progress,
        fail_reason: extras.failReason,
        channel_id: task.channel_id,
        quota: task.quota,
        buttons: '',
        properties: '',
        token_id: task.token_id,
        billing_channel_id: task.billing_channel_id,
      } });
    } catch {
      return mjErrorWrapper(MJ_REQUEST_ERROR, 'insert_midjourney_task_failed');
    }
    task.id = created.id;
    let applied = false;
    try {
      const settlement = await this.billing.settleMidjourneyTaskBilling(this.relayInfo(access, task.channel_id), task, prepared);
      applied = settlement.applied;
      if (settlement.error !== null) sysError(`error settling Midjourney quota: ${settlement.error.message}`);
    } catch (error) {
      sysError(`error settling Midjourney quota: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (statusCode === 200 && (response.code === 1 || response.code === 21 || response.code === 22)) {
      await router.record(selection.channel.id);
    }
    if (applied) {
      await this.recordMjConsumeLog(access, selection, modelName, task, price.data, {
        key: 'Model fixed price {{model_price}}, group ratio {{group_ratio}}, action {{action}}, ID {{id}}',
        params: { action: midj.action, id: response.result },
      });
    }

    if (response.code === 22) {
      responseBody = Buffer.from(responseBody.toString('utf8').replaceAll('"code":22', '"code":1'));
    }
    // The original implementation writes the forwarded body without a Content-Type header; net/http then
    // sniffs the JSON body to `text/plain; charset=utf-8`.
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.status(statusCode).send(responseBody);
    return null;
  }

  private relayInfo(access: RelayAccess, channelId: number): MidjourneyRelayInfo {
    return {
      userId: access.user.id,
      tokenId: access.token.id,
      channelId,
      channelMeta: {},
      billingSource: null,
      isPlayground: false,
    };
  }

  private async userQuota(userId: number): Promise<{ quota: number; error: null } | { quota: 0; error: MidjourneyError }> {
    try {
      const user = await this.database.main.user.findUnique({ where: { id: userId }, select: { quota: true } });
      if (user === null) {
        return { quota: 0, error: mjErrorWrapper(MJ_REQUEST_ERROR, 'user not found') };
      }
      return { quota: Number(user.quota), error: null };
    } catch (error) {
      return {
        quota: 0,
        error: mjErrorWrapper(MJ_REQUEST_ERROR, error instanceof Error ? error.message : String(error)),
      };
    }
  }

  /** `helper.ModelPriceHelperPerCall` — fixed price per call, else ratio/2 pre-consume. */
  private async mjPriceData(
    access: RelayAccess,
    group: string,
    modelName: string,
  ): Promise<{ data: MjPriceData; error: null } | { data: null; error: MidjourneyError }> {
    const priceError = (message: string): MidjourneyError => mjErrorWrapper(MJ_REQUEST_ERROR, message);
    try {
      const [settings, groupSettings] = await Promise.all([
        loadPricingSettings(this.database.main),
        loadGroupSettings(this.database.main),
      ]);
      const ratio = groupRatio(access.user.group, group, groupSettings);
      let modelPrice = 0;
      let modelRatio = 0;
      let usePrice = false;
      if (Object.hasOwn(settings.modelPrices, modelName)) {
        modelPrice = settings.modelPrices[modelName];
        usePrice = true;
      } else if (Object.hasOwn(DEFAULT_MODEL_PRICES, modelName)) {
        modelPrice = DEFAULT_MODEL_PRICES[modelName];
        usePrice = true;
      } else if (Object.hasOwn(settings.modelRatios, modelName)) {
        modelRatio = settings.modelRatios[modelName];
      } else if (Object.hasOwn(DEFAULT_MODEL_RATIOS, modelName)) {
        modelRatio = DEFAULT_MODEL_RATIOS[modelName];
      } else if (acceptUnsetRatioModel(access)) {
        modelRatio = 37.5;
      } else {
        const key = access.user.role >= ROLE_ADMIN_USER
          ? MsgRelayModelPriceNotConfiguredAdmin
          : MsgRelayModelPriceNotConfigured;
        return { data: null, error: priceError(t(null, key, { Model: modelName })) };
      }
      let quota: number;
      if (usePrice) {
        quota = quotaFromFloatStrict(modelPrice * quotaPerUnit.value * ratio);
        if (!getQuotaSetting().enableFreeModelPreConsume && (ratio === 0 || modelPrice === 0)) quota = 0;
      } else {
        quota = quotaFromFloatStrict((modelRatio / 2) * quotaPerUnit.value * ratio);
        if (!getQuotaSetting().enableFreeModelPreConsume && (ratio === 0 || modelRatio === 0)) quota = 0;
      }
      return { data: { quota, modelPrice, groupRatio: ratio }, error: null };
    } catch (error) {
      return { data: null, error: priceError(error instanceof Error ? error.message : String(error)) };
    }
  }

  /**
   * `service.DoMidjourneyHttpRequest`: re-marshal the body without the disabled
   * fields, forward with the channel secret as `mj-api-secret`, and parse the
   * Midjourney response (falling back to the upload response shape).
   */
  private async doMjHttpRequest(options: {
    method: 'GET' | 'POST';
    url: string;
    contentType: string;
    accept: string;
    secret: string;
    rawBody?: string;
    timeoutMs: number;
    channelSetting: string;
  }): Promise<
    | { statusCode: number; response: MidjourneyResponse; body: Buffer; error: null }
    | { statusCode: number; response: MidjourneyResponse; body: Buffer; error: MidjourneyError }
  > {
    let requestBody: Buffer;
    if (options.method !== 'GET') {
      let mapResult: unknown;
      try {
        mapResult = unmarshal(options.rawBody ?? '');
      } catch {
        return {
          statusCode: 500,
          response: emptyMjResponse(MJ_ERROR_UNKNOWN, 'read_request_body_failed'),
          body: Buffer.alloc(0),
          error: mjErrorWrapper(MJ_ERROR_UNKNOWN, 'read_request_body_failed'),
        };
      }
      if (mapResult === null || typeof mapResult !== 'object' || Array.isArray(mapResult)) {
        return {
          statusCode: 500,
          response: emptyMjResponse(MJ_ERROR_UNKNOWN, 'read_request_body_failed'),
          body: Buffer.alloc(0),
          error: mjErrorWrapper(MJ_ERROR_UNKNOWN, 'read_request_body_failed'),
        };
      }
      const map = mapResult as Record<string, unknown>;
      if (!MJ_ACCOUNT_FILTER_ENABLED) delete map['accountFilter'];
      if (!MJ_NOTIFY_ENABLED) delete map['notifyHook'];
      if (MJ_MODE_CLEAR_ENABLED && typeof map['prompt'] === 'string') {
        map['prompt'] = (map['prompt'] as string)
          .replaceAll('--fast', '')
          .replaceAll('--relax', '')
          .replaceAll('--turbo', '');
      }
      // The original implementation marshals the parsed map; encoding/json emits sorted map keys.
      requestBody = Buffer.from(marshal(map, true));
    } else {
      // The original implementation marshals the nil map for GET requests, sending a literal `null`.
      requestBody = Buffer.from('null');
    }
    const headers: Record<string, string> = {
      'Content-Type': options.contentType,
      Accept: options.accept,
    };
    if (options.secret !== '') {
      headers['mj-api-secret'] = options.secret.replace(/^Bearer /, '');
    }
    let response;
    try {
      response = await sendChannelHttp({ setting: options.channelSetting }, {
        method: options.method,
        url: options.url,
        headers,
        body: requestBody,
        timeoutMs: options.timeoutMs,
      });
    } catch {
      return {
        statusCode: 500,
        response: emptyMjResponse(MJ_ERROR_UNKNOWN, 'do_request_failed'),
        body: Buffer.alloc(0),
        error: mjErrorWrapper(MJ_ERROR_UNKNOWN, 'do_request_failed'),
      };
    }
    const status = response.status;
    const text = response.body.toString('utf8');
    const parsed = parseMjResponseText(text);
    if (parsed !== null) {
      return { statusCode: status, response: parsed, body: response.body, error: null };
    }
    if (response.body.length === 0) {
      return {
        statusCode: status,
        response: emptyMjResponse(MJ_ERROR_UNKNOWN, 'empty_response_body'),
        body: response.body,
        error: mjErrorWrapper(MJ_ERROR_UNKNOWN, 'empty_response_body'),
      };
    }
    const uploads = parseMjUploadResponseText(text);
    if (uploads !== null) {
      // The original implementation leaves `midjResponse` at its zero value when only the upload shape
      // parses; the raw body is what reaches the client.
      return { statusCode: status, response: { code: 0, description: '', properties: null, result: '' }, body: response.body, error: null };
    }
    return {
      statusCode: status,
      response: emptyMjResponse(MJ_ERROR_UNKNOWN, 'unmarshal_response_body_failed'),
      body: response.body,
      error: mjErrorWrapper(MJ_ERROR_UNKNOWN, 'unmarshal_response_body_failed'),
    };
  }

  /** `model.RecordConsumeLog` + user/channel used-quota updates for MJ billing. */
  private async recordMjConsumeLog(
    access: RelayAccess,
    selection: MjChannelSelection,
    modelName: string,
    task: MidjourneyBillingTask,
    price: MjPriceData,
    message: { key: string; params: Record<string, unknown> },
  ): Promise<void> {
    const billingChannelId = task.billing_channel_id > 0 ? task.billing_channel_id : task.channel_id;
    const row: Prisma.LogUncheckedCreateInput = {
      user_id: BigInt(access.user.id),
      created_at: BigInt(Math.floor(Date.now() / 1000)),
      type: 2n,
      content: marshal([newMessage(message.key, {
        model_price: price.modelPrice.toFixed(2),
        group_ratio: price.groupRatio.toFixed(2),
        ...message.params,
      })]),
      username: '',
      token_name: access.token.name,
      model_name: modelName,
      quota: BigInt(task.quota),
      prompt_tokens: 0n,
      completion_tokens: 0n,
      use_time: 0n,
      is_stream: false,
      channel_id: BigInt(billingChannelId),
      token_id: BigInt(task.token_id),
      group: selection.group,
      ip: access.clientIp,
      request_id: '',
      upstream_request_id: '',
      other: marshal({
        model_price: price.modelPrice,
        group_ratio: price.groupRatio,
        request_path: this.requestPathOf(selection),
        ...(selection.isMultiKey ? { is_multi_key: true, multi_key_index: selection.multiKeyIndex } : {}),
      }),
    };
    try {
      const user = await this.database.main.user.findUnique({
        where: { id: access.user.id },
        select: { username: true },
      }).catch(() => null);
      row.username = user?.username ?? '';
      if (this.database.clickHouseLog !== null) {
        await this.database.clickHouseLog.insert({
          table: 'logs',
          format: 'JSONEachRow',
          values: [{
            ...row,
            user_id: Number(row.user_id),
            created_at: Number(row.created_at),
            type: Number(row.type),
            quota: Number(row.quota),
            prompt_tokens: 0,
            completion_tokens: 0,
            use_time: 0,
            is_stream: 0,
            channel_id: Number(row.channel_id),
            token_id: Number(row.token_id),
            other: unmarshal(row.other as string) as Record<string, unknown>,
          }],
        });
      } else if (this.database.separateLogDatabase) {
        if (this.database.log === null) throw new Error('log database is unavailable');
        await this.database.log.log.create({ data: row });
      } else {
        await this.database.main.log.create({ data: row });
      }
    } catch (error) {
      sysError(`failed to record Midjourney consume log: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    try {
      await this.database.main.user.updateMany({
        where: { id: access.user.id },
        data: { used_quota: { increment: BigInt(task.quota) }, request_count: { increment: 1 } },
      });
      await this.database.main.channel.updateMany({
        where: { id: billingChannelId },
        data: { used_quota: { increment: BigInt(task.quota) } },
      });
    } catch (error) {
      sysError(`failed to update used quota for Midjourney consume: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** `appendRequestPath`: URL path without the query string. */
  private requestPathOf(selection: MjChannelSelection): string {
    const routerPath = (selection as MjChannelSelection & { requestPath?: string }).requestPath;
    if (typeof routerPath === 'string' && routerPath !== '') {
      const idx = routerPath.indexOf('?');
      return idx === -1 ? routerPath : routerPath.slice(0, idx);
    }
    return '';
  }
}

/** Carries an MJ error out of channel selection without going through throws. */
class SelectionFailure {
  constructor(readonly error: MidjourneyError) {}
}

function mjErrorWrapper(code: number, description: string): MidjourneyError {
  return { code, description, result: '' };
}

function emptyMjResponse(code: number, description: string): MidjourneyResponse {
  return { code, description, properties: null, result: '' };
}

function covertMjpActionToModelName(action: string): string {
  if (action === MJ_ACTION_SWAP_FACE) return 'swap_face';
  return `mj_${action.toLowerCase()}`;
}

/** `service.GetMjRequestModel` for the distributor stage. */
function mjRequestModel(
  kind: MjRelayKind,
  midj: MidjourneyRequest,
): { model: string; error: MidjourneyError | null } {
  let action = '';
  if (kind === 'submit-action') {
    const covered = coverPlusActionToNormalAction(midj);
    if (covered !== null) return { model: '', error: covered };
    action = midj.action;
  } else {
    switch (kind) {
      case 'submit-imagine': action = MJ_ACTION_IMAGINE; break;
      case 'submit-video': action = MJ_ACTION_VIDEO; break;
      case 'submit-edits': action = MJ_ACTION_EDITS; break;
      case 'submit-describe': action = MJ_ACTION_DESCRIBE; break;
      case 'submit-blend': action = MJ_ACTION_BLEND; break;
      case 'submit-shorten': action = MJ_ACTION_SHORTEN; break;
      case 'submit-change': action = midj.action; break;
      case 'submit-modal': action = MJ_ACTION_MODAL; break;
      case 'swap-face': action = MJ_ACTION_SWAP_FACE; break;
      case 'submit-upload': action = MJ_ACTION_UPLOAD; break;
      case 'submit-simple-change': {
        const params = convertSimpleChangeParams(midj.content);
        if (params === null) return { model: '', error: mjErrorWrapper(MJ_REQUEST_ERROR, 'invalid_request') };
        action = params.action;
        break;
      }
      default:
        return { model: '', error: mjErrorWrapper(MJ_REQUEST_ERROR, 'unknown_relay_action') };
    }
  }
  return { model: covertMjpActionToModelName(action), error: null };
}

function kindToSubmitMode(kind: MjRelayKind): 'imagine' | 'describe' | 'edits' | 'shorten' | 'blend' | 'upload' | 'change' | 'simple-change' | 'modal' | 'video' {
  switch (kind) {
    case 'submit-imagine': return 'imagine';
    case 'submit-describe': return 'describe';
    case 'submit-edits': return 'edits';
    case 'submit-shorten': return 'shorten';
    case 'submit-blend': return 'blend';
    case 'submit-upload': return 'upload';
    case 'submit-change':
    case 'submit-action': return 'change';
    case 'submit-simple-change': return 'simple-change';
    case 'submit-modal': return 'modal';
    case 'submit-video': return 'video';
    default: return 'change';
  }
}

/** `service.CoverPlusActionToNormalAction` — returns an MJ error, or null. */
function coverPlusActionToNormalAction(midj: MidjourneyRequest): MidjourneyError | null {
  const customId = midj.customId;
  if (customId === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'custom_id_is_required');
  const splits = customId.split('::');
  if (splits.length < 2) return mjErrorWrapper(MJ_REQUEST_ERROR, 'unknown_action');
  let action = splits[1];
  if (action === 'JOB') {
    action = splits.length > 2 ? splits[2] : '';
  }
  if (action === '') return mjErrorWrapper(MJ_REQUEST_ERROR, 'unknown_action');
  if (action.includes('upsample')) {
    const index = Number.parseInt(splits[3] ?? '', 10);
    if (Number.isNaN(index)) return mjErrorWrapper(MJ_REQUEST_ERROR, 'index_parse_failed');
    midj.index = index;
    midj.action = MJ_ACTION_UPSCALE;
  } else if (action.includes('variation')) {
    midj.index = 1;
    if (action === 'variation') {
      const index = Number.parseInt(splits[3] ?? '', 10);
      if (Number.isNaN(index)) return mjErrorWrapper(MJ_REQUEST_ERROR, 'index_parse_failed');
      midj.index = index;
      midj.action = MJ_ACTION_VARIATION;
    } else if (action === 'low_variation') {
      midj.action = MJ_ACTION_LOW_VARIATION;
    } else if (action === 'high_variation') {
      midj.action = MJ_ACTION_HIGH_VARIATION;
    }
  } else if (action.includes('pan')) {
    midj.action = MJ_ACTION_PAN;
    midj.index = 1;
  } else if (action.includes('reroll')) {
    midj.action = MJ_ACTION_REROLL;
    midj.index = 1;
  } else if (action === 'Outpaint') {
    midj.action = MJ_ACTION_ZOOM;
    midj.index = 1;
  } else if (action === 'CustomZoom') {
    midj.action = MJ_ACTION_CUSTOM_ZOOM;
    midj.index = 1;
  } else if (action === 'Inpaint') {
    midj.action = MJ_ACTION_INPAINT;
    midj.index = 1;
  } else {
    return mjErrorWrapper(MJ_REQUEST_ERROR, `unknown_action:${customId}`);
  }
  return null;
}

/** `service.ConvertSimpleChangeParams`. */
function convertSimpleChangeParams(content: string): { taskId: string; action: string; index: number } | null {
  const split = content.split(' ');
  if (split.length !== 2) return null;
  const action = split[1].toLowerCase();
  const params = { taskId: split[0], action: '', index: 0 };
  if (action.charAt(0) === 'u') {
    params.action = MJ_ACTION_UPSCALE;
  } else if (action.charAt(0) === 'v') {
    params.action = MJ_ACTION_VARIATION;
  } else if (action === 'r') {
    params.action = MJ_ACTION_REROLL;
    return params;
  } else {
    return null;
  }
  // The original implementation slices `action[1:2]` — a single byte.
  const index = Number.parseInt(action.slice(1, 2), 10);
  if (Number.isNaN(index) || index < 1 || index > 4) return null;
  params.index = index;
  return params;
}

/** `getMjRequestPath` — strips a legacy `/mj-*` prefix down to its `/mj/...` tail. */
function mjRequestPath(url: string): string {
  let requestUrl = url;
  if (requestUrl.includes('/mj-')) {
    const parts = requestUrl.split('/mj/');
    if (parts.length < 2) return requestUrl;
    requestUrl = `/mj/${parts[1]}`;
  }
  return requestUrl;
}

/** `dto.MidjourneyDto` JSON projection of a stored task row. */
function mjTaskDto(task: Midjourney, serverAddress: string | null): Record<string, unknown> {
  let imageUrl = '';
  if (task.image_url !== '' && serverAddress !== null) {
    imageUrl = `${serverAddress}/mj/image/${task.mj_id}`;
    if (task.status !== 'SUCCESS') imageUrl += `?rand=${(BigInt(Date.now()) * 1_000_000n).toString()}`;
  } else {
    imageUrl = task.image_url;
  }
  let buttons: unknown = null;
  if (task.buttons !== '') {
    try {
      buttons = unmarshal(task.buttons);
    } catch {
      buttons = null;
    }
  }
  let videoUrls: unknown = null;
  if (task.video_urls !== '') {
    try {
      videoUrls = unmarshal(task.video_urls);
    } catch {
      videoUrls = null;
    }
  }
  let properties: unknown = null;
  if (task.properties !== '') {
    try {
      properties = unmarshal(task.properties);
    } catch {
      properties = null;
    }
  }
  return {
    id: task.mj_id,
    action: task.action,
    customId: '',
    botType: '',
    prompt: task.prompt,
    promptEn: task.prompt_en,
    description: task.description,
    state: task.state,
    submitTime: Number(task.submit_time),
    startTime: Number(task.start_time),
    finishTime: Number(task.finish_time),
    imageUrl,
    videoUrl: task.video_url,
    videoUrls,
    status: task.status,
    progress: task.progress,
    failReason: task.fail_reason,
    buttons,
    maskBase64: '',
    properties,
  };
}

/** The dashboard serializes the `model.Midjourney` columns (token fields omitted). */
function dashboardTaskJson(task: Midjourney, serverAddress: string | null): Record<string, unknown> {
  return {
    id: task.id,
    code: task.code,
    user_id: task.user_id,
    action: task.action,
    mj_id: task.mj_id,
    prompt: task.prompt,
    prompt_en: task.prompt_en,
    description: task.description,
    state: task.state,
    submit_time: Number(task.submit_time),
    start_time: Number(task.start_time),
    finish_time: Number(task.finish_time),
    image_url: serverAddress !== null ? `${serverAddress}/mj/image/${task.mj_id}` : task.image_url,
    video_url: task.video_url,
    video_urls: task.video_urls,
    status: task.status,
    progress: task.progress,
    fail_reason: task.fail_reason,
    channel_id: task.channel_id,
    quota: task.quota,
    buttons: task.buttons,
    properties: task.properties,
  };
}

/** `common.UnmarshalBodyReusable(c, &midjRequest)` — strict like the original implementation's decoder. */
function parseMidjourneyRequest(req: Request): MidjourneyRequest | null {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  let value: unknown;
  try {
    value = unmarshal((rawBody !== undefined ? rawBody : Buffer.from('')).toString('utf8'));
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const prompt = stringValue(source, 'prompt');
  const customId = stringValue(source, 'customId');
  const botType = stringValue(source, 'botType');
  const notifyHook = stringValue(source, 'notifyHook');
  const action = stringValue(source, 'action');
  const state = stringValue(source, 'state');
  const taskId = stringValue(source, 'taskId');
  const content = stringValue(source, 'content');
  const maskBase64 = stringValue(source, 'maskBase64');
  if (prompt === null || customId === null || botType === null || notifyHook === null ||
    action === null || state === null || taskId === null || content === null || maskBase64 === null) {
    return null;
  }
  const index = intValue(source, 'index');
  const base64Array = stringArrayValue(source, 'base64Array');
  if (index === null || base64Array === null) return null;
  return {
    prompt,
    customId,
    botType,
    notifyHook,
    action,
    index,
    state,
    taskId,
    base64Array,
    content,
    maskBase64,
  };
}

function stringValue(source: Record<string, unknown>, name: string): string | null {
  const value = source[name];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  return value;
}

function intValue(source: Record<string, unknown>, name: string): number | null {
  const value = source[name];
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}

function stringArrayValue(source: Record<string, unknown>, name: string): string[] | null {
  const value = source[name];
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return null;
  return value as string[];
}

/** `dto.MidjourneyResponse` decode; type mismatches reject like the original implementation's decoder. */
function parseMjResponseText(text: string): MidjourneyResponse | null {
  let value: unknown;
  try {
    value = unmarshal(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const code = intValue(source, 'code');
  const description = stringValue(source, 'description');
  const result = stringValue(source, 'result');
  if (code === null || description === null || result === null) return null;
  return {
    code,
    description,
    properties: source['properties'] === undefined ? null : source['properties'],
    result,
  };
}

/** `dto.MidjourneyUploadResponse` decode — `{code, description, result: string[]}`. */
function parseMjUploadResponseText(text: string): MidjourneyResponse | null {
  let value: unknown;
  try {
    value = unmarshal(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const code = intValue(source, 'code');
  const description = stringValue(source, 'description');
  if (code === null || description === null) return null;
  const result = source['result'];
  if (result !== undefined && result !== null &&
    (!Array.isArray(result) || !result.every((entry) => typeof entry === 'string'))) {
    return null;
  }
  return { code, description, properties: null, result: '' };
}

function headerValue(headers: Record<string, unknown>, name: string): string {
  const value = headers[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') return value[0];
  return '';
}

function acceptUnsetRatioModel(access: RelayAccess): boolean {
  const raw = access.user.setting;
  if (raw === '' || raw === undefined || raw === null) return false;
  try {
    const value = unmarshal(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    return (value as Record<string, unknown>)['accept_unset_model_ratio_model'] === true;
  } catch {
    return false;
  }
}

function pageQuery(req: Request): { page: number; pageSize: number } {
  const page = positiveInteger(firstQuery(req, ['p', 'page'])) ?? 1;
  const pageSize = Math.min(100, positiveInteger(firstQuery(req, ['page_size', 'ps', 'size'])) ?? 10);
  return { page, pageSize };
}

function queryText(req: Request, name: string): string {
  const value = req.query[name];
  return typeof value === 'string' ? value : '';
}

function queryInteger(req: Request, name: string): number | null {
  const value = req.query[name];
  if (typeof value !== 'string' || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function firstQuery(req: Request, names: string[]): string | undefined {
  for (const name of names) {
    const value = req.query[name];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}
