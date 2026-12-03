/**
 * And the `ENABLE_PPROF` branch of the original gateway.
 *
 * Both halves only exist when the operator opts in, and both answer a question an
 * operator asks while the gateway is under load: the debug listener serves a live
 * profile, and the monitor keeps a record on disk of the moments when the machine
 * was already saturated. The thresholds and intervals here are what to tune when
 * either answers too much or too little.
 *
 * Deliberate divergences from the original implementation:
 *
 * - `net/http/pprof` and `runtime/pprof` speak the original implementation's protobuf profile format. V8 has
 *   no equivalent, so `/debug/pprof/profile` serves a Chrome DevTools CPU profile
 * and `/debug/pprof/heap` a `.heapsnapshot`, while `background task`, `allocs`, `block`,
 *   `threadcreate` and `trace` answer 404 because no V8 counterpart exists.
 * `/debug/pprof/cmdline` keeps the original implementation's NUL-separated body.
 * - Written files carry `.cpuprofile` rather than `.pprof` for the same reason, and
 * The original implementation's 10-second `StartCPUProfile` window becomes the `Profiler.stop` deadline.
 * - `runtime.SetMutexProfileFraction` / `SetBlockProfileRate` have
 *   no Node analogue and continuous Pyroscope upload is not ported: a configured
 *   `PYROSCOPE_URL` is reported at startup instead of silently uploading nothing.
 */

import { IncomingMessage, ServerResponse, Server, createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { cpus } from 'node:os';
import { join } from 'node:path';

import { loadEnv, type ServerEnv } from '../config/env';
import { logWriter } from '../common/log-writer';
import { logText } from '../common/log-text';
import { sysError, sysLog } from '../common/sys-log';

/** The original gateway — `net.JoinHostPort(host, "8005")`. */
const PPROF_PORT = 8005;

/** The percent above which a profile is written. */
const CPU_THRESHOLD_PERCENT = 80;

/** `cpu.Percent(time.Second, false)` — the sampling window of that call. */
const SAMPLE_WINDOW_MS = 1000;

/** `time.Sleep(30 * time.Second)` between two checks. */
const CHECK_INTERVAL_MS = 30_000;

/** `time.Sleep(10 * time.Second)` while the CPU profile runs. */
const CPU_PROFILE_SECONDS = 10;

/** `./pprof`, created lazily so an idle gateway writes nothing. */
const PPROF_DIR = 'pprof';

interface CpuTimes {
  idle: number;
  total: number;
}

/** The original implementation's `time.Format("20060102150405")` in local time. */
export function pprofTimestamp(when: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}` +
    `${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`
  );
}

/** The sum of every core's busy and idle time, which is what `gopsutil` averages. */
function cpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

/**
 * `cpu.Percent(interval, false)` — the busy share of all cores over the window. A
 * window with no measurable delta reports 0 rather than NaN.
 */
export function cpuPercentBetween(before: CpuTimes, after: CpuTimes): number {
  const totalDelta = after.total - before.total;
  if (totalDelta <= 0) return 0;
  return 100 * (1 - (after.idle - before.idle) / totalDelta);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `session.Post` — the promise form of the inspector round trip. */
function post<T = Record<string, unknown>>(session: Session, method: string, params?: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const send = (error: Error | null, result?: unknown): void => {
      if (error !== null && error !== undefined) reject(error);
      else resolve((result ?? {}) as T);
    };
    if (params === undefined) session.post(method, send);
    else session.post(method, params, send);
  });
}

/** One CPU profile of `seconds` wall time, as Chrome DevTools JSON text. */
export async function captureCpuProfile(seconds: number): Promise<string> {
  const session = new Session();
  session.connect();
  try {
    await post(session, 'Profiler.enable');
    await post(session, 'Profiler.start');
    await delay(Math.max(0, Math.round(seconds * 1000)));
    const { profile } = await post<{ profile: unknown }>(session, 'Profiler.stop');
    return JSON.stringify(profile);
  } finally {
    await post(session, 'Profiler.disable').catch(() => undefined);
    session.disconnect();
  }
}

/** One V8 heap snapshot as JSON text. */
export async function captureHeapSnapshot(): Promise<string> {
  const session = new Session();
  session.connect();
  const chunks: string[] = [];
  session.on('HeapProfiler.addHeapSnapshotChunk', (message) => {
    chunks.push(String(message.params?.chunk ?? ''));
  });
  try {
    await post(session, 'HeapProfiler.enable');
    await post(session, 'HeapProfiler.takeHeapSnapshot', { reportProgress: false });
    return chunks.join('');
  } finally {
    session.disconnect();
  }
}

/**
 * File branch: make `pprof` if it is missing, then keep one
 * `cpu-<timestamp>` profile in it. A failure at either step is logged and skipped
 * so the loop survives it, exactly as the original implementation's `continue` does — a gateway that cannot
 * write its profile directory still serves traffic.
 */
export async function recordCpuProfile(
  directory: string = PPROF_DIR,
  seconds: number = CPU_PROFILE_SECONDS,
  now: Date = new Date(),
): Promise<string | null> {
  try {
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    sysError(logText('failed to create the pprof directory: %s', messageOf(error)));
    return null;
  }
  const filePath = join(directory, `cpu-${pprofTimestamp(now)}.cpuprofile`);
  let profile: string;
  try {
    profile = await captureCpuProfile(seconds);
  } catch (error) {
    sysError(logText('failed to start pprof: %s', messageOf(error)));
    return null;
  }
  try {
    writeFileSync(filePath, profile);
  } catch (error) {
    sysError(logText('failed to create the pprof file: %s', messageOf(error)));
    return null;
  }
  return filePath;
}

/**
 * `Monitor`, one iteration: sample the machine over a second and,
 * above 80%, announce it and keep a profile of the saturated moment.
 */
export async function sampleCpuOnce(): Promise<string | null> {
  const before = cpuTimes();
  await delay(SAMPLE_WINDOW_MS);
  if (cpuPercentBetween(before, cpuTimes()) <= CPU_THRESHOLD_PERCENT) return null;
  // The original implementation prints this with `fmt.Println`, so it is a console line, not a [SYS] entry.
  logWriter.write(`${logText('cpu usage too high')}\n`);
  return recordCpuProfile();
}

/** The original implementation's `debug/pprof` index, reduced to what this port can serve. */
function pprofIndex(): string {
  return [
    '<html><head><title>pprof</title></head><body>',
    '<p>Available profiles:</p>',
    '<ul>',
    '<li><a href="/debug/pprof/cmdline">cmdline</a> (process arguments)</li>',
    '<li><a href="/debug/pprof/profile?seconds=30">profile</a> (CPU, Chrome DevTools JSON)</li>',
    '<li><a href="/debug/pprof/heap">heap</a> (V8 heap snapshot)</li>',
    '</ul>',
    '</body></html>',
  ].join('\n');
}

/**
 * The `net/http/pprof` mux that the original gateway serves on port 8005. `seconds` keeps
 * The original implementation's default of 30 and its answer-when-the-window-closes behaviour.
 */
export async function handlePprofRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/debug/pprof' || path === '/debug/pprof/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pprofIndex());
    return;
  }
  if (path === '/debug/pprof/cmdline') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(process.argv.join('\0'));
    return;
  }
  if (path === '/debug/pprof/profile') {
    const requested = Number.parseInt(url.searchParams.get('seconds') ?? '30', 10);
    const seconds = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 60) : 30;
    try {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-disposition': 'attachment; filename="profile.cpuprofile"',
      });
      res.end(await captureCpuProfile(seconds));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(messageOf(error));
    }
    return;
  }
  if (path === '/debug/pprof/heap') {
    try {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="heap.heapsnapshot"',
      });
      res.end(await captureHeapSnapshot());
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(messageOf(error));
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('profile type not available in the Node port\n');
}

export interface ProfilingHandle {
  close(): void;
}

/**
 * The original gateway's profiling branch: the listener first, then the monitor, then the
 * startup line, in the original implementation's order. Nothing is created unless `ENABLE_PPROF=true`, so a
 * default deployment pays no port and no timer.
 */
export function startProfiling(env: ServerEnv = loadEnv()): ProfilingHandle {
  if (env.observability.pyroscopeUrl !== '') {
    sysLog(logText('start pyroscope error : %v', 'pyroscope upload is not ported to the Node gateway'));
  }
  if (!env.server.enablePprof) return { close: () => undefined };

  const server: Server = createServer((req, res) => {
    void handlePprofRequest(req, res, new URL(req.url ?? '/', 'http://localhost')).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(messageOf(error));
    });
  });
  server.once('error', (error: Error) => sysError(logText('failed to start HTTP server: %s', error.message)));
  // `net.JoinHostPort(host, "8005")`: an empty HOST binds every interface.
  server.listen(PPROF_PORT, env.server.host === '' ? undefined : env.server.host);
  const timer = setInterval(() => void sampleCpuOnce().catch(() => undefined), CHECK_INTERVAL_MS);
  timer.unref();
  sysLog(logText('pprof enabled'));
  return {
    close: () => {
      clearInterval(timer);
      server.close();
    },
  };
}
