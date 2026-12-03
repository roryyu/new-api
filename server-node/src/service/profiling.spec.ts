/**
 * Regression coverage for the ported profiling branch: the CPU arithmetic behind the
 * 80% trigger, the on-disk profile that trigger writes, the part of the original implementation's
 * `net/http/pprof` mux this port serves, and what `ENABLE_PPROF` / `PYROSCOPE_URL`
 * do at startup.
 *
 * The V8 profile itself is only asserted to be valid JSON: its content belongs to
 * Node, and the contract under test is that the gateway announces saturation, keeps
 * one file per saturated check, and answers the debug URLs an operator already types.
 */

import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { setLogWriters } from '../common/log-writer';
import type { ServerEnv } from '../config/env';
import {
  captureCpuProfile,
  cpuPercentBetween,
  handlePprofRequest,
  pprofTimestamp,
  recordCpuProfile,
  startProfiling,
} from './profiling';

/** What the port's log writers received, so the original implementation's exact startup lines are checkable. */
function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  setLogWriters({ write: (text) => lines.push(text) }, { write: (text) => lines.push(text) });
  return {
    lines,
    restore: () =>
      setLogWriters(
        { write: (text) => process.stdout.write(text) },
        { write: (text) => process.stderr.write(text) },
      ),
  };
}

/**
 * V8's profiler driven through `Session.post`, so a profile costs no wall time and
 * the file-writing branches produce exact contents.
 */
function mockInspector(profile: unknown, failMethods: string[] = []): void {
  jest
    .spyOn(Session.prototype, 'post')
    .mockImplementation(((method: string, second?: unknown, third?: unknown) => {
      const callback = (typeof second === 'function' ? second : third) as (error: Error | null, result?: unknown) => void;
      if (failMethods.includes(method)) {
        callback(new Error(`profiler method ${method} failed`));
        return true;
      }
      callback(null, method === 'Profiler.stop' ? { profile } : {});
      return true;
    }) as never);
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'pprof-spec-'));
}

describe('cpu sampling', () => {
  it('reports the busy share of all cores the way gopsutil does', () => {
    const cases: [{ idle: number; total: number }, { idle: number; total: number }, number][] = [
      [{ idle: 0, total: 0 }, { idle: 0, total: 1000 }, 100],
      [{ idle: 100, total: 200 }, { idle: 600, total: 1200 }, 50],
      [{ idle: 500, total: 1000 }, { idle: 520, total: 1100 }, 80],
      [{ idle: 500, total: 1000 }, { idle: 700, total: 1000 }, 0],
      [{ idle: 0, total: 0 }, { idle: 750, total: 1000 }, 25],
    ];
    for (const [before, after, want] of cases) {
      expect(cpuPercentBetween(before, after)).toBe(want);
    }
  });

  it('formats the file timestamp like the original implementation', () => {
    expect(pprofTimestamp(new Date(2026, 0, 5, 9, 8, 7))).toBe('20260105090807');
    expect(pprofTimestamp(new Date(2026, 10, 30, 23, 59, 59))).toBe('20261130235959');
  });
});

describe('profile files', () => {
  // A permission-denied write cannot be exercised as root: chmod does not stop
  // uid 0, so the `0o500` directory is still writable. The branch itself is
  // unchanged; only this environment cannot provoke it.
  const itUnlessRoot = process.getuid?.() === 0 ? it.skip : it;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps one named cpu profile per call', async () => {
    const dir = tempDir();
    try {
      mockInspector({ nodes: [{ id: 1, callFrame: { functionName: 'main' } }] });
      const filePath = await recordCpuProfile(dir, 0.001, new Date(2026, 0, 5, 9, 8, 7));
      expect(filePath).toBe(join(dir, 'cpu-20260105090807.cpuprofile'));
      expect(readdirSync(dir)).toEqual(['cpu-20260105090807.cpuprofile']);
      expect(JSON.parse(readFileSync(filePath as string, 'utf8')).nodes[0].callFrame.functionName).toBe('main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a directory it cannot create and keeps running', async () => {
    const logs = captureLogs();
    const dir = tempDir();
    const blocker = join(dir, 'blocker');
    try {
      writeFileSync(blocker, 'not a directory');
      mockInspector({ nodes: [] });
      await expect(recordCpuProfile(join(blocker, 'pprof'), 0.001)).resolves.toBeNull();
      expect(logs.lines.join('')).toContain('failed to create the pprof directory:');
      expect(logs.lines.join('')).not.toContain('failed to start pprof');
      expect(readdirSync(dir)).toEqual(['blocker']);
    } finally {
      logs.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a profile V8 would not hand over', async () => {
    const logs = captureLogs();
    const dir = tempDir();
    try {
      mockInspector({}, ['Profiler.start']);
      await expect(recordCpuProfile(dir, 0.001)).resolves.toBeNull();
      expect(logs.lines.join('')).toContain('failed to start pprof: profiler method Profiler.start failed');
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      logs.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  itUnlessRoot('reports a file it cannot write', async () => {
    const logs = captureLogs();
    const dir = tempDir();
    try {
      mockInspector({ nodes: [] });
      chmodSync(dir, 0o500);
      await expect(recordCpuProfile(dir, 0.001)).resolves.toBeNull();
      expect(logs.lines.join('')).toContain('failed to create the pprof file:');
    } finally {
      logs.restore();
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('captures a profile through the real inspector when nothing is mocked', async () => {
    const profile = JSON.parse(await captureCpuProfile(0.01));
    expect(Array.isArray(profile.nodes)).toBe(true);
    expect(typeof profile.startTime).toBe('number');
  });
});

describe('pprof mux', () => {
  function response() {
    return { writeHead: jest.fn(), end: jest.fn(), headersSent: false };
  }

  async function serve(url: string): Promise<ReturnType<typeof response>> {
    const res = response();
    await handlePprofRequest({ url } as IncomingMessage, res as unknown as ServerResponse, new URL(`http://127.0.0.1${url}`));
    return res;
  }

  it('serves the index and cmdline, and refuses what V8 has no counterpart for', async () => {
    const index = await serve('/debug/pprof/');
    expect(index.writeHead).toHaveBeenCalledWith(200, { 'content-type': 'text/html; charset=utf-8' });
    expect(String(index.end.mock.calls[0][0])).toContain('/debug/pprof/profile');

    const cmdline = await serve('/debug/pprof/cmdline');
    expect(cmdline.end).toHaveBeenCalledWith(process.argv.join('\0'));

    for (const url of ['/debug/pprof/goroutine', '/debug/pprof/trace', '/v1/models']) {
      const res = await serve(url);
      expect(res.writeHead).toHaveBeenCalledWith(404, { 'content-type': 'text/plain; charset=utf-8' });
    }
  });

  it('answers a profile request with the profile itself', async () => {
    mockInspector({ nodes: [] });
    const res = await serve('/debug/pprof/profile?seconds=1');
    expect(res.writeHead).toHaveBeenCalledWith(200, {
      'content-type': 'application/json',
      'content-disposition': 'attachment; filename="profile.cpuprofile"',
    });
    expect(res.end).toHaveBeenCalledWith('{"nodes":[]}');
    jest.restoreAllMocks();
  });
});

describe('startup', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function envWith(fields: { enablePprof?: boolean; pyroscopeUrl?: string }): ServerEnv {
    return {
      server: { host: '127.0.0.1', port: 0, enablePprof: fields.enablePprof === true },
      observability: { pyroscopeUrl: fields.pyroscopeUrl ?? '' },
    } as unknown as ServerEnv;
  }

  it('binds nothing and logs nothing when pprof is off', () => {
    const logs = captureLogs();
    try {
      startProfiling(envWith({})).close();
      expect(logs.lines.join('')).toBe('');
    } finally {
      logs.restore();
    }
  });

  it('announces pprof and the pyroscope gap the way the original implementation does', () => {
    const logs = captureLogs();
    let handle: { close(): void } | null = null;
    try {
      handle = startProfiling(envWith({ enablePprof: true, pyroscopeUrl: 'http://127.0.0.1:4040' }));
      expect(logs.lines.join('')).toContain('start pyroscope error : pyroscope upload is not ported');
      expect(logs.lines.join('')).toContain('pprof enabled');
    } finally {
      handle?.close();
      logs.restore();
    }
  });
});
