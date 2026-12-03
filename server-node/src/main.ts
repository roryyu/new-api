/**
 * Process startup: environment, logging, listening, and
 * graceful shutdown.
 *
 * The application itself — the middleware chain and the routes — lives in
 * `src/app.ts`, where a test can build it without binding a port. This file owns
 * only what a process does once: read the environment, install the log writers,
 * listen, and stop on a signal.
 *
 * Resource initialization that the original gateway performs before listening — database,
 * Redis, options, and scheduled tasks — is owned by tasks #7, #8 and #11.
 */

import { INestApplication } from '@nestjs/common';
import { mkdirSync } from 'node:fs';
import { Server, createServer } from 'node:http';
import { resolve } from 'node:path';

import { createApp } from './app';
import { loadEnv, ServerEnv, VERSION } from './config/env';
import { applyLanguage } from './config/language';
import { logText } from './common/log-text';
import { cleanupOldCacheFiles } from './common/body-storage';
import { marshal } from './common/json';
import { logStartupSuccess } from './common/log-startup';
import { debugEnabled, logDir } from './common/constants';
import { fatalLog, sysError, sysLog } from './common/sys-log';
import { setupLogger, logError } from './logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from './relaykit/kit/log';
import { RelayOpenAIController } from './controller/relay-openai';
import { startProfiling } from './service/profiling';
import { openAIErrorBody } from './http/error-shapes';

/**
 * The signal handler of the original gateway: stop accepting connections, let in-flight
 * streams finish within `SHUTDOWN_TIMEOUT_SECONDS`, then report the exit.
 */
export async function shutdown(
  httpServer: Server,
  app: INestApplication,
  env: ServerEnv,
  signal: string,
): Promise<void> {
  // The keys are the original implementation's, with `%v`: `common/log_text.zh-CN.json` translates these
  // exact strings, so a `%s` spelling would print English to a zh-CN reader.
  sysLog(logText('received signal: %v, shutting down...', signal));
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      sysError(logText('server forced to shutdown: %v', 'shutdown deadline exceeded'));
      httpServer.closeAllConnections();
      resolve();
    }, env.server.shutdownTimeoutSeconds * 1000);
    httpServer.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  await app.close();
  sysLog(logText('server exited'));
}

export async function bootstrap(): Promise<{ httpServer: Server; app: INestApplication }> {
  const startedAt = Date.now();
  // The original gateway: the kit reports data-shape anomalies through these hooks, the
  // error one as `logger.LogError(nil, …)`, which carries no request id. They are
  // installed before any resource is initialized, so an early failure is logged.
  setLogging(sysLog, (message) => logError(null, message));
  setSystemErrorLogging(sysError);

  const env = loadEnv();
  applyLanguage(env.defaultLanguage);
  // `common.InitEnv` stores DEBUG into `common.DebugEnabled` and `--log-dir` into
  // `common.LogDir`, both of which the logger reads rather than the environment.
  debugEnabled.value = env.server.debug;
  // InitEnv resolves `--log-dir` against the working
  // directory and creates it, so `logger.SetupLogger` only has to open a file.
  // Doing this here rather than in `loadEnv()` keeps a test that only reads the
  // environment from writing directories.
  logDir.value = resolve(env.server.logDir);
  try {
    // The original implementation calls `os.Mkdir`, so a path whose parent is missing is a startup failure
    // rather than something the gateway quietly creates.
    mkdirSync(logDir.value, { mode: 0o777 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // The original gateway — the first thing that can write a file, so the startup lines
  // below already go to the log file as well as the console.
  setupLogger();
  sysLog(logText('New API %s started', VERSION));
  // The original gateway logs this when DEBUG is true; GIN_MODE only changes Gin's own
  // banner, which this port does not print.
  if (env.server.debug) sysLog(logText('running in debug mode'));
  // The original gateway stores `common.DebugEnabled` into `kitutil.Debug` here.
  setKitDebug(env.server.debug);
  // The original gateway sweeps body-cache files a crashed run left behind.
  cleanupOldCacheFiles();
  // The original gateway: the debug listener and the CPU monitor exist only when
  // `ENABLE_PPROF=true`, and both start before the gateway serves a request.
  const profiling = startProfiling(env);

  const { app, expressApp } = await createApp(env);
  // The socket is created here rather than by `app.listen()` so a shutdown can
  // impose `SHUTDOWN_TIMEOUT_SECONDS` on it.
  const httpServer: Server = await new Promise((resolve, reject) => {
    const server = createServer(expressApp);
    server.once('error', (error: Error) =>
      reject(new Error(logText('failed to start HTTP server: %s', error.message))),
    );
    // `net.JoinHostPort(host, port)`: an empty HOST binds every interface,
    // which is what Node does when no host is given.
    server.listen(env.server.port, env.server.host === '' ? undefined : env.server.host, () =>
      resolve(server),
    );
  });

  // Gin routes WebSocket upgrades through the relay router
  //; Express cannot take over a socket, so the
  // raw server does it here. An upgrade to any other path is not a route
  // either: the request falls through the normal `NoRoute` chain. There is no
  // HTTP handler to hand this socket to, so the answer is the relay 404 — not a
  // 501 "not implemented" stub, which would hide a wrong URL as a missing feature.
  const relayController = app.get(RelayOpenAIController);
  httpServer.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/v1/realtime') {
      void relayController.handleRealtimeUpgrade(req, socket, head).catch(() => socket.destroy());
      return;
    }
    if (path === '/v1/responses') {
      void relayController.handleResponsesUpgrade(req, socket, head).catch(() => socket.destroy());
      return;
    }
    const body = marshal(
      openAIErrorBody({
        message: `Invalid URL (GET ${path})`,
        type: 'invalid_request_error',
        param: '',
        code: '',
      }),
    );
    socket.end(
      `HTTP/1.1 404 Not Found\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      () => socket.destroy(),
    );
  });

  // The original gateway waits 100ms before the banner, so the socket is already serving.
  await new Promise((resolve) => setTimeout(resolve, 100));
  logStartupSuccess(
    startedAt,
    env.security.sessionCookieSecure,
    env.server.host,
    String(env.server.port),
  );

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      // The original gateway formats the `os.Signal` with `%v`, which names SIGINT
      // `interrupt` and SIGTERM `terminated`; the log text is what operators
      // paste into issues, so the original implementation names are kept.
      const goName = signal === 'SIGINT' ? 'interrupt' : 'terminated';
      void shutdown(httpServer, app, env, goName).then(() => {
        // The original implementation leaves the debug listener to the process exit; this port closes it so
        // a test that bootstraps twice does not hold port 8005.
        profiling.close();
        process.exit(0);
      });
    });
  }
  return { httpServer, app };
}

if (require.main === module) {
  // The original gateway answers a startup failure with `common.FatalLog`, which prints a
  // `[FATAL]` line and exits 1; a gateway that starts half-configured would
  // serve traffic under the wrong proxy trust or without a frontend mode.
  bootstrap().catch((error: unknown) => {
    fatalLog(error instanceof Error ? error.message : String(error));
  });
}
