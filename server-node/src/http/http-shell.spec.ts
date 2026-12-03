/**
 * The contracts of the HTTP shell: the access-log line operators grep, the
 * credential masking around it, the `TRUSTED_PROXIES` policy that decides which
 * client addresses are believed, and the `NoRoute` answers a client gets for a
 * path no route claims.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { Server } from 'node:http';

import { accessLine, loggedPath } from './access-log';
import { clientIpForLog, resolveClientIp } from './client-ip';
import { DEFAULT_TRUSTED_PROXY_CIDRS, resolveTrustedProxies } from './trusted-proxies';
import { createWebFallback, selectFallback } from './static';

const FIXED = new Date(2026, 0, 2, 3, 4, 5);

describe('accessLine', () => {
  it('renders the Gin logger column layout', () => {
    const line = accessLine({
      now: FIXED,
      tag: 'relay',
      requestId: 'REQ',
      statusCode: 200,
      latencyNs: 5_558_916,
      clientIp: '127.0.0.1',
      method: 'POST',
      rawUrl: '/v1/chat/completions',
    });
    // Status right-aligned in three columns, latency in thirteen, IP in
    // fifteen, method in seven; operators align on these columns.
    expect(line).toBe(
      '[GIN] 2026-01-02 - 03:04:05 | relay | REQ | 200 |    5.558916ms |       127.0.0.1 |    POST /v1/chat/completions\n',
    );
  });

  it('falls back to the web tag when the route group set none', () => {
    const line = accessLine({
      now: FIXED,
      tag: '',
      requestId: 'REQ',
      statusCode: 404,
      latencyNs: 1_000,
      clientIp: '::1',
      method: 'GET',
      rawUrl: '/nope',
    });
    expect(line.split(' | ')[1]).toBe('web');
  });

  it('prints a whole second the way the original implementation does', () => {
    const line = accessLine({
      now: FIXED,
      tag: 'web',
      requestId: 'REQ',
      statusCode: 200,
      latencyNs: 1_000_000_000,
      clientIp: '127.0.0.1',
      method: 'GET',
      rawUrl: '/',
    });
    expect(line).toContain('|            1s |');
  });
});

describe('loggedPath', () => {
  it('drops the query of an OAuth callback', () => {
    expect(loggedPath('/api/oauth/oidc?code=one-time&state=xyz')).toBe('/api/oauth/oidc');
    expect(loggedPath('/oauth/linuxdo?code=one-time')).toBe('/oauth/linuxdo');
  });

  it('masks a credential in a re-encoded query and keeps the escaped path', () => {
    expect(loggedPath('/v1/models?key=secret&pretty=1')).toBe(
      '/v1/models?key=%2A%2A%2Amasked%2A%2A%2A&pretty=1',
    );
  });

  it('logs the decoded path when the request carried no query', () => {
    // The original implementation logs `url.URL.Path`, which decodes every escape, `%2f` included.
    expect(loggedPath('/..%2f..%2fetc%2fpasswd')).toBe('/../../etc/passwd');
  });

  it('drops a task artifact capability instead of masking it', () => {
    expect(loggedPath('/v1/tasks/t1/artifacts/a1/content?access=abc&x=1')).toBe(
      '/v1/tasks/t1/artifacts/a1/content?x=1',
    );
    expect(loggedPath('/v1/videos/t1/content?access=abc')).toBe('/v1/videos/t1/content');
    // The capability means nothing on another route, so it keeps the mask path.
    expect(loggedPath('/api/user?access=abc')).toBe('/api/user?access=abc');
  });

  it('leaves a plain path untouched', () => {
    expect(loggedPath('/assets/app.js')).toBe('/assets/app.js');
  });
});

describe('clientIpForLog', () => {
  it.each([
    ['::ffff:127.0.0.1', '127.0.0.1'],
    ['::FFFF:C000:0201', '192.0.2.1'],
    ['0:0:0:0:0:ffff:192.0.2.1', '192.0.2.1'],
    ['127.0.0.1', '127.0.0.1'],
    ['2001:0DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['::192.0.2.1', '::c000:201'],
    ['010.1.1.1', ''],
    ['fe80::1%eth0', ''],
    [' 192.0.2.1', ''],
  ])('renders %s like a canonical IP string', (input, expected) => {
    expect(clientIpForLog(input)).toBe(expected);
  });

  it('returns an empty address for a missing socket peer', () => {
    expect(clientIpForLog(undefined)).toBe('');
  });
});

describe('resolveClientIp', () => {
  it('prefers X-Forwarded-For and walks its trusted chain from right to left', () => {
    expect(resolveClientIp('127.0.0.1', '203.0.113.7, 127.0.0.1', '198.51.100.8', ['127.0.0.1']))
      .toBe('203.0.113.7');
    expect(resolveClientIp('127.0.0.1', '203.0.113.7, 198.51.100.9', '', ['127.0.0.1']))
      .toBe('198.51.100.9');
  });

  it('falls back to X-Real-IP when X-Forwarded-For is absent or invalid', () => {
    expect(resolveClientIp('127.0.0.1', '', '203.0.113.8', ['127.0.0.1'])).toBe('203.0.113.8');
    expect(resolveClientIp('127.0.0.1', '203.0.113.7, invalid', '203.0.113.8', ['127.0.0.1']))
      .toBe('203.0.113.8');
  });

  it('ignores both headers from an untrusted peer', () => {
    expect(resolveClientIp('192.0.2.10', '203.0.113.7', '203.0.113.8', ['127.0.0.1']))
      .toBe('192.0.2.10');
    expect(resolveClientIp('127.0.0.1', '203.0.113.7', '203.0.113.8', [])).toBe('127.0.0.1');
  });

  it('treats a mapped loopback socket as the trusted IPv4 peer', () => {
    expect(resolveClientIp('::ffff:127.0.0.1', '', '203.0.113.8', ['127.0.0.1']))
      .toBe('203.0.113.8');
  });
});

describe('resolveTrustedProxies', () => {
  it('installs the compatibility defaults when the value is unset', () => {
    expect(resolveTrustedProxies('')).toEqual({ cidrs: DEFAULT_TRUSTED_PROXY_CIDRS, usedDefaults: true });
    expect(resolveTrustedProxies('   ')).toEqual({
      cidrs: DEFAULT_TRUSTED_PROXY_CIDRS,
      usedDefaults: true,
    });
  });

  it('trusts nothing for none alone', () => {
    expect(resolveTrustedProxies('none')).toEqual({ cidrs: [], usedDefaults: false });
  });

  it('keeps an explicit list in order', () => {
    expect(resolveTrustedProxies(' 10.0.0.0/8 , 2001:db8::1 ').cidrs).toEqual([
      '10.0.0.0/8',
      '2001:db8::1',
    ]);
  });

  it('refuses the value combinations Gin refuses', () => {
    // The texts are the original implementation's: `common.ConfigureTrustedProxies` wraps the
    // `net.ParseError` that `gin` `prepareTrustedCIDRs` returns per entry.
    expect(() => resolveTrustedProxies('none,1.2.3.4')).toThrow('TRUSTED_PROXIES=none must be used alone');
    expect(() => resolveTrustedProxies('bogus')).toThrow('invalid TRUSTED_PROXIES: IP address "bogus"');
    expect(() => resolveTrustedProxies('1.2.3.4/33')).toThrow(
      'invalid TRUSTED_PROXIES: CIDR address "1.2.3.4/33"',
    );
    // An octet with a leading zero is not an address for netip, so Gin rejects
    // it even though a looser regex would take it.
    expect(() => resolveTrustedProxies('010.1.1.1')).toThrow(
      'invalid TRUSTED_PROXIES: IP address "010.1.1.1"',
    );
    expect(() => resolveTrustedProxies(' , ')).toThrow(
      'TRUSTED_PROXIES does not contain an IP address or CIDR',
    );
  });
});

describe('NoRoute fallback over HTTP', () => {
  let webRoot: string;
  let server: Server;
  let base: string;
  let port: number;

  async function get(urlPath: string): Promise<{ status: number; headers: Headers; body: string }> {
    const response = await fetch(base + urlPath);
    return { status: response.status, headers: response.headers, body: await response.text() };
  }

  beforeAll(async () => {
    webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'new-api-web-'));
    fs.mkdirSync(path.join(webRoot, 'assets'));
    fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>SPA</title>');
    fs.writeFileSync(path.join(webRoot, 'assets/app.js'), 'console.log(1);');

    const app = express();
    app.set('trust proxy', false);
    app.use(createWebFallback(webRoot));
    server = await new Promise<Server>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    port = (server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(webRoot, { recursive: true, force: true });
  });

  it('serves a build file with the asset cache headers', async () => {
    const response = await get('/assets/app.js');
    expect(response.status).toBe(200);
    expect(response.body).toBe('console.log(1);');
    expect(response.headers.get('cache-control')).toBe('max-age=604800');
    expect(response.headers.get('cache-version')).toBe(
      'b688f2fb5be447c25e5aa3bd063087a83db32a288bf6a4f35f2d8db310e40b14',
    );
  });

  it('answers an unmatched API path with the relay 404, not a stub', async () => {
    // `/api` is one of the prefixes the original implementation answers with JSON rather than the SPA, and
    // an unmatched path under it is a bad URL, not a missing feature.
    const response = await get('/api/user/login');
    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toEqual({
      error: {
        message: 'Invalid URL (GET /api/user/login)',
        type: 'invalid_request_error',
        param: '',
        code: '',
      },
    });
  });

  it('answers a missing asset with the uncached relay 404', async () => {
    const response = await get('/assets/nope.js');
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(JSON.parse(response.body)).toEqual({
      error: {
        message: 'Invalid URL (GET /assets/nope.js)',
        type: 'invalid_request_error',
        param: '',
        code: '',
      },
    });
  });

  it('reads no file outside the frontend build', async () => {
    // The path escapes the build tree, so it is answered by the SPA document
    // rather than by /etc/passwd.
    const response = await get('/..%2f..%2fetc%2fpasswd');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.body).toContain('SPA');
    expect(response.body).not.toContain('root:');
  });

  it('answers the SPA document for a client-side route', async () => {
    const response = await get('/pricing?tab=usage');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.body).toContain('SPA');
  });
});

describe('selectFallback', () => {
  // The build path only matters to the local fallback; a redirect ignores it.
  const frontendPath = 'web/dist';

  it('redirects only a slave node to the remote frontend', async () => {
    const slave = selectFallback('https://console.example.com/', frontendPath, false);
    expect(slave.log).toBe('');

    const server = await new Promise<Server>((resolve) => {
      const app = express();
      const instance = app.use(slave.handler).listen(0, '127.0.0.1', () => resolve(instance));
    });
    const port = (server.address() as { port: number }).port;
    const response = await fetch(`http://127.0.0.1:${port}/pricing?tab=usage`, { redirect: 'manual' });
    await new Promise<void>((resolve) => server.close(() => resolve()));

    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('https://console.example.com/pricing?tab=usage');
  });

  it('keeps the master node serving locally and says why', () => {
    expect(selectFallback('https://console.example.com/', frontendPath, true).log).toBe(
      'FRONTEND_BASE_URL is ignored on master node',
    );
  });
});
