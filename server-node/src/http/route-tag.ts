/**
 * `middleware.RouteTag` from.
 *
 * The access log prints this value, and the tag is a property of the route
 * group rather than of the path: sets `api`,
 * sets `old_api`, the relay groups set `relay`, and
 * sets `web`. A request whose group has not been ported
 * logs as `web`, which is what the original implementation's formatter does when the key is unset.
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
