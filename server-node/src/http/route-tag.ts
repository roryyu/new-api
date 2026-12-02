/**
 * Port of `middleware.RouteTag()` from `middleware/logger.go`.
 *
 * The access log prints this value, and the tag is a property of the route
 * group rather than of the path: `router/api-router.go` sets `api`,
 * `router/dashboard.go` sets `old_api`, the relay groups set `relay`, and
 * `router/web-router.go` sets `web`. A request whose group has not been ported
 * logs as `web`, which is what Go's formatter does when the key is unset.
 */

import { NextFunction, Request, Response } from 'express';

import { ROUTE_TAG_KEY } from '../constant/context';

/** `middleware.RouteTag(tag)` — record the tag for the access logger. */
export function routeTag(tag: string) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.locals[ROUTE_TAG_KEY] = tag;
    next();
  };
}
