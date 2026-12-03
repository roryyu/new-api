/**
 *the original implementation mounts `BodyStorageCleanup` on the
 * api, relay and plugin routers; the engine-level placement here runs after
 * every such request and is a no-op for the (storageless) static routes.
 */

import type { NextFunction, Request, Response } from 'express';

import { cleanupBodyStorage, runRequestCleanup } from '../common/request-cleanup';
import { cleanupFileSources } from '../service/file-service';

export function bodyStorageCleanup(req: Request, res: Response, next: NextFunction): void {
  // 'close' fires on normal finish and on aborted connections alike, matching
  // The original implementation's deferred cleanup that also runs after a panic.
  res.once('close', () => {
    cleanupBodyStorage(req);
    cleanupFileSources(req);
    runRequestCleanup(req);
  });
  next();
}
