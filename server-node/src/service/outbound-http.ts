import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

export interface OutboundResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface OutboundRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
}

const BLOCKED_V4: Array<[number, number]> = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8],
  [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24],
  [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24], [0xcb007100, 24],
  [0xe0000000, 4], [0xf0000000, 4], [0xffffffff, 32],
];

const BLOCKED_V6: Array<[bigint, number]> = [
  [0n, 128], [1n, 128], [0xffffn << 112n, 96], [0x64ff9bn << 96n, 96],
  [0x100n << 120n, 64], [0x2001n << 112n, 23], [0x20010db8n << 96n, 32],
  [0xfc00n << 112n, 7], [0xfe80n << 112n, 10], [0xff00n << 120n, 8],
];

function ipv4Number(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function ipv6Words(address: string): bigint[] | null {
  const zone = address.indexOf('%');
  const raw = zone < 0 ? address : address.slice(0, zone);
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 1 || halves[1] === '' ? [] : halves[1].split(':');
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (parts.length !== 8 || (halves.length === 1 && missing !== 0)) return null;
  let dottedIndex = -1;
  const words: bigint[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part.includes('.')) {
      if (dottedIndex >= 0) return null;
      const value = ipv4Number(part);
      if (value === null) return null;
      dottedIndex = index;
      words.push(BigInt(value >>> 16), BigInt(value & 0xffff));
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    words.push(BigInt(Number.parseInt(part, 16)));
  }
  if (dottedIndex >= 0) {
    if (words.length !== 8) return null;
    if (dottedIndex === 0) return [0n, 0n, ...words];
    return words;
  }
  return words;
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    if (value === null) return true;
    return BLOCKED_V4.some(([base, prefix]) => {
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      return (value & mask) === (base & mask);
    });
  }
  if (family !== 6) return true;
  const words = ipv6Words(address);
  if (words === null) return true;
  if (words.slice(0, 5).every((word) => word === 0n) && words[5] === 0xffffn) {
    // The last two words carry the embedded IPv4 address; they are 16-bit values,
    // so they fit a `number` and can use the 32-bit path's bit operators.
    const high = Number(words[6]);
    const low = Number(words[7]);
    return isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  if (words.slice(0, 6).every((word) => word === 0n)) return true;
  let value = 0n;
  for (const word of words) value = (value << 16n) | word;
  return BLOCKED_V6.some(([base, prefix]) => {
    const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
    return (value & mask) === (base & mask);
  });
}

export async function pinnedAddressLookup(url: URL, allowPrivate = false): Promise<LookupFunction> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = isIP(hostname);
  let addresses: LookupAddress[];
  if (literalFamily !== 0) {
    if (!allowPrivate && isPrivateAddress(hostname)) throw new Error('private IP address not allowed');
    addresses = [{ address: hostname, family: literalFamily }];
  } else {
    addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
      dnsLookup(hostname, { all: true }, (error, records) => error ? reject(error) : resolve(records));
    });
  }
  if (addresses.length === 0 || !allowPrivate && addresses.some((record) => isPrivateAddress(record.address))) {
    throw new Error(`resolved IP address not allowed for ${hostname}`);
  }
  return (_hostname, options, callback) => {
    const family = typeof options === 'number' ? options : options.family;
    const candidates = addresses.filter((entry) => family === undefined || family === 0 || entry.family === family);
    if (candidates.length === 0) {
      callback(new Error('public address lookup returned no usable addresses'), '', 0);
      return;
    }
    if (typeof options !== 'number' && options.all === true) callback(null, candidates);
    else callback(null, candidates[0].address, candidates[0].family);
  };
}

export function publicAddressLookup(url: URL): Promise<LookupFunction> {
  return pinnedAddressLookup(url);
}

function networkTarget(rawUrl: string): { url: URL; port: number; secure: boolean } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('invalid URL format');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol');
  if (url.username !== '' || url.password !== '') throw new Error('URL credentials are not allowed');
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname === '') throw new Error('URL host is missing');
  if (isIP(hostname) !== 0 && isPrivateAddress(hostname)) throw new Error('private IP address not allowed');
  return { url, port, secure: url.protocol === 'https:' };
}

function protectedLookup(hostname: string): LookupFunction {
  return (_hostname, _options, callback) => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }
      if (addresses.length === 0 || addresses.some((record) => isPrivateAddress(record.address))) {
        callback(new Error(`resolved IP address not allowed for ${hostname}`), []);
        return;
      }
      callback(null, addresses);
    });
  };
}

function sendOnce(request: OutboundRequest, target: { url: URL; port: number; secure: boolean }): Promise<OutboundResponse> {
  return new Promise((resolve, reject) => {
    const transport = target.secure ? httpsRequest : httpRequest;
    const outgoing = transport(target.url, {
      method: request.method,
      headers: request.headers,
      lookup: protectedLookup(target.url.hostname.replace(/^\[|\]$/g, '')),
      timeout: request.timeoutMs ?? 10_000,
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          response.destroy(new Error('notification response too large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
      response.on('error', reject);
    });
    outgoing.setTimeout(request.timeoutMs ?? 10_000, () => outgoing.destroy(new Error('notification request timed out')));
    outgoing.on('error', reject);
    if (request.body !== undefined) outgoing.end(request.body);
    else outgoing.end();
  });
}

export async function protectedFetch(request: OutboundRequest): Promise<OutboundResponse> {
  let current = request;
  for (let redirects = 0; redirects <= 10; redirects += 1) {
    const target = networkTarget(current.url);
    const response = await sendOnce(current, target);
    const location = response.headers['location'];
    if (![301, 302, 303, 307, 308].includes(response.status) || typeof location !== 'string') return response;
    if (redirects === 10) throw new Error('stopped after 10 redirects');
    const nextUrl = new URL(location, target.url);
    const method = response.status === 303 || ((response.status === 301 || response.status === 302) && current.method === 'POST')
      ? 'GET'
      : current.method;
    current = { ...current, method, url: nextUrl.toString(), body: method === 'GET' ? undefined : current.body };
    if (nextUrl.origin !== target.url.origin) delete current.headers;
  }
  throw new Error('stopped after 10 redirects');
}
