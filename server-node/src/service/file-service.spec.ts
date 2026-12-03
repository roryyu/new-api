/**
 * Regression coverage for the outbound-file stack: the SSRF policy of
 * `common/ssrf-protection.ts`, the client of `service/protected-fetch.ts`, and the
 * file resolution of `service/file-service.ts` + `service/file-decoder.ts`.
 *
 * Downloads run against a real loopback HTTP server, because the behaviour worth
 * protecting — the dial-time policy, the redirect re-check, the size cap, the
 * per-request cache and the disk spill — only exists once bytes move.
 */

import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';

import { decodeStdBase64, encodeStdBase64 } from '../common/base64';
import { detectContentType } from '../common/content-sniff';
import { getDiskCacheStats, getDiskCacheDir } from '../common/disk-cache';
import { setLogWriters } from '../common/log-writer';
import {
  SsrfProtection,
  isDomainListed,
  isPrivateIp,
  newSsrfProtectionFromFetchSetting,
  parsePortRanges,
  parseRequestUrl,
} from '../common/ssrf-protection';
import { getPerformanceSetting } from '../setting/operation-setting/performance-setting';
import { getFetchSetting } from '../setting/system-setting/fetch-setting';
import { bodyStorageCleanup } from '../middleware/body-cleanup';
import {
  newBase64FileSource,
  newUrlFileSource,
  type FileSource,
} from '../relaykit/types/file-source';
import { FileType } from '../relaykit/types/request-meta';
import { doDownloadRequest } from './protected-fetch';
import { cleanupFileSources, getBase64Data, getImageConfig, getMimeType, detectFileType, loadFileSource, smartDetectMimeType } from './file-service';
import { getFileTypeFromUrl, getMimeTypeByExtension, mimeTypeFromContentDisposition } from './file-decoder';
import { decodeImageConfig, detectHeif } from './image-decoder';

beforeAll(() => {
  // The stack under test logs every download; silence it rather than assert on it.
  setLogWriters({ write: () => undefined }, { write: () => undefined });
});

/** `withFetch` pins the SSRF policy for one test and restores it afterwards. */
function withFetch(fields: Partial<Parameters<typeof newSsrfProtectionFromFetchSetting>[0]>, run: () => Promise<void>): Promise<void> {
  const setting = getFetchSetting();
  const original = { ...setting };
  Object.assign(setting, { enableSsrfProtection: true, allowPrivateIp: false, allowedPorts: [], domainList: [], ipList: [] }, fields);
  return run().finally(() => Object.assign(setting, original));
}

/** `withDiskCache` points the spill target at a scratch directory. */
function withDiskCache(thresholdMb: number, maxSizeMb: number, run: (cacheRoot: string) => void | Promise<void>): Promise<void> {
  const setting = getPerformanceSetting();
  const original = {
    enabled: setting.diskCacheEnabled,
    thresholdMb: setting.diskCacheThresholdMb,
    maxSizeMb: setting.diskCacheMaxSizeMb,
    path: setting.diskCachePath,
  };
  const cacheRoot = mkdtempSync(join(tmpdir(), 'file-service-test-'));
  setting.diskCacheEnabled = true;
  setting.diskCacheThresholdMb = thresholdMb;
  setting.diskCacheMaxSizeMb = maxSizeMb;
  setting.diskCachePath = cacheRoot;
  return Promise.resolve()
    .then(() => run(cacheRoot))
    .finally(() => Object.assign(setting, original));
}

interface Stub {
  url(path: string): string;
  hits(): number;
  close(): Promise<void>;
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Stub> {
  let hits = 0;
  const server: Server = createServer((req, res) => {
    hits += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Header-only fixtures: the decoders under test never read pixel data. */
function pngBytes(width: number, height: number): Buffer {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

function jpegBytes(width: number, height: number): Buffer {
  const head = Buffer.alloc(16);
  head.writeUInt16BE(0xffd8, 0);
  head.writeUInt16BE(0xffc0, 2);
  head.writeUInt16BE(11, 4);
  head[6] = 8;
  head.writeUInt16BE(height, 7);
  head.writeUInt16BE(width, 9);
  return head;
}

function gifBytes(width: number, height: number): Buffer {
  const head = Buffer.alloc(13);
  head.write('GIF89a', 0, 'latin1');
  head.writeUInt16LE(width, 6);
  head.writeUInt16LE(height, 8);
  return head;
}

function webpBytes(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  payload.writeUInt16LE(width & 0x3fff, 6);
  payload.writeUInt16LE(height & 0x3fff, 8);
  const chunk = Buffer.alloc(8);
  chunk.write('VP8 ', 0, 'latin1');
  chunk.writeUInt32LE(payload.length, 4);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(4 + chunk.length + payload.length, 4);
  riff.write('WEBP', 8, 'latin1');
  return Buffer.concat([riff, chunk, payload]);
}

function isobmffBox(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(payload.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, payload]);
}

function heifBytes(width: number, height: number): Buffer {
  const ftyp = Buffer.alloc(12);
  ftyp.writeUInt32BE(12, 0);
  ftyp.write('ftyp', 4, 'latin1');
  ftyp.write('heic', 8, 'latin1');
  const ispe = Buffer.alloc(12);
  ispe.writeUInt32BE(width, 4);
  ispe.writeUInt32BE(height, 8);
  const meta = Buffer.concat([Buffer.alloc(4), isobmffBox('iprp', isobmffBox('ipco', isobmffBox('ispe', ispe)))]);
  return Buffer.concat([ftyp, isobmffBox('meta', meta)]);
}

function protection(fields: Partial<ConstructorParameters<typeof SsrfProtection>[0]> = {}): SsrfProtection {
  return new SsrfProtection({
    allowPrivateIp: false,
    domainFilterMode: false,
    domainList: [],
    ipFilterMode: false,
    ipList: [],
    allowedPorts: [],
    applyIpFilterForDomain: false,
    ...fields,
  });
}

describe('ssrf policy', () => {
  it('expands port ranges and rejects malformed configuration with the original implementation text', () => {
    expect(parsePortRanges(['80', ' 443 ', '', '8000-8002'])).toEqual([80, 443, 8000, 8001, 8002]);
    expect(() => parsePortRanges(['1-2-3'])).toThrow('invalid port range format: 1-2-3');
    expect(() => parsePortRanges(['9000-8000'])).toThrow('invalid port range 9000-8000: start port cannot be greater than end port');
    expect(() => parsePortRanges(['80-abc'])).toThrow('invalid end port in range 80-abc: strconv.Atoi: parsing "abc": invalid syntax');
    expect(() => parsePortRanges(['0'])).toThrow('invalid port number 0 (must be 1-65535)');
    expect(() => parsePortRanges(['x'])).toThrow('invalid port number: x');
    expect(() => parsePortRanges(['65536-70000'])).toThrow('port range 65536-70000 contains invalid port numbers (must be 1-65535)');
    expect(() =>
      newSsrfProtectionFromFetchSetting({
        allowPrivateIp: false,
        domainFilterMode: false,
        ipFilterMode: false,
        domainList: [],
        ipList: [],
        allowedPorts: ['x'],
        applyIpFilterForDomain: false,
      }),
    ).toThrow('request reject - invalid port configuration: invalid port number: x');
  });

  it('treats an unparsable address as private and reserves the IANA ranges', () => {
    for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1', 'ff02::1', 'not-an-ip']) {
      expect(isPrivateIp(ip)).toBe(true);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '192.0.32.8', '2001:4860:4860::8888']) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });

  it('applies the port, address-literal and domain filters in order', () => {
    expect(() => protection().validateNetworkTarget('  ', 80)).toThrow('invalid host');
    expect(() => protection().validateNetworkTarget('example.com', 0)).toThrow('invalid port: 0');
    expect(() => protection({ allowedPorts: [80, 443] }).validateNetworkTarget('example.com', 8080)).toThrow('port 8080 is not allowed');
    expect(() => protection().validateNetworkTarget('127.0.0.1', 80)).toThrow('private IP address not allowed: 127.0.0.1');
    expect(() => protection({ allowPrivateIp: true }).validateNetworkTarget('127.0.0.1', 80)).not.toThrow();
    expect(() => protection({ ipList: ['93.184.216.34'] }).validateNetworkTarget('93.184.216.34', 80)).toThrow('ip in blacklist: 93.184.216.34');
    // The private-range check precedes the configured filter, as.
    expect(() => protection({ ipList: ['10.0.0.0/8'] }).validateNetworkTarget('10.0.0.1', 80)).toThrow('private IP address not allowed: 10.0.0.1');
    expect(() => protection({ ipFilterMode: true, ipList: ['10.0.0.0/8'] }).validateNetworkTarget('8.8.8.8', 80)).toThrow('ip not in whitelist: 8.8.8.8');
    expect(() => protection({ domainList: ['*.evil.com'] }).validateNetworkTarget('sub.evil.com', 80)).toThrow('domain in blacklist: sub.evil.com');
    expect(() => protection({ domainList: ['evil.com'] }).validateNetworkTarget('evil.com', 80)).toThrow('domain in blacklist: evil.com');
    expect(() => protection({ domainFilterMode: true, domainList: ['good.com'] }).validateNetworkTarget('evil.com', 80)).toThrow('domain not in whitelist: evil.com');
    expect(() => protection().validateResolvedIp('a.example', '127.0.0.1')).toThrow('private IP address not allowed: a.example resolves to 127.0.0.1');
    expect(isDomainListed('EXAMPLE.com', ['example.com'])).toBe(true);
  });

  it('parses a URL the way the original implementation answers the http/https check', () => {
    expect(parseRequestUrl('https://example.com/a/b?c=1')).toEqual({ hostname: 'example.com', port: 443, pathWithQuery: '/a/b?c=1', isHttps: true });
    expect(parseRequestUrl('http://example.com:8080')).toEqual({ hostname: 'example.com', port: 8080, pathWithQuery: '/', isHttps: false });
    expect(parseRequestUrl('HTTP://example.com/x')).toEqual({ hostname: 'example.com', port: 80, pathWithQuery: '/x', isHttps: false });
    expect(parseRequestUrl('http://[::1]:9000/x')).toEqual({ hostname: '::1', port: 9000, pathWithQuery: '/x', isHttps: false });
    // The original implementation's `u.Host` is empty for an opaque URL, which reads as `invalid host`.
    expect(parseRequestUrl('http:x')).toEqual({ hostname: '', port: 80, pathWithQuery: '/', isHttps: false });
    expect(() => parseRequestUrl('ftp://example.com/x')).toThrow('unsupported protocol: ftp (only http/https allowed)');
    expect(() => parseRequestUrl('FTP://example.com/x')).toThrow('unsupported protocol: ftp (only http/https allowed)');
    expect(() => parseRequestUrl('example.com/x')).toThrow('unsupported protocol:  (only http/https allowed)');
  });
});

describe('protected download', () => {
  it('refuses a private address and re-checks a redirect target', async () => {
    const stub = await serve((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: other.url('/target') });
        res.end();
        return;
      }
      res.end('ok');
    });
    const other = await serve((_req, res) => res.end('other'));
    try {
      await withFetch({ allowPrivateIp: false }, async () => {
        await expect(doDownloadRequest(stub.url('/a'))).rejects.toThrow('request reject: private IP address not allowed: 127.0.0.1');
        expect(stub.hits()).toBe(0);
      });
      await withFetch({ allowPrivateIp: true, allowedPorts: [String(new URL(stub.url('/')).port)] }, async () => {
        await expect(doDownloadRequest(stub.url('/redirect'))).rejects.toThrow(
          `redirect to ${other.url('/target')} blocked: port ${Number(new URL(other.url('/')).port)} is not allowed`,
        );
      });
      await withFetch({ allowPrivateIp: true }, async () => {
        const before = stub.hits();
        const response = await doDownloadRequest(stub.url('/a'));
        expect(response.statusCode).toBe(200);
        expect((await collect(response)).toString()).toBe('ok');
        expect(stub.hits()).toBe(before + 1);
      });
    } finally {
      await Promise.all([stub.close(), other.close()]);
    }
  });

  it('follows a redirect once protection allows it', async () => {
    const stub = await serve((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      res.end('arrived');
    });
    try {
      await withFetch({ allowPrivateIp: true }, async () => {
        const response = await doDownloadRequest(stub.url('/start'), 'unit_test');
        expect((await collect(response)).toString()).toBe('arrived');
        expect(stub.hits()).toBe(2);
      });
    } finally {
      await stub.close();
    }
  });
});

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

describe('file service', () => {
  it('resolves a downloaded image and shares one payload across sources', async () => {
    const body = pngBytes(320, 240);
    const stub = await serve((req, res) => {
      if (req.url === '/missing') {
        res.writeHead(500);
        res.end('nope');
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(req.url === '/truncated' ? body.subarray(0, 4) : body);
    });
    try {
      await withFetch({ allowPrivateIp: true }, async () => {
        const req = {} as Request;
        const first = newUrlFileSource(stub.url('/image'));
        const cached = await loadFileSource(req, first, 'get_image_config');
        expect(cached.mimeType).toBe('image/png');
        expect(cached.size).toBe(body.length);
        expect(cached.isDiskCache()).toBe(false);
        expect(cached.imageConfig).toEqual({ width: 320, height: 240, format: 'png' });
        expect(cached.imageFormat).toBe('png');
        expect(await cached.getBase64Data()).toBe(encodeStdBase64(body));

        // A second source for the same URL reuses the per-request cache entry.
        const second = newUrlFileSource(stub.url('/image'));
        expect(await loadFileSource(req, second)).toBe(cached);
        expect(stub.hits()).toBe(1);

        // Concurrent loads of one source await the same download, as the original implementation's mutex does.
        const third = newUrlFileSource(stub.url('/truncated'));
        const [a, b] = await Promise.all([loadFileSource(req, third), loadFileSource(req, third)]);
        expect(a).toBe(b);
        expect(stub.hits()).toBe(2);

        await expect(loadFileSource(req, newUrlFileSource(stub.url('/missing')))).rejects.toThrow('failed to download file, status code: 500');
      });
    } finally {
      await stub.close();
    }
  });

  it('caps a download at MAX_FILE_DOWNLOAD_MB while streaming', async () => {
    const stub = await serve((_req, res) => res.end(Buffer.alloc(1024 * 1024 + 1, 7)));
    const previous = process.env.MAX_FILE_DOWNLOAD_MB;
    process.env.MAX_FILE_DOWNLOAD_MB = '1';
    try {
      await withFetch({ allowPrivateIp: true }, async () => {
        await expect(loadFileSource(null, newUrlFileSource(stub.url('/big')))).rejects.toThrow('file size exceeds maximum allowed size: 1MB');
      });
    } finally {
      if (previous === undefined) delete process.env.MAX_FILE_DOWNLOAD_MB;
      else process.env.MAX_FILE_DOWNLOAD_MB = previous;
      await stub.close();
    }
  });

  it('reads a non-200 download and mime-only lookups from the same client', async () => {
    const stub = await serve((req, res) => {
      if (req.url === '/error') {
        res.writeHead(500);
        res.end('nope');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('hello');
    });
    try {
      await withFetch({ allowPrivateIp: true }, async () => {
        expect(await getMimeType(null, newUrlFileSource(stub.url('/note')))).toBe('text/plain');
        expect(stub.hits()).toBe(1);
        await expect(getFileTypeFromUrl(null, stub.url('/error'))).rejects.toThrow('failed to download file, status code: 500');
      });
    } finally {
      await stub.close();
    }
  });

  it('decides a file type at the first sniffing checkpoint that answers', async () => {
    // Text for 512 bytes, a control byte afterwards: the original implementation commits at the 512-byte checkpoint.
    const stub = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.concat([Buffer.alloc(512, 0x61), Buffer.alloc(1024, 0x01)]));
    });
    try {
      await withFetch({ allowPrivateIp: true }, async () => {
        expect(await getFileTypeFromUrl(null, stub.url('/blob'))).toBe('text/plain; charset=utf-8');
      });
    } finally {
      await stub.close();
    }
  });

  it('spills large payloads to disk and removes them when the request ends', async () => {
    await withDiskCache(0, 64, async () => {
      const req = {} as Request;
      const source = newBase64FileSource(encodeStdBase64(pngBytes(64, 32)), 'image/png');
      const before = getDiskCacheStats();
      const cached = await loadFileSource(req, source);
      expect(cached.isDiskCache()).toBe(true);
      expect(cached.imageConfig).toEqual({ width: 64, height: 32, format: 'png' });
      expect(getDiskCacheStats().activeDiskFiles).toBe(before.activeDiskFiles + 1);
      expect(getDiskCacheStats().currentDiskUsageBytes).toBeGreaterThan(before.currentDiskUsageBytes);
      const [file] = cachedFiles();
      expect(file).toBeDefined();

      const res = { once: jest.fn() } as unknown as Response;
      bodyStorageCleanup(req, res, () => undefined);
      const closeHandler = (res.once as jest.Mock).mock.calls[0][1] as () => void;
      closeHandler();

      expect(existsSync(file)).toBe(false);
      expect(getDiskCacheStats().activeDiskFiles).toBe(before.activeDiskFiles);
      await expect(cached.getBase64Data()).rejects.toThrow('disk cache already closed');
      expect(() => cleanupFileSources(req)).not.toThrow();
    });
  });

  it('keeps serving from memory when the disk cache write fails', async () => {
    await withDiskCache(0, 64, async (cacheRoot) => {
      const blocker = join(cacheRoot, 'not-a-directory');
      writeFileSync(blocker, 'x');
      getPerformanceSetting().diskCachePath = blocker;
      const source = newBase64FileSource(encodeStdBase64(Buffer.from('payload'.repeat(200))), 'text/plain');
      const cached = await loadFileSource(null, source);
      expect(cached.isDiskCache()).toBe(false);
      expect(decodeStdBase64(await cached.getBase64Data()).subarray(0, 7).toString()).toBe('payload');
    });
  });

  it('parses a data URL and honors the provided mime type', async () => {
    const body = jpegBytes(1024, 768);
    const dataUrl = `data:image/jpeg;base64,${encodeStdBase64(body)}`;
    const fromPrefix = await loadFileSource(null, newBase64FileSource(dataUrl, ''));
    expect(fromPrefix.mimeType).toBe('image/jpeg');
    expect(fromPrefix.imageConfig).toEqual({ width: 1024, height: 768, format: 'jpeg' });

    // An explicit type wins over the prefix, as.
    const provided = await loadFileSource(null, newBase64FileSource(dataUrl, 'image/png'));
    expect(provided.mimeType).toBe('image/png');

    // A payload no image decoder accepts keeps the type it was given.
    const plain = await loadFileSource(null, newBase64FileSource(encodeStdBase64(Buffer.from('just text')), 'text/plain'));
    expect(plain.mimeType).toBe('text/plain');
    expect(plain.imageConfig).toBeNull();

    await expect(loadFileSource(null, newBase64FileSource('aGVs bG8=', 'text/plain'))).rejects.toThrow('illegal base64 data at input byte 4');
    await expect(loadFileSource(null, null)).rejects.toThrow('file source is nil');
  });

  it('exposes base64 and image config through the public helpers', async () => {
    const source: FileSource = newBase64FileSource(`data:image/gif;base64,${encodeStdBase64(gifBytes(16, 8))}`, '');
    expect(await getBase64Data(null, source)).toEqual({ base64Data: encodeStdBase64(gifBytes(16, 8)), mimeType: 'image/gif' });
    expect(await getImageConfig(null, source)).toEqual({ config: { width: 16, height: 8, format: 'gif' }, format: 'gif' });
    expect(await getMimeType(null, source)).toBe('image/gif');
  });
});

function cachedFiles(): string[] {
  const dir = getDiskCacheDir();
  return readdirSync(dir).map((name) => join(dir, name));
}

describe('mime and image detection', () => {
  it('follows the smart detection order header, filename, URL, content, image', () => {
    const fake = (headers: Record<string, string>) => ({ headers } as unknown as IncomingMessage);
    expect(smartDetectMimeType(fake({ 'content-type': 'image/jpeg; quality=1' }), 'x.bin', Buffer.alloc(0))).toBe('image/jpeg');
    expect(smartDetectMimeType(fake({ 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="P.PNG"' }), 'x.bin', Buffer.alloc(0))).toBe('image/png');
    expect(smartDetectMimeType(fake({ 'content-type': 'application/octet-stream' }), 'https://cdn.example.com/v.MP4?t=1', Buffer.alloc(0))).toBe('video/mp4');
    expect(smartDetectMimeType(fake({ 'content-type': 'application/octet-stream' }), 'x.bin', pngBytes(1, 1))).toBe('image/png');
    expect(smartDetectMimeType(fake({ 'content-type': 'application/octet-stream' }), 'x.bin', Buffer.from('%PDF-1.4'))).toBe('application/pdf');
    expect(smartDetectMimeType(fake({ 'content-type': 'application/octet-stream' }), 'x.bin', Buffer.alloc(64, 0x01))).toBe('application/octet-stream');
    expect(smartDetectMimeType(fake({}), 'x.bin', heifBytes(2, 2))).toBe('image/heic');
    expect(mimeTypeFromContentDisposition('attachment; filename="photo.jpg"')).toBe('image/jpeg');
    expect(mimeTypeFromContentDisposition('attachment; filename="noext"')).toBe('');
    expect(mimeTypeFromContentDisposition('inline')).toBe('');
    expect(getMimeTypeByExtension('JPG')).toBe('image/jpeg');
    expect(getMimeTypeByExtension('heic')).toBe('image/heic');
    expect(getMimeTypeByExtension('zzz')).toBe('application/octet-stream');
    expect([detectFileType('image/png'), detectFileType('audio/wav'), detectFileType('video/mp4'), detectFileType('application/pdf')]).toEqual([
      FileType.Image,
      FileType.Audio,
      FileType.Video,
      FileType.File,
    ]);
  });

  it('reads dimensions from image headers and rejects what is not one', () => {
    expect(decodeImageConfig(pngBytes(4096, 2160))).toEqual({ config: { width: 4096, height: 2160, format: 'png' }, format: 'png' });
    expect(decodeImageConfig(webpBytes(300, 200))).toEqual({ config: { width: 300, height: 200, format: 'webp' }, format: 'webp' });
    expect(decodeImageConfig(heifBytes(800, 600))).toEqual({ config: { width: 800, height: 600, format: 'heic' }, format: 'heic' });
    expect(detectHeif(heifBytes(1, 1))).toBe('image/heic');
    expect(detectHeif(Buffer.concat([Buffer.alloc(4), Buffer.from('ftyp', 'latin1'), Buffer.from('mif1', 'latin1')]))).toBe('image/heif');
    expect(detectHeif(Buffer.alloc(16))).toBe('');
    // A JPEG magic prefix with no segment is not a decodable image.
    expect(() => decodeImageConfig(Buffer.from([0xff, 0xd8]))).toThrow('failed to decode image config: unsupported format');
    expect(() => decodeImageConfig(Buffer.alloc(64, 0x8f))).toThrow('failed to decode image config: unsupported format');
  });

  it('matches the original implementation content-sniffing table', () => {
    const cases: [Buffer, string][] = [
      [pngBytes(1, 1), 'image/png'],
      [gifBytes(1, 1), 'image/gif'],
      [Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(508)]) , 'image/jpeg'],
      [webpBytes(320, 240), 'image/webp'],
      [Buffer.from('<!DOCTYPE html><html>'), 'text/html; charset=utf-8'],
      [Buffer.from('<?xml version="1.0"?>'), 'text/xml; charset=utf-8'],
      [Buffer.from('%PDF-1.7'), 'application/pdf'],
      [Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]), 'audio/mpeg'],
      [Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from('ftypmp42', 'latin1'), Buffer.alloc(504)]), 'video/mp4'],
      [Buffer.from([0x1f, 0x8b, 0x08, 0x00]), 'application/x-gzip'],
      [Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'application/zip'],
      [Buffer.from('name,value\n1,2\n'), 'text/plain; charset=utf-8'],
      // A forbidden control byte is what makes the original implementation give up on text.
      [Buffer.concat([Buffer.alloc(1, 0x01), Buffer.alloc(511, 0x41)]), 'application/octet-stream'],
    ];
    for (const [data, want] of cases) {
      expect(detectContentType(data)).toBe(want);
    }
  });

  it('decodes StdEncoding base64 including its newline tolerance', () => {
    expect(encodeStdBase64(Buffer.from([0, 1, 2, 253, 254, 255]))).toBe('AAEC/f7/');
    expect(decodeStdBase64('AAEC/f7/').toString('hex')).toBe('000102fdfeff');
    expect(decodeStdBase64('aGVs\nbG8=\r\n').toString()).toBe('hello');
    expect(decodeStdBase64('').length).toBe(0);
    // The original implementation reports the start of the broken quantum: an illegal byte at si-1, a
    // truncated quantum at si-j (decodeQuantum in encoding/base64).
    for (const [value, byte] of [['=', 0], ['!!', 0], ['a', 0], ['QQ', 0], ['aGVs bG8=', 4]] as [string, number][]) {
      expect(() => decodeStdBase64(value)).toThrow(`illegal base64 data at input byte ${byte}`);
    }
  });
});
