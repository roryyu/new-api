import express, { type NextFunction, type Request, type Response } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';

const CRITICAL_AUTH_PATHS = new Set([
  '/api/user/login',
  '/api/user/login/2fa',
  '/api/user/login/verify',
  '/api/user/login/passkey/begin',
  '/api/user/login/passkey/finish',
  '/api/user/passkey/login/begin',
  '/api/user/passkey/login/finish',
  '/api/user/passkey/register/begin',
  '/api/user/passkey/register/finish',
  '/api/user/passkey/verify/begin',
  '/api/user/passkey/verify/finish',
  '/api/user/auth/refresh',
  '/api/user/auth/logout',
  '/api/verify',
]);

/** Nest's default JSON/urlencoded parsers, with the raw bytes relay forwarding needs. */
export function createRequestBodyParser(
  limit: string | number = '100kb',
): (req: Request, res: Response, next: NextFunction) => void {
  const jsonParser = express.json({ limit, verify: preserveRawBody });
  const urlencodedParser = express.urlencoded({ extended: true, limit, verify: preserveRawBody });
  return (req, res, next) => {
    jsonParser(req, res, (error) => {
      if (error !== undefined) {
        next(error);
        return;
      }
      urlencodedParser(req, res, next);
    });
  };
}

export const parseRequestBody = createRequestBodyParser();

export function createAnonymousRequestBodyParser(
  limit: string | number,
): (req: Request, res: Response, next: NextFunction) => void {
  const parser = createRequestBodyParser(limit);
  return (req, res, next) => {
    parser(req, res, (error) => {
      if (error instanceof Error && 'status' in error && error.status === 413) {
        res.status(413).end();
        return;
      }
      next(error);
    });
  };
}

export function createJsonAnonymousRequestBodyParser(
  limit: string | number,
): (req: Request, res: Response, next: NextFunction) => void {
  const parser = express.json({ limit, verify: preserveRawBody });
  return (req, res, next) => {
    parser(req, res, (error) => {
      if (error instanceof Error && 'status' in error && error.status === 413) {
        res.status(413).end();
        return;
      }
      next(error);
    });
  };
}

/** Authentication handlers decode JSON themselves so malformed bodies keep the Go HTTP 200 contract. */
export function createRawAuthRequestBodyParser(
  limit: string | number,
): (req: Request, res: Response, next: NextFunction) => void {
  const parser = express.raw({ type: () => true, limit, verify: preserveRawBody });
  return (req, res, next) => {
    parser(req, res, (error) => {
      if (error instanceof Error && 'status' in error && error.status === 413) {
        res.status(413).end();
        return;
      }
      if (error !== undefined) {
        res.status(400).end();
        return;
      }
      next();
    });
  };
}

/** CriticalRateLimit must see a blocked request before malformed JSON can fail body parsing. */
export function bodyParserExceptCriticalAuthRoutes(req: Request, res: Response, next: NextFunction): void {
  const path = req.path.replace(/\/+$/, '').toLowerCase();
  const accessTokenWrite = (path === '/api/user/access_tokens' || path.startsWith('/api/user/access_tokens/')) &&
    (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE');
  if (CRITICAL_AUTH_PATHS.has(path) || accessTokenWrite) {
    next();
    return;
  }
  parseRequestBody(req, res, next);
}

function preserveRawBody(req: IncomingMessage, _res: ServerResponse, buffer: Buffer): true {
  if (Buffer.isBuffer(buffer)) {
    (req as IncomingMessage & { rawBody?: Buffer }).rawBody = buffer;
  }
  return true;
}
