/**
 * End-to-end verification of the gateway as a running process.
 *
 * Everything here goes through the real path: the Nest application `src/app.ts`
 * builds, the `main.go` middleware chain, a socket on 127.0.0.1, and the log file
 * `setupLogger()` opened. No handler is stubbed and no request is proxied, so what
 * a client and an operator see is what this port actually does.
 *
 * The assertions are written from the Go source, then checked against the running
 * server; where the two disagreed the test failed and the code was corrected.
 *
 * Run with `npm run test:e2e`. The gateway's own log lines and banner are written
 * to the console on purpose, so the run can be read as an operator would.
 */

import { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { createApp } from '../src/app';
import { loadEnv, VERSION } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { debugEnabled, logDir } from '../src/common/constants';
import { REQUEST_ID_KEY } from '../src/common/request-id';
import { setLogWriters, type GoWriter } from '../src/common/log-writer';
import { logText } from '../src/common/log-text';
import { setupLogger, logError } from '../src/logger/logger';
import { sysError, sysLog } from '../src/common/sys-log';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';
import { bootstrap, shutdown } from '../src/main';

interface Gateway {
  app: INestApplication;
  server: Server;
  origin: string;
  port: number;
  close(): Promise<void>;
}

/**
 * The environment a gateway under test owns. Each is cleared before the next one
 * is set, because `NoRouteService` reads the environment itself while Nest builds
 * it — a value a previous gateway left behind would decide that one's frontend
 * mode.
 */
const GATEWAY_ENV_KEYS = [
  'SESSION_SECRET',
  'TRUSTED_PROXIES',
  'FRONTEND_BASE_URL',
  'FRONTEND_PATH',
  'FRONTEND',
  'NODE_TYPE',
  'DEFAULT_LANGUAGE',
  'DEBUG',
  'PORT',
  'HOST',
  'SHUTDOWN_TIMEOUT_SECONDS',
  'SQL_DSN',
  'SQLITE_PATH',
  'LOG_SQL_DSN',
];

const originalEnv = { ...process.env };
const root = resolve(__dirname, '..');

function applyGatewayEnv(overrides: Record<string, string>): void {
  for (const key of GATEWAY_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, { SESSION_SECRET: 'e2e-session-secret', ...overrides });
}

afterAll(() => {
  process.env = { ...originalEnv };
});

/**
 * A SQLite file this gateway owns, as the environment that selects it.
 *
 * `main.go:338` opens the databases before the socket does, so every gateway
 * under test really opens one. Left at the default it would be `one-api.db` in
 * the working directory; pointing `SQLITE_PATH` into a directory the test removes
 * keeps the run hermetic while the engine and the pragmas stay what a deployment
 * gets.
 */
function ownDatabase(): { env: Record<string, string>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'new-api-e2e-db-'));
  const sqlitePath = join(dir, 'gateway.db');
  execFileSync(process.execPath, [join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'], {
    cwd: root,
    env: { ...process.env, SQL_DSN: '', SQLITE_PATH: sqlitePath },
    stdio: 'pipe',
  });
  return { dir, env: { SQLITE_PATH: sqlitePath } };
}

/**
 * The `main.ts` startup a test needs before it can send a request: language, the
 * log hooks, then the application and a socket. The port is 0 so parallel test
 * workers never collide, and `setupLogger` stays out of this path — the log-file
 * suites start it explicitly.
 */
async function startGateway(overrides: Record<string, string> = {}): Promise<Gateway> {
  const database = ownDatabase();
  applyGatewayEnv({ ...database.env, ...overrides });
  const env = loadEnv();

  applyLanguage(env.defaultLanguage);
  // `main.go:56`, before any resource exists.
  setLogging(sysLog, (message) => logError(null, message));
  setSystemErrorLogging(sysError);
  setKitDebug(env.server.debug);

  const { app, expressApp } = await createApp(env);
  const server = new Server(expressApp as never);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
      rmSync(database.dir, { recursive: true, force: true });
    },
  };
}

/** Every line the gateway logged, in order, while a test was watching. */
let logged: { stdout: string[]; stderr: string[] } = { stdout: [], stderr: [] };

/**
 * Records what the gateway logs while still printing it, so a run can be read by a
 * person and asserted by a test. A suite that installs `setupLogger`'s tee asserts
 * on the file instead of on these arrays.
 */
function captureLogs(): void {
  logged = { stdout: [], stderr: [] };
  const make = (sink: string[], target: NodeJS.WritableStream): GoWriter => ({
    write: (text) => {
      sink.push(text);
      target.write(text);
    },
  });
  setLogWriters(make(logged.stdout, process.stdout), make(logged.stderr, process.stderr));
}

interface Probe {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** The `[GIN]` access line this request wrote, or '' when there was none. */
  accessLine: string;
  /** The request id the gateway chose, from the response header. */
  requestId: string;
}

async function probe(
  gateway: { origin: string },
  method: string,
  urlPath: string,
  init: { headers?: Record<string, string>; body?: string } = {},
): Promise<Probe> {
  const before = logged.stdout.length;
  const response = await fetch(gateway.origin + urlPath, {
    method,
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const body = await response.text();
  // The access line is written from the response's `finish` event, so the socket
  // needs one more turn of the loop before the line can be read back.
  await new Promise((resolve) => setImmediate(resolve));
  const lines = logged.stdout.slice(before);
  return {
    status: response.status,
    headers,
    body,
    accessLine: lines.find((line) => line.startsWith('[GIN]')) ?? '',
    requestId: headers[REQUEST_ID_KEY.toLowerCase()] ?? '',
  };
}

/** The contents of every rotated log file in `dir`, oldest name first. */
function logFileContents(dir: string): string {
  return logFileNames(dir)
    .sort()
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('');
}

function logFileNames(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith('oneapi-'));
}

afterEach(() => {
  captureLogs();
});

describe('the gateway serving HTTP with a trusted loopback proxy', () => {
  let gateway: Gateway;

  beforeAll(async () => {
    captureLogs();
    gateway = await startGateway({ TRUSTED_PROXIES: '127.0.0.1' });
  });

  afterAll(async () => {
    await gateway.close();
  });

  it('serves the ported route groups and answers the rest as Go does', async () => {
    // These paths used to answer 501 while their controllers were being ported,
    // which is exactly the fallback that has to disappear for the Go tree to be
    // deletable. Each is now Go's own answer: the console bootstrap document, two
    // token-authenticated relay entry points that reject an anonymous client, and
    // the `NoRoute` JSON 404 for a method/path combination `router/` never
    // registers. The SPA fallbacks (`/pg`, `/dashboard`) are covered by the
    // frontend-build suite below, where the document actually exists.
    const status = await probe(gateway, 'GET', '/api/status');
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body)).toMatchObject({ success: true, message: '' });

    const unauthenticated: [string, string][] = [
      ['GET', '/v1/realtime'],
      ['POST', '/mj/submit/imagine'],
    ];
    for (const [method, urlPath] of unauthenticated) {
      const result = await probe(gateway, method, urlPath, {
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
      expect([urlPath, result.status]).toEqual([urlPath, 401]);
      expect([urlPath, result.headers['content-type']]).toEqual([urlPath, 'application/json; charset=utf-8']);
      expect([urlPath, JSON.parse(result.body)]).toEqual([
        urlPath,
        { error: { message: 'Invalid token', type: 'invalid_request_error', param: '', code: 'invalid_api_key' } },
      ]);
    }

    // `GET /v1beta/models` is registered exactly and `POST /v1beta/models/*path`
    // for generation; a GET on a model subpath is not a route, so the `NoRoute`
    // chain answers the relay 404 instead of proxying.
    const gemini = await probe(gateway, 'GET', '/v1beta/models/gemini-pro');
    expect(gemini.status).toBe(404);
    expect(JSON.parse(gemini.body)).toEqual({
      error: {
        message: 'Invalid URL (GET /v1beta/models/gemini-pro)',
        type: 'invalid_request_error',
        param: '',
        code: '',
      },
    });
  });

  it('authenticates the chat relay before dispatch and rejects an invalid token', async () => {
    const result = await probe(gateway, 'POST', '/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-not-a-real-token' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(result.status).toBe(401);
    expect(JSON.parse(result.body)).toEqual({
      error: { message: 'Invalid token', type: 'invalid_request_error', param: '', code: 'invalid_api_key' },
    });
    expect(result.accessLine).toContain('| relay |');
  });

  it('stamps the response and the access line with the same request id', async () => {
    // middleware.RequestId and middleware.Version. An operator quotes the id when
    // reporting a problem, so it has to be on the response and in the log line.
    const result = await probe(gateway, 'GET', '/api/status');
    expect(result.requestId).toMatch(/^\d{23}[0-9a-f]{8}[0-9a-zA-Z]{8}$/);
    expect(result.headers['x-new-api-version']).toBe(VERSION);
    // Gin does not advertise itself, and Express would add this header.
    expect(result.headers['x-powered-by']).toBeUndefined();
    expect(result.accessLine).toContain(`| ${result.requestId} | 200 |`);
  });

  it('writes the Gin access line with the client address the policy believed', async () => {
    // TRUSTED_PROXIES=127.0.0.1 lets a local proxy state the client address, and
    // the log column is where that security decision is visible.
    const forwarded = await probe(gateway, 'GET', '/api/status', {
      headers: { 'x-forwarded-for': '203.0.113.7' },
    });
    expect(forwarded.accessLine).toContain(`| ${'203.0.113.7'.padStart(15)} |`);

    const realIp = await probe(gateway, 'GET', '/api/status', {
      headers: { 'x-real-ip': '203.0.113.8' },
    });
    expect(realIp.accessLine).toContain(`| ${'203.0.113.8'.padStart(15)} |`);

    const invalidForwarded = await probe(gateway, 'GET', '/api/status', {
      headers: { 'x-forwarded-for': 'invalid', 'x-real-ip': '203.0.113.8' },
    });
    expect(invalidForwarded.accessLine).toContain(`| ${'203.0.113.8'.padStart(15)} |`);

    const chain = await probe(gateway, 'GET', '/api/status', {
      headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.9' },
    });
    // gin-gonic/gin v1.9.1 gin.go validateHeader: `for i := len(items) - 1; i >=
    // 0; i--` returns the first entry that is not a trusted proxy, so the
    // right-hand address of a chain is the one believed.
    expect(chain.accessLine).toContain(`| ${'198.51.100.9'.padStart(15)} |`);

    const trustedChain = await probe(gateway, 'GET', '/api/status', {
      headers: { 'x-forwarded-for': '203.0.113.7, 127.0.0.1' },
    });
    // The same loop stops at `i == 0` even when that entry is trusted, which is
    // what lets a known proxy append the real client and still be believed.
    expect(trustedChain.accessLine).toContain(`| ${'203.0.113.7'.padStart(15)} |`);

    const direct = await probe(gateway, 'GET', '/api/status');
    // middleware/logger.go: time | tag | id | status | latency | ip | method path,
    // with the Go widths `%13v`, `%15s` and `%7s` producing the padding.
    // `middleware.RouteTag("web")` is what the `NoRoute` chain sets.
    expect(direct.accessLine).toMatch(
      /^\[GIN\] \d{4}-\d{2}-\d{2} - \d{2}:\d{2}:\d{2} \| web \| \d{23}[0-9a-f]{8}[0-9a-zA-Z]{8} \| 200 \|\s+[\d.]+(µs|ms|s) \|\s+127\.0\.0\.1 \|\s+GET \/api\/status\n$/,
    );
  });

  it('refuses to trust a proxy address when the policy says none', async () => {
    const untrusted = await startGateway({ TRUSTED_PROXIES: 'none' });
    try {
      const result = await probe(untrusted, 'GET', '/api/status', {
        headers: { 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.8' },
      });
      // An untrusted peer cannot state a client address, so the log keeps the peer.
      expect(result.accessLine).not.toContain('203.0.113.7');
      expect(result.accessLine).not.toContain('203.0.113.8');
      expect(result.accessLine).toContain(`| ${'127.0.0.1'.padStart(15)} |`);
    } finally {
      await untrusted.close();
    }
  });

  it('answers OPTIONS and HEAD through the same fallback chain', async () => {
    // Neither method has a route of its own, so both reach the `NoRoute` chain
    // and get the relay 404 plus a request id. The probe uses a POST-only path
    // because Express maps HEAD onto a matching GET handler while Gin matches
    // methods exactly; on `/api/status` that difference would surface as a 200
    // where Gin answers 404. That HEAD-to-GET mapping is the one intentional
    // divergence from Gin and is called out in the migration notes.
    const options = await probe(gateway, 'OPTIONS', '/v1/chat/completions');
    expect(options.status).toBe(404);
    expect(options.requestId).toMatch(/^\d{23}/);

    const head = await probe(gateway, 'HEAD', '/v1/chat/completions');
    expect(head.status).toBe(404);
    expect(head.body).toBe('');
    expect(head.requestId).toMatch(/^\d{23}/);
  });

  it('refuses to start on an unusable proxy policy', async () => {
    // middleware.ConfigureTrustedProxies: a wrong trust list changes which client
    // addresses the gateway believes, so it is a startup failure, not a warning.
    const env = loadEnv();
    env.server.trustedProxies = 'loopback';
    await expect(createApp(env)).rejects.toThrow(/invalid TRUSTED_PROXIES/);
  });
});

describe('the gateway serving its frontend build', () => {
  let webRoot: string;
  let gateway: Gateway;

  beforeAll(async () => {
    captureLogs();
    webRoot = mkdtempSync(join(tmpdir(), 'new-api-e2e-web-'));
    mkdirSync(join(webRoot, 'assets'));
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>new-api SPA</title>\n');
    writeFileSync(join(webRoot, 'assets/app.js'), 'console.log("bundle");\n');
    gateway = await startGateway({ FRONTEND_PATH: webRoot });
  });

  afterAll(async () => {
    await gateway.close();
    rmSync(webRoot, { recursive: true, force: true });
  });

  it('serves a build file and the SPA document with the static cache headers', async () => {
    const asset = await probe(gateway, 'GET', '/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.body).toBe('console.log("bundle");\n');
    expect(asset.headers['cache-control']).toBe('max-age=604800');
    expect(asset.headers['cache-version']).toBe(
      'b688f2fb5be447c25e5aa3bd063087a83db32a288bf6a4f35f2d8db310e40b14',
    );

    // A client-side route has no file, so the SPA document answers, and it must
    // not be cacheable or a deploy would not reach a browser holding the old shell.
    const document = await probe(gateway, 'GET', '/pricing');
    expect(document.status).toBe(200);
    expect(document.body).toContain('new-api SPA');
    expect(document.headers['cache-control']).toBe('no-cache');

    // `/pg` and `/dashboard` register only their own API paths in `router/`, so a
    // console path under either prefix falls through `NoRoute` to the same SPA
    // document rather than a 404 — the paths are the browser's routes, not the
    // gateway's.
    for (const urlPath of ['/pg/pricing', '/dashboard/billing']) {
      const route = await probe(gateway, 'GET', urlPath);
      expect([urlPath, route.status]).toEqual([urlPath, 200]);
      expect([urlPath, route.body.includes('new-api SPA')]).toEqual([urlPath, true]);
      expect([urlPath, route.headers['cache-control']]).toEqual([urlPath, 'no-cache']);
    }
  });

  it('keeps a credential that arrived in a query string out of the access log', async () => {
    const secret = 'sk-live-abcdef123456';
    const result = await probe(gateway, 'GET', `/v1/realtime?key=${secret}`);
    // Go registers `/v1/realtime` under `TokenAuth`, so an anonymous request is
    // rejected by the guard before the upgrade handler is reached.
    expect(result.status).toBe(401);
    expect(result.accessLine).not.toContain(secret);
    // `middleware/logger.go` rebuilds the query with Go's `url.Values.Encode`,
    // and Go's `shouldEscape` escapes `*` in a query value (`%2A`), so the mask
    // is written that way rather than as literal asterisks.
    expect(result.accessLine).toContain('key=%2A%2A%2Amasked%2A%2A%2A');
  });

  it('answers a missing build file with the gateway 404 and no query echo', async () => {
    const result = await probe(gateway, 'GET', '/assets/missing.js?token=sk-live-abcdef123456');
    expect(result.status).toBe(404);
    expect(JSON.parse(result.body)).toEqual({
      error: {
        message: 'Invalid URL (GET /assets/missing.js)',
        type: 'invalid_request_error',
        param: '',
        code: '',
      },
    });
    expect(result.body).not.toContain('sk-live-abcdef123456');
    // `controller.RelayNotFound` makes an unmatched asset 404 uncacheable.
    expect(result.headers['cache-control']).toBe('no-store, no-cache, must-revalidate, private, max-age=0');
  });

  it('redirects a slave node to the remote frontend', async () => {
    const slave = await startGateway({
      FRONTEND_BASE_URL: 'https://ui.example.com',
      NODE_TYPE: 'slave',
      FRONTEND_PATH: webRoot,
    });
    try {
      const result = await probe(slave, 'GET', '/pricing');
      expect(result.status).toBe(301);
      expect(result.headers.location).toBe('https://ui.example.com/pricing');
    } finally {
      await slave.close();
    }
  });

  it('says why a master node keeps serving locally', async () => {
    const master = await startGateway({
      FRONTEND_BASE_URL: 'https://ui.example.com',
      FRONTEND_PATH: webRoot,
    });
    try {
      expect(logged.stdout.join('')).toContain(logText('FRONTEND_BASE_URL is ignored on master node'));
      const result = await probe(master, 'GET', '/pricing');
      // Served from the build this suite pointed at, not redirected.
      expect(result.status).toBe(200);
    } finally {
      await master.close();
    }
  });
});

describe('the process startup of main.ts with DEFAULT_LANGUAGE=zh-CN', () => {
  let logRoot: string;
  let argv: string[];
  let database: { env: Record<string, string>; dir: string };

  beforeAll(async () => {
    captureLogs();
    logRoot = mkdtempSync(join(tmpdir(), 'new-api-e2e-logs-'));
    // `--log-dir` is the CLI flag `common.InitEnv` reads; a test must not write
    // into the repository's own ./logs.
    argv = process.argv;
    process.argv = [...argv.slice(0, 2), '--log-dir', logRoot];
    database = ownDatabase();
    applyGatewayEnv({
      ...database.env,
      PORT: '0',
      HOST: '127.0.0.1',
      TRUSTED_PROXIES: 'none',
      DEFAULT_LANGUAGE: 'zh-CN',
      DEBUG: 'true',
    });
  });

  afterAll(() => {
    process.argv = argv;
    rmSync(database.dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    applyGatewayEnv({});
    logDir.value = '';
    debugEnabled.value = false;
  });

  it('opens the log file before the first line and starts serving', async () => {
    const { httpServer, app } = await bootstrap();
    const port = (httpServer.address() as AddressInfo).port;
    try {
      expect(logDir.value).toBe(logRoot);
      expect(debugEnabled.value).toBe(true);

      // A real client request over the socket the process opened must reach relay
      // authentication rather than an unported-route answer or a Go proxy.
      const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-e2e-not-a-real-key' },
        body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: {
          message: 'Invalid token',
          type: 'invalid_request_error',
          param: '',
          code: 'invalid_api_key',
        },
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(logFileNames(logRoot)).toHaveLength(1);
      const written = logFileContents(logRoot);
      // DEFAULT_LANGUAGE=zh-CN is the language of the server log lines, and every
      // one of these went through the tee that setupLogger installed.
      expect(written).toContain(`New API ${VERSION} 已启动`);
      expect(written).toContain('调试模式已开启');
      // `model/main.go:163` prints which engine the DSN chose through
      // `common.SysLog`, so the line is in the log file in the operator's language
      // rather than only in a framework console prefix.
      expect(written).toContain('未设置 SQL_DSN，数据库使用 SQLite');
      expect(written).toContain('启动完成，耗时');
      expect(written).toContain('本机地址:');
      expect(written).toMatch(
        // The relay guard marks the request before authentication, so even a
        // rejected token is logged under the relay route tag.
        /\[GIN\] \d{4}-\d{2}-\d{2} - \d{2}:\d{2}:\d{2} \| relay \| \d{23}\S+ \| 401 \|\s+[\d.]+(µs|ms|s) \|\s+127\.0\.0\.1 \|\s+POST \/v1\/chat\/completions\n/,
      );
    } finally {
      // The handler the SIGTERM path runs. Its lines go through the same tee, so
      // they are in the file an operator tails rather than in the console capture.
      await shutdown(httpServer, app, loadEnv(), 'terminated');
    }
    const finished = logFileContents(logRoot);
    expect(finished).toContain('收到信号 terminated，正在关闭服务...');
    expect(finished).toContain('服务已退出');
    await expect(fetch(`http://127.0.0.1:${port}/api/status`)).rejects.toThrow();
  });
});

describe('the log file rotation a running gateway performs', () => {
  let logRoot: string;
  let gateway: Gateway;

  beforeAll(async () => {
    logRoot = mkdtempSync(join(tmpdir(), 'new-api-e2e-rotate-'));
    logDir.value = logRoot;
    setupLogger();
    gateway = await startGateway();
  });

  afterAll(async () => {
    await gateway.close();
    rmSync(logRoot, { recursive: true, force: true });
    logDir.value = '';
  });

  it('appends the lines of served requests to the file it opened', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await probe(gateway, 'GET', `/api/status?probe=${attempt}`);
    }
    const written = logFileContents(logRoot);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // `%7s %s` pads the method, so match the tail rather than a fixed gap.
      expect(written).toContain(`GET /api/status?probe=${attempt}\n`);
    }
    // One file per start: the tee is installed once, not per request.
    expect(logFileNames(logRoot)).toHaveLength(1);
  });
});
