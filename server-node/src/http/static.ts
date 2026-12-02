/**
 * The layers behind Gin's `NoRoute`: the `FRONTEND_BASE_URL` decision in
 * `router/main.go`, and the chain `router/web-router.go` registers when that
 * variable is empty.
 *
 * The Go build embeds the frontend into the binary; this port reads the same
 * files from the `FRONTEND_PATH` directory, whose default `web/dist` is where
 * `web/AGENTS.md` builds and the Docker image ships the bundle.
 *
 * Applied to these paths: the plugin dispatcher (in `NoRouteService`), the
 * `GlobalWebRateLimit`/`GlobalStaticRateLimit` budgets (in `NoRouteService`,
 * ahead of this handler), and the gzip compression gin-contrib/gzip applies to
 * non-build-file answers (the JSON 404/501 and the SPA document).
 *
 * Not applied to these paths: the web-path arm of `AccessTokenAudit` (the Node
 * port audits only `/api` requests). The global gzip middleware stays off
 * because `main.go` disables it for SSE.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { NextFunction, Request, RequestHandler, Response } from 'express';

import { relayNotImplemented, relayNotFound } from './error-shapes';
import { routeTag } from './route-tag';
import { marshal } from '../common/json';
import { logText } from '../common/log-text';

/** `middleware.Cache()`: a week for assets, no cache for the SPA document. */
const ASSET_MAX_AGE = 'max-age=604800';
/** The build fingerprint `middleware.Cache()` stamps on every response. */
const CACHE_VERSION = 'b688f2fb5be447c25e5aa3bd063087a83db32a288bf6a4f35f2d8db310e40b14';

/**
 * The prefixes Go answers with a JSON 404 rather than the SPA document.
 * `/assets` is a file tree, so a miss there is a missing file, not an API.
 */
const NOT_FOUND_PREFIXES = ['/v1', '/api', '/assets'];

/**
 * Route groups registered in `router/` but not ported to Node yet. A path under
 * one of these is a route the gateway is missing, which is why the answer is
 * 501 `api_not_implemented` and not a 404 that would tell an SDK the URL is
 * wrong. Each entry leaves this list when its controller is ported.
 */
const UNIMPLEMENTED_PREFIXES = ['/v1', '/v1beta', '/api', '/dashboard', '/pg', '/mj'];

/**
 * `frontendFS.Exists("/", path)` for the GlobalWebRateLimit static/web budget
 * split: a path that resolves to a build file counts against the static
 * budget, everything else against the web budget.
 */
export function isFrontendBuildFile(webRoot: string, urlPath: string): boolean {
  return resolveAsset(path.resolve(webRoot), urlPath) !== null;
}

function applyCacheHeaders(res: Response, requestUri: string): void {
  res.setHeader('Cache-Control', requestUri === '/' ? 'no-cache' : ASSET_MAX_AGE);
  res.setHeader('Cache-Version', CACHE_VERSION);
}

/**
 * gin-contrib/gzip's `compress(c)`: invoked for every path that is not a build
 * file, it compresses whatever the chain writes afterwards — here the JSON
 * 404/501 bodies and the SPA document — when the client accepts gzip.
 */
function compressResponses(req: Request, res: Response): void {
  const accept = req.headers['accept-encoding'];
  if (typeof accept !== 'string' || !accept.toLowerCase().includes('gzip')) return;
  res.json = (body: unknown): Response => {
    const payload = zlib.gzipSync(Buffer.from(marshal(body)));
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(payload);
    return res;
  };
}

/**
 * The existing file under `webRoot` for this path, or null when nothing may be
 * served. A path that escapes `webRoot` is refused instead of normalized, so
 * `../` cannot reach a file outside the frontend build. Checking `isFile` here
 * is what lets a miss fall through to the API and SPA branches below.
 */
function resolveAsset(webRoot: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const target = path.resolve(webRoot, `.${decoded}`);
  if (target !== webRoot && !target.startsWith(webRoot + path.sep)) return null;
  try {
    return fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

/**
 * The tail of `router/web-router.go`'s `NoRoute` chain: serve a build file when
 * the path is one, otherwise answer the SPA document or a JSON 404.
 *
 * `webRoot` is the caller's `FRONTEND_PATH`, resolved per gateway rather than
 * read when this module is imported, so a deployment that relocates the build
 * and a test that points at a temporary one both get what they configured.
 */
export function createWebFallback(webRoot: string): RequestHandler {
  const root = path.resolve(webRoot);
  const indexHtml = path.join(root, 'index.html');
  return function webFallback(req: Request, res: Response, next: NextFunction): void {
    routeTag('web')(req, res, () => undefined);
    applyCacheHeaders(res, req.originalUrl);

    const file = resolveAsset(root, req.path);
    if (file !== null) {
      res.sendFile(file, (err: unknown) => {
        if (err) next(err);
      });
      return;
    }
    compressResponses(req, res);

    // Go checks `c.Request.RequestURI`, the escaped path plus query, so a
    // prefixed directory cannot slip through as a document. An unported route
    // group is checked first: its paths are missing features, not bad URLs.
    if (UNIMPLEMENTED_PREFIXES.some((prefix) => req.originalUrl.startsWith(prefix))) {
      relayNotImplemented(res);
      return;
    }

    if (NOT_FOUND_PREFIXES.some((prefix) => req.originalUrl.startsWith(prefix))) {
      // `controller/relay.go:478` names `c.Request.URL.Path`: the path with no
      // query. Echoing `req.originalUrl` here would repeat a credential that
      // arrived in the query string back to the client in the error body.
      relayNotFound(res, req.method, req.path);
      return;
    }

    // `indexPage` is a build artifact: when it is absent the port has nothing
    // to render, so the JSON 404 is the only honest answer left.
    res.setHeader('Cache-Control', 'no-cache');
    let index: Buffer;
    try {
      index = fs.readFileSync(indexHtml);
    } catch {
      relayNotFound(res, req.method, req.originalUrl);
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const accept = req.headers['accept-encoding'];
    if (typeof accept === 'string' && accept.toLowerCase().includes('gzip')) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.send(zlib.gzipSync(index));
      return;
    }
    res.send(index);
  };
}

/**
 * The `FRONTEND_BASE_URL` branch of `router/main.go`: a slave node answers every
 * unmatched request with a permanent redirect to the remote frontend, while the
 * master node logs that the setting is ignored and serves locally.
 */
export function createRedirectFallback(frontendBaseUrl: string, isMasterNode: boolean): RequestHandler {
  const base = frontendBaseUrl.endsWith('/') ? frontendBaseUrl.slice(0, -1) : frontendBaseUrl;
  return function redirectFallback(req: Request, res: Response): void {
    routeTag('web')(req, res, () => undefined);
    res.redirect(301, `${base}${req.originalUrl}`);
  };
}

/**
 * `router/main.go` resolves the frontend mode once at startup, so the choice
 * between local files and a redirect is made here rather than per request.
 */
export function selectFallback(
  frontendBaseUrl: string,
  frontendPath: string,
  isMasterNode: boolean,
): { handler: RequestHandler; log: string; web: boolean } {
  if (isMasterNode && frontendBaseUrl !== '') {
    return {
      handler: createWebFallback(frontendPath),
      log: logText('FRONTEND_BASE_URL is ignored on master node'),
      web: true,
    };
  }
  if (frontendBaseUrl !== '') {
    return { handler: createRedirectFallback(frontendBaseUrl, isMasterNode), log: '', web: false };
  }
  return { handler: createWebFallback(frontendPath), log: '', web: true };
}
