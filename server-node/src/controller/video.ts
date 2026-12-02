import { Controller, Get, Head, Next, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { ROLE_ADMIN_USER } from '../common/constants';
import { TaskRepository, taskPrivateData, TaskStatus, relayTaskDto, toOpenAIVideo } from '../model/task';
import { invalidRequest, RelayError, taskError } from '../relay/errors';
import { getRelayAccess, RelayAuthGuard } from '../relay/relay-auth.guard';
import type { TaskSubmissionOutcome } from '../service/task-submission';
import { TaskArtifactService } from '../service/task-artifact';
import { applyTaskOtherRatiosHeader, TaskProtocolService } from '../service/task-protocol';
import { TaskNativeRouteService } from '../service/task-native-route';
import { writeTaskArtifactContent, writeTaskArtifactError } from './task';

@Controller('v1/videos')
@UseGuards(RelayAuthGuard)
export class VideoController {
  constructor(
    private readonly protocol: TaskProtocolService,
    private readonly nativeRoutes: TaskNativeRouteService,
    private readonly tasks: TaskRepository,
    private readonly artifacts: TaskArtifactService,
  ) {}

  @Post()
  async create(@Req() req: Request, @Res() res: Response): Promise<void> {
    const submitted = await this.protocol.submitVideo(req, getRelayAccess(res), 'create');
    applyTaskOtherRatiosHeader(res, submitted.outcome.pricing.otherRatios);
    res.status(200).json(submitted.pinned ? toOpenAIVideo(submitted.outcome.task) : hostFallbackVideo(submitted.outcome));
  }

  @Get(':task_id')
  async retrieve(@Param('task_id') taskId: string, @Req() req: Request, @Res() res: Response, @Next() next: NextFunction): Promise<void> {
    if (await this.nativeRoutes.handoffNativeQuery(req, res, getRelayAccess(res), taskId, next)) return;
    const task = await this.findTask(taskId, res);
    if (task === null || taskPrivateData(task.private_data).result_discarded === true) {
      throw new RelayError(400, { message: 'Task not found', type: 'invalid_request_error', param: '', code: 'task_not_exist' });
    }
    res.status(200).json(await this.protocol.render(task, requestSignal(res)));
  }

  @Get(':task_id/content')
  @Head(':task_id/content')
  async content(@Param('task_id') taskId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const task = await this.findTask(taskId, res);
      if (task === null) {
        writeVideoContentError(res, 404, 'Task not found');
        return;
      }
      if (task.status !== TaskStatus.Success) {
        writeVideoContentError(res, 400, `Task is not completed yet, current status: ${task.status}`);
        return;
      }
      const result = await this.artifacts.video(task, req.method === 'HEAD' ? 'HEAD' : 'GET', artifactClientHeaders(req), requestSignal(res), req);
      await writeTaskArtifactContent(req, res, result);
    } catch (error) {
      writeTaskArtifactError(req, res, error);
    }
  }

  @Post(':video_id/remix')
  async remix(@Param('video_id') videoId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const origin = await this.tasks.findOwnerTask(getRelayAccess(res).user.id, videoId);
    if (origin === null) throw taskError(400, 'task_not_exist', 'task_origin_not_exist');
    const properties = origin.properties !== null && typeof origin.properties === 'object' && !Array.isArray(origin.properties)
      ? origin.properties as Record<string, unknown>
      : {};
    const data = origin.data !== null && typeof origin.data === 'object' && !Array.isArray(origin.data)
      ? origin.data as Record<string, unknown>
      : {};
    const model = typeof properties['origin_model_name'] === 'string' && properties['origin_model_name'] !== ''
      ? properties['origin_model_name']
      : typeof properties['upstream_model_name'] === 'string' && properties['upstream_model_name'] !== ''
        ? properties['upstream_model_name']
        : typeof data['model'] === 'string' ? data['model'] : '';
    if (model.trim() === '') throw invalidRequest('Model is required', 'model');
    const submitted = await this.protocol.submitVideo(req, getRelayAccess(res), 'remix', model, [videoId]);
    applyTaskOtherRatiosHeader(res, submitted.outcome.pricing.otherRatios);
    res.status(200).json(hostFallbackVideo(submitted.outcome));
  }

  private async findTask(taskId: string, res: Response) {
    const access = getRelayAccess(res);
    if (access.token.id === 0 && access.user.role >= ROLE_ADMIN_USER) return this.tasks.findByPublicId(taskId);
    return this.tasks.findOwnerTask(access.user.id, taskId);
  }
}

function writeVideoContentError(res: Response, status: number, message: string): void {
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(status).json({ error: { message, type: 'invalid_request_error' } });
}

function artifactClientHeaders(req: Request): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim() !== '') result[name] = value.trim();
  }
  return result;
}

function requestSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  if (typeof res.req?.once === 'function') res.req.once('aborted', () => controller.abort());
  if (typeof res.once === 'function') res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}

/**
 * router/video-router.go's legacy group — `POST /v1/video/generations` and
 * `GET /v1/video/generations/:task_id` before the OpenAI Videos API existed.
 * The submission reuses the task-plugin protocol path; the fetch answers the
 * generic TaskDto shape (relay_task.go videoFetchByIDRespBodyBuilder's
 * non-OpenAI-video branch) instead of the video object.
 */
@Controller('v1/video')
@UseGuards(RelayAuthGuard)
export class LegacyVideoController {
  constructor(
    private readonly protocol: TaskProtocolService,
    private readonly tasks: TaskRepository,
  ) {}

  @Post('generations')
  async create(@Req() req: Request, @Res() res: Response): Promise<void> {
    const submitted = await this.protocol.submitVideo(req, getRelayAccess(res), 'create');
    applyTaskOtherRatiosHeader(res, submitted.outcome.pricing.otherRatios);
    res.status(200).json(submitted.pinned ? toOpenAIVideo(submitted.outcome.task) : hostFallbackVideo(submitted.outcome));
  }

  @Get('generations/:task_id')
  async retrieve(@Param('task_id') taskId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const access = getRelayAccess(res);
    const task = await this.tasks.findOwnerTask(access.user.id, taskId, requestSignal(res));
    if (task === null || taskPrivateData(task.private_data).result_discarded === true) {
      writeLegacyTaskError(res, 400, 'task_not_exist');
      return;
    }
    res.status(200).json({ code: 'success', data: relayTaskDto(task) });
  }
}

/** dto.TaskError as respondTaskError writes it; 429 swaps in the saturation sentence. */
function writeLegacyTaskError(res: Response, status: number, code: string): void {
  res.status(status).json({ code, message: code, data: null });
}

/** Go presentTaskSubmission host_fallback body for unclaimed/remix submissions. */
function hostFallbackVideo(outcome: TaskSubmissionOutcome): Record<string, unknown> {
  const createdAt = outcome.task.created_at === 0n ? outcome.task.submit_time : outcome.task.created_at;
  return {
    id: outcome.task.task_id,
    task_id: outcome.task.task_id,
    status: 'queued',
    model: outcome.pricing.billingContext.origin_model_name,
    created_at: Number(createdAt),
  };
}
