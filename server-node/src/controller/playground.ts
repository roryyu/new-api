import { Controller, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Request, Response } from 'express';

import { CONTEXT_KEY_LANGUAGE, CONTEXT_KEY_USER_ID, CONTEXT_KEY_USER_SETTING, ROUTE_TAG_KEY } from '../constant/context';
import { unmarshal } from '../common/json';
import { statedLang, translate } from '../i18n';
import { MsgRelayAccessTokenUnsupported } from '../i18n/keys';
import { UserAuthGuard } from '../middleware/dashboard-auth.guard';
import { setRelayAccess } from '../relay/relay-auth.guard';
import { RelayError } from '../relay/errors';
import { RelayAccessService } from '../service/relay-access';
import { RelayOpenAIController } from './relay-openai';

/**
 * `controller/playground.go` plus the `/pg` branch of `middleware/distributor.go`:
 * the playground relays `POST /pg/chat/completions` with the dashboard session
 * instead of an API token, under a temp token bound to the user's group (or the
 * group named in the body when the user may use it).
 */
@Controller('pg')
@UseGuards(UserAuthGuard)
export class PlaygroundController {
  constructor(
    private readonly relayAccess: RelayAccessService,
    // The transpile-only build emits `Object` for `ModuleRef` in
    // `design:paramtypes`, so the token must be supplied explicitly.
    @Inject(ModuleRef) private readonly moduleRef: ModuleRef,
  ) {}

  @Post('chat/completions')
  async chatCompletions(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.locals[ROUTE_TAG_KEY] = 'relay';
    const lang = this.statedLang(req, res);
    if (res.locals['use_access_token'] === true) {
      throw new RelayError(403, { message: translate(lang, MsgRelayAccessTokenUnsupported), type: 'new_api_error', param: '', code: 'access_denied' }, true);
    }
    const access = await this.relayAccess.playgroundAccess(
      res.locals[CONTEXT_KEY_USER_ID] as number,
      this.playgroundGroup(req),
      req.ip || req.socket.remoteAddress || '',
      lang,
    );
    setRelayAccess(res, access);
    // `controller/playground.go` ends with `Relay(c, RelayFormatOpenAI)`: the
    // OpenAI relay dispatcher. Controllers are not injectable into each other,
    // so the sibling controller is resolved from the shared module injector.
    const relayOpenAI = this.moduleRef.get(RelayOpenAIController, { strict: false });
    await relayOpenAI.chatCompletions(req, res);
  }

  /** `dto.PlayGroundRequest` — only `group` matters before the relay parses. */
  private playgroundGroup(req: Request): string {
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return '';
    const group = (body as Record<string, unknown>)['group'];
    return typeof group === 'string' ? group : '';
  }

  private statedLang(req: Request, res: Response): string {
    const raw = res.locals[CONTEXT_KEY_USER_SETTING];
    let userSettingLanguage = '';
    if (typeof raw === 'string' && raw !== '') {
      try {
        const setting = unmarshal(raw);
        if (setting !== null && typeof setting === 'object' && !Array.isArray(setting)) {
          const language = (setting as Record<string, unknown>)['language'];
          if (typeof language === 'string') userSettingLanguage = language;
        }
      } catch {}
    }
    return statedLang({
      userSettingLoaded: typeof raw === 'string',
      userSettingLanguage,
      language: res.locals[CONTEXT_KEY_LANGUAGE],
      acceptLanguage: typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : undefined,
    });
  }
}
