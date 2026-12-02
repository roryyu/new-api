import { Controller, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { getAuthIdentity } from '../middleware/dashboard-auth';
import { AdminAuthGuard, UserAuthGuard } from '../middleware/dashboard-auth.guard';
import { getRelayAccess, RelayAuthGuard } from '../relay/relay-auth.guard';
import { t } from '../i18n';
import { MsgRelayGroupSaturated } from '../i18n/keys';
import type { MidjourneyError } from '../service/midjourney-relay';
import { MidjourneyRelayService, type MjRelayKind } from '../service/midjourney-relay';

/**
 * `controller.RelayMidjourney`'s error writer: 400 by default, 429 for the
 * group-saturated code 30. `fmt.Sprintf("%s %s", ...)` leaves a trailing
 * space when the result is empty — preserved.
 */
function writeMjRelayError(res: Response, mjErr: MidjourneyError): void {
  let result = mjErr.result;
  let status = 400;
  if (mjErr.code === 30) {
    result = t(null, MsgRelayGroupSaturated);
    status = 429;
  }
  res.status(status).json({
    description: `${mjErr.description} ${result}`,
    type: 'upstream_error',
    code: mjErr.code,
  });
}

/** `GET /mj/image/:id` (and its mode-prefixed twin) — public, no auth. */
@Controller()
export class RelayMjImageController {
  constructor(private readonly mj: MidjourneyRelayService) {}

  @Get('mj/image/:id')
  image(@Param('id') id: string, @Res() res: Response): Promise<void> {
    return this.mj.image(res, id);
  }

  @Get(':mode/mj/image/:id')
  modeImage(@Param('id') id: string, @Res() res: Response): Promise<void> {
    return this.mj.image(res, id);
  }
}

/**
 * Token-authenticated MJ relay routes (`router/relay-router.go` mjRoute /
 * modeRoute). Go's `:mode` prefix is never read by the handlers, so both
 * route groups dispatch identically.
 */
@Controller()
@UseGuards(RelayAuthGuard)
export class RelayMjController {
  constructor(private readonly mj: MidjourneyRelayService) {}

  @Post('mj/submit/action')
  submitAction(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-action', req, res);
  }

  @Post('mj/submit/modal')
  submitModal(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-modal', req, res);
  }

  @Post('mj/submit/shorten')
  submitShorten(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-shorten', req, res);
  }

  @Post('mj/submit/imagine')
  submitImagine(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-imagine', req, res);
  }

  @Post('mj/submit/change')
  submitChange(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-change', req, res);
  }

  @Post('mj/submit/simple-change')
  submitSimpleChange(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-simple-change', req, res);
  }

  @Post('mj/submit/describe')
  submitDescribe(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-describe', req, res);
  }

  @Post('mj/submit/blend')
  submitBlend(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-blend', req, res);
  }

  @Post('mj/submit/edits')
  submitEdits(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-edits', req, res);
  }

  @Post('mj/submit/video')
  submitVideo(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-video', req, res);
  }

  @Post('mj/submit/upload-discord-images')
  submitUpload(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-upload', req, res);
  }

  @Get('mj/task/:id/fetch')
  taskFetch(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('task-fetch', req, res);
  }

  @Get('mj/task/:id/image-seed')
  taskImageSeed(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('image-seed', req, res);
  }

  @Post('mj/task/list-by-condition')
  taskListByCondition(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('task-list', req, res);
  }

  @Post('mj/insight-face/swap')
  swapFace(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('swap-face', req, res);
  }

  @Post(':mode/mj/submit/action')
  modeSubmitAction(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-action', req, res);
  }

  @Post(':mode/mj/submit/modal')
  modeSubmitModal(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-modal', req, res);
  }

  @Post(':mode/mj/submit/shorten')
  modeSubmitShorten(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-shorten', req, res);
  }

  @Post(':mode/mj/submit/imagine')
  modeSubmitImagine(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-imagine', req, res);
  }

  @Post(':mode/mj/submit/change')
  modeSubmitChange(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-change', req, res);
  }

  @Post(':mode/mj/submit/simple-change')
  modeSubmitSimpleChange(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-simple-change', req, res);
  }

  @Post(':mode/mj/submit/describe')
  modeSubmitDescribe(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-describe', req, res);
  }

  @Post(':mode/mj/submit/blend')
  modeSubmitBlend(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-blend', req, res);
  }

  @Post(':mode/mj/submit/edits')
  modeSubmitEdits(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-edits', req, res);
  }

  @Post(':mode/mj/submit/video')
  modeSubmitVideo(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-video', req, res);
  }

  @Post(':mode/mj/submit/upload-discord-images')
  modeSubmitUpload(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('submit-upload', req, res);
  }

  @Get(':mode/mj/task/:id/fetch')
  modeTaskFetch(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('task-fetch', req, res);
  }

  @Get(':mode/mj/task/:id/image-seed')
  modeTaskImageSeed(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('image-seed', req, res);
  }

  @Post(':mode/mj/task/list-by-condition')
  modeTaskListByCondition(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('task-list', req, res);
  }

  @Post(':mode/mj/insight-face/swap')
  modeSwapFace(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.relay('swap-face', req, res);
  }

  private async relay(kind: MjRelayKind, req: Request, res: Response): Promise<void> {
    const access = getRelayAccess(res);
    const mjErr = await this.mj.handle(kind, req, res, access, req.originalUrl);
    if (mjErr !== null) writeMjRelayError(res, mjErr);
  }
}

/** `controller.GetUserMidjourney` and `controller.GetAllMidjourney`. */
@Controller('api/mj')
export class DashboardMjController {
  constructor(private readonly mj: MidjourneyRelayService) {}

  @Get('self')
  @UseGuards(UserAuthGuard)
  self(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = getAuthIdentity(res)!;
    return this.mj.dashboardSelf(req, res, identity.userId);
  }

  @Get()
  @UseGuards(AdminAuthGuard)
  list(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.mj.dashboardAll(req, res);
  }
}
