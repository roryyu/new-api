/**
 * The server-wide panic recovery of `middleware.PanicRecover`, the outermost
 * layer of the original implementation engine, plus the hand-off of unmatched routes to the
 * `NoRoute` chain.
 *
 * Gin builds the recovery with `CustomRecoveryWithWriter(common.ErrorLogWriter,
 * handler)`: the writer prints the panic and stack trace, and the handler prints
 * `panic detected: %v` through `SysLog` and answers 500 with the `new_api_panic`
 * error body. Both parts are reproduced here. The issue URL in the message is
 * the one the gateway tells clients to file against, so it stays verbatim.
 *
 * Nest's router turns an unmatched path into `NotFoundException` before any
 * middleware added after `init` can run, so this filter is where the original implementation
 * `NoRoute` behaviour is reached. See `no-route.module.ts`.
 */

import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { Request, Response } from 'express';

import { logText } from '../common/log-text';
import { errorLogWriter } from '../common/log-writer';
import { sysLog } from '../common/sys-log';
import { CONTEXT_KEY_LANGUAGE, CONTEXT_KEY_USER_SETTING } from '../constant/context';
import { statedLang, t, LangContext } from '../i18n';
import { MsgRelayGroupUpstreamSaturated } from '../i18n/keys';
import { getAuthIdentity } from '../middleware/dashboard-auth';
import { unmarshal } from '../common/json';
import { panicBody, claudeErrorBody, openAIErrorBody } from './error-shapes';
import { NoRouteService } from './no-route.module';
import { RelayError, TaskSubmissionError } from '../relay/errors';

/** What the original implementation's `%v` prints for a recovered value. */
function describe(exception: unknown): string {
  if (exception instanceof Error) return exception.message;
  return String(exception);
}

/**
 * Nest's not-found route builds its message as `Cannot ${method} ${url}`; only
 * that text comes from an unmatched route, so a 404 a controller raised on
 * purpose is still rendered by the normal path.
 */
function isUnmatchedRoute(exception: NotFoundException, req: Request): boolean {
  const body = exception.getResponse();
  const message = typeof body === 'string' ? body : String((body as { message?: unknown }).message ?? exception.message);
  return message === `Cannot ${req.method} ${req.originalUrl}`;
}

/** The original implementation's respondTaskError replaces a 429 message with the group-saturation sentence. */
function taskErrorLang(req: Request, res: Response): LangContext {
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
  return {
    userSettingLoaded: typeof raw === 'string',
    userSettingLanguage,
    userId: getAuthIdentity(res)?.userId,
    language: res.locals[CONTEXT_KEY_LANGUAGE],
    acceptLanguage: typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : undefined,
  };
}

@Catch()
export class PanicFilter implements ExceptionFilter {
  constructor(private readonly noRoute: NoRouteService) {}

  async catch(exception: unknown, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request>();

    if (exception instanceof NotFoundException && isUnmatchedRoute(exception, req)) {
      try {
        // The `NoRoute` chain answers, so nothing is written if it declines.
        await this.noRoute.handle(req, res, () => undefined);
        return;
      } catch (error) {
        exception = error;
      }
    }

    if (exception instanceof RelayError) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (exception instanceof TaskSubmissionError) {
        // The original implementation respondTaskError: the dto.TaskError struct is the whole body.
        const message = exception.status === 429
          ? t(taskErrorLang(req, res), MsgRelayGroupUpstreamSaturated)
          : exception.error.message;
        res.status(exception.status).json({ code: exception.error.code, message, data: null });
        return;
      }
      res.status(exception.status).json(
        req.method === 'POST' && req.path.replace(/\/+$/, '') === '/v1/messages'
          ? claudeErrorBody(exception.error)
          : openAIErrorBody(exception.error),
      );
      return;
    }

    // An HttpException is a deliberate response, not a panic, so it renders
    // through the gateway's normal error path.
    if (exception instanceof HttpException) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const body = exception.getResponse();
      res.status(exception.getStatus()).json(typeof body === 'string' ? { message: body } : body);
      return;
    }

    const message = describe(exception);
    const stack = exception instanceof Error ? (exception.stack ?? message) : message;
    errorLogWriter.write(`[Recovery] panic recovered:\n${stack}\n`);
    sysLog(logText('panic detected: %v', message));
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json(panicBody(message));
  }
}
