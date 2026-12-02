import type { NextFunction, Request, Response } from 'express';

import { apiErrorMsg, apiErrorT } from '../common/api-response';
import {
  TurnstileService,
  TurnstileServiceError,
  TurnstileTokenEmptyError,
} from '../service/turnstile';

/** `middleware.TurnstileCheck`, backed by the persisted gateway options. */
export function createTurnstileCheck(
  turnstile: TurnstileService,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    try {
      const token = typeof req.query['turnstile'] === 'string' ? req.query['turnstile'] : '';
      if (await turnstile.verify(token, req.ip ?? '')) {
        next();
        return;
      }
      apiErrorT(res, 'Turnstile verification failed, please refresh and try again!');
    } catch (error) {
      if (error instanceof TurnstileTokenEmptyError) {
        apiErrorT(res, error.message);
        return;
      }
      if (error instanceof TurnstileServiceError) {
        apiErrorMsg(res, error.message);
        return;
      }
      next(error);
    }
  };
}
