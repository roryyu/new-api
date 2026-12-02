'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');
const crypto = require('node:crypto');

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const fetchState = { remaining: 0 };
let job = null;

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function stringValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'symbol') throw new TypeError('cannot convert a Symbol value to a string');
  return String(value);
}

const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const sharedArrayBufferByteLength = Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get;

function isBufferSource(value) {
  if (value === null || typeof value !== 'object') return false;
  try { arrayBufferByteLength.call(value); return true; } catch {}
  try { sharedArrayBufferByteLength.call(value); return true; } catch {}
  return ArrayBuffer.isView(value);
}

function signingInput(value, name) {
  let bytes;
  if (isBufferSource(value)) bytes = new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength);
  else bytes = Buffer.from(stringValue(value), 'utf8');
  if (bytes.byteLength > 64 * 1024 * 1024) throw new RangeError(`utils.${name} input exceeds 64 MiB`);
  return Buffer.from(bytes);
}

function digestEncoding(value, name, fallback) {
  const encoding = value === undefined ? fallback : stringValue(value);
  if (!['hex', 'base64', 'base64url', 'bytes'].includes(encoding)) {
    throw new TypeError(`utils.${name} encoding must be hex, base64, base64url or bytes`);
  }
  return encoding;
}

function encodeDigest(bytes, encoding) {
  if (encoding === 'bytes') return Uint8Array.from(bytes).buffer;
  if (encoding === 'base64') return Buffer.from(bytes).toString('base64');
  if (encoding === 'base64url') return Buffer.from(bytes).toString('base64url');
  return Buffer.from(bytes).toString('hex');
}

function sha256(value, encoding) {
  return encodeDigest(crypto.createHash('sha256').update(signingInput(value, 'sha256')).digest(), digestEncoding(encoding, 'sha256', 'hex'));
}

function hmacSHA256(message, key, encoding) {
  return encodeDigest(
    crypto.createHmac('sha256', signingInput(key, 'hmacSHA256')).update(signingInput(message, 'hmacSHA256')).digest(),
    digestEncoding(encoding, 'hmacSHA256', 'hex'),
  );
}

function signRS256(data, privateKeyPem, encoding) {
  const input = signingInput(data, 'signRS256');
  const pem = stringValue(privateKeyPem);
  if (Buffer.byteLength(pem) > 16 * 1024) throw new RangeError('utils.signRS256 private key PEM exceeds 16 KiB');
  const block = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(pem);
  if (block === null) throw new TypeError('utils.signRS256 private key is not PEM text');
  if (block[1] !== 'PRIVATE KEY' && block[1] !== 'RSA PRIVATE KEY') {
    throw new TypeError('utils.signRS256 requires a PRIVATE KEY or RSA PRIVATE KEY PEM block');
  }
  let key;
  try {
    key = crypto.createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') throw new Error('not RSA');
  } catch {
    throw new TypeError('utils.signRS256 private key is not a valid RSA private key');
  }
  try {
    return encodeDigest(crypto.sign('RSA-SHA256', input, key), digestEncoding(encoding, 'signRS256', 'base64url'));
  } catch {
    throw new TypeError('utils.signRS256 cannot sign with this RSA private key');
  }
}

let realmObjectPrototype;

function isJSONObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype || prototype === realmObjectPrototype;
}

function plainJSON(value, ancestors = new WeakSet(), arrayItem = false) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('plugin result contains a non-finite number');
    return value;
  }
  if (value === undefined) return arrayItem ? null : undefined;
  if (typeof value !== 'object') throw new TypeError('plugin result contains a non-JSON value');
  if (ancestors.has(value)) throw new TypeError('plugin result contains a cyclic value');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const result = new Array(value.length);
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) throw new TypeError('plugin result contains a sparse array');
        result[index] = plainJSON(value[index], ancestors, true);
      }
      return result;
    }
    if (!isJSONObject(value)) throw new TypeError('plugin result contains a non-plain object');
    const result = Object.create(null);
    for (const key of Object.keys(value)) {
      const member = plainJSON(value[key], ancestors);
      if (member !== undefined) result[key] = member;
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function sortedJSON(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortedJSON);
  const result = Object.create(null);
  for (const key of Object.keys(value).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))) {
    result[key] = sortedJSON(value[key]);
  }
  return result;
}

function goJSONStringify(value) {
  const normalized = plainJSON(value);
  const encode = (member) => {
    if (typeof member === 'number') return Object.is(member, -0) ? '-0' : String(member);
    if (member === null || typeof member !== 'object') {
      return JSON.stringify(member).replace(/[<>&\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
    }
    if (Array.isArray(member)) return `[${member.map(encode).join(',')}]`;
    const keys = Object.keys(member).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    return `{${keys.map((key) => `${encode(key)}:${encode(member[key])}`).join(',')}}`;
  };
  return encode(normalized);
}

function queryEscapeBytes(bytes) {
  let result = '';
  for (const byte of bytes) {
    const character = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(character)) result += character;
    else if (character === ' ') result += '+';
    else result += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return result;
}

function decodeURLBytes(value, plusAsSpace) {
  const bytes = [];
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '%') {
      if (!/^[0-9A-Fa-f]{2}$/.test(value.slice(index + 1, index + 3))) throw new Error('invalid URL escape');
      bytes.push(Number.parseInt(value.slice(index + 1, index + 3), 16));
      index += 2;
    } else if (plusAsSpace && character === '+') bytes.push(32);
    else {
      const encoded = Buffer.from(character, 'utf8');
      for (const byte of encoded) bytes.push(byte);
    }
  }
  return bytes;
}

function binaryString(bytes) {
  let result = '';
  for (const byte of bytes) result += String.fromCharCode(byte);
  return result;
}

function validOptionalPort(port) {
  if (port === '') return true;
  if (!port.startsWith(':')) return false;
  for (const character of port.slice(1)) {
    if (character < '0' || character > '9') return false;
  }
  return true;
}

function parseGoUserInfo(userInfo) {
  for (let index = 0; index < userInfo.length; index += 1) {
    const character = userInfo[index];
    if (character === '%') {
      if (!/^[0-9A-Fa-f]{2}$/.test(userInfo.slice(index + 1, index + 3))) throw new Error('invalid Volcengine signing URL');
      index += 2;
    } else if (!/[A-Za-z0-9\-._~!$&'()*+,;=:]/.test(character) && character.charCodeAt(0) < 0x80) {
      throw new Error('invalid Volcengine signing URL');
    }
  }
}

function parseGoHost(host) {
  if (host === '') throw new Error('invalid Volcengine signing URL');
  if (host.startsWith('[')) {
    const closingBracket = host.lastIndexOf(']');
    if (closingBracket < 0 || !validOptionalPort(host.slice(closingBracket + 1))) throw new Error('invalid Volcengine signing URL');
  } else {
    const colon = host.lastIndexOf(':');
    if (colon >= 0 && !validOptionalPort(host.slice(colon))) throw new Error('invalid Volcengine signing URL');
  }
  if (host.includes(' ') || host.includes('\\')) throw new Error('invalid Volcengine signing URL');
  const bytes = [];
  for (let index = 0; index < host.length; index += 1) {
    if (host[index] !== '%') {
      bytes.push(...Buffer.from(host[index], 'utf8'));
      continue;
    }
    if (!/^[0-9A-Fa-f]{2}$/.test(host.slice(index + 1, index + 3))) throw new Error('invalid Volcengine signing URL');
    const byte = Number.parseInt(host.slice(index + 1, index + 3), 16);
    if (byte < 0x80 && byte !== 0x25) throw new Error('invalid Volcengine signing URL');
    bytes.push(byte);
    index += 2;
  }
  return Buffer.from(bytes).toString('utf8');
}

function goURL(rawURL) {
  if (/[\u0000-\u001f\u007f]/.test(rawURL)) throw new Error('invalid Volcengine signing URL');
  const fragment = rawURL.indexOf('#');
  const withoutFragment = fragment < 0 ? rawURL : rawURL.slice(0, fragment);
  if (fragment >= 0) decodeURLBytes(withoutFragment.slice(fragment + 1), false);
  const question = withoutFragment.indexOf('?');
  const beforeQuery = question < 0 ? withoutFragment : withoutFragment.slice(0, question);
  const rawQuery = question < 0 ? '' : withoutFragment.slice(question + 1);
  let rest = beforeQuery;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rest)) rest = rest.slice(rest.indexOf(':') + 1);
  let host = '';
  let rawPath = '';
  if (rest.startsWith('//')) {
    const authorityEnd = rest.indexOf('/', 2);
    const authority = authorityEnd < 0 ? rest.slice(2) : rest.slice(2, authorityEnd);
    rawPath = authorityEnd < 0 ? '' : rest.slice(authorityEnd);
    const at = authority.lastIndexOf('@');
    if (at >= 0) parseGoUserInfo(authority.slice(0, at));
    host = parseGoHost(at < 0 ? authority : authority.slice(at + 1));
  }
  if (host === '') throw new Error('invalid Volcengine signing URL');
  let escapedPath;
  if (/^[A-Za-z0-9\-._~!$&'()*+,;=:@/%]*$/.test(rawPath)) {
    try {
      decodeURLBytes(rawPath, false);
      escapedPath = rawPath;
    } catch { escapedPath = ''; }
  }
  if (!escapedPath) {
    const pathBytes = decodeURLBytes(rawPath, false);
    escapedPath = queryEscapeBytes(pathBytes).replace(/\+/g, '%20').replace(/%2F/gi, '/').replace(/%24/gi, '$').replace(/%26/gi, '&').replace(/%2B/gi, '+').replace(/%2C/gi, ',').replace(/%3A/gi, ':').replace(/%3B/gi, ';').replace(/%3D/gi, '=').replace(/%40/gi, '@');
  }
  const query = new Map();
  if (rawQuery !== '') {
    for (const part of rawQuery.split('&')) {
      if (part.includes(';')) continue;
      const equals = part.indexOf('=');
      const rawKey = equals < 0 ? part : part.slice(0, equals);
      const rawValue = equals < 0 ? '' : part.slice(equals + 1);
      let key;
      let value;
      try {
        key = binaryString(decodeURLBytes(rawKey, true));
        value = binaryString(decodeURLBytes(rawValue, true));
      } catch { continue; }
      const values = query.get(key) ?? [];
      values.push(value);
      query.set(key, values);
    }
  }
  const compareBytes = (left, right) => Buffer.compare(Buffer.from(left, 'latin1'), Buffer.from(right, 'latin1'));
  const canonicalQuery = [...query.keys()].sort(compareBytes).flatMap((key) => query.get(key).sort(compareBytes).map((value) => `${queryEscapeBytes(Buffer.from(key, 'latin1'))}=${queryEscapeBytes(Buffer.from(value, 'latin1'))}`)).join('&');
  return {host, path: escapedPath || '/', query: canonicalQuery};
}

function goTimestamp(seconds) {
  const value = BigInt(Math.trunc(seconds));
  let remainder = value % 86400n;
  if (remainder < 0n) remainder += 86400n;
  const days = (value - remainder) / 86400n;
  let z = days + 719468n;
  const era = (z >= 0n ? z : z - 146096n) / 146097n;
  const dayOfEra = z - era * 146097n;
  const yearOfEra = (dayOfEra - dayOfEra / 1460n + dayOfEra / 36524n - dayOfEra / 146096n) / 365n;
  let year = yearOfEra + era * 400n;
  const dayOfYear = dayOfEra - (365n * yearOfEra + yearOfEra / 4n - yearOfEra / 100n);
  const monthPrime = (5n * dayOfYear + 2n) / 153n;
  const day = dayOfYear - (153n * monthPrime + 2n) / 5n + 1n;
  const month = monthPrime + (monthPrime < 10n ? 3n : -9n);
  if (month <= 2n) year += 1n;
  const hour = remainder / 3600n;
  const minute = (remainder % 3600n) / 60n;
  const second = remainder % 60n;
  const pad = (number, width = 2) => String(number).padStart(width, '0');
  const yearText = year < 0n ? `-${pad(-year, 4)}` : pad(year, 4);
  const xDate = `${yearText}${pad(month)}${pad(day)}T${pad(hour)}${pad(minute)}${pad(second)}Z`;
  return {xDate, shortDate: xDate.slice(0, xDate.indexOf('T'))};
}

function callHost(type, payload) {
  const { control, result } = job;
  const encoded = textEncoder.encode(goJSONStringify(payload));
  if (encoded.length >= result.length) throw new Error('plugin host utility request exceeds size limit');
  result.fill(0, 0, result.length);
  result.set(encoded);
  Atomics.store(control, 2, encoded.length);
  Atomics.store(control, 1, 0);
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 0);
  parentPort.postMessage({ type });
  if (Atomics.wait(control, 0, 1) !== 'ok') throw new Error('plugin host utility interrupted');
  const size = Atomics.load(control, 2);
  if (size === 0) throw new Error('plugin host utility failed');
  const response = JSON.parse(textDecoder.decode(result.subarray(0, size)));
  if (response.error) throw new Error(response.error);
  return response;
}

function jwtSignHS256(claims, secret) {
  if (claims !== null && claims !== undefined && (typeof claims !== 'object' || Array.isArray(claims))) {
    throw new TypeError('jwtSignHS256 claims must be an object');
  }
  const header = base64url('{"alg":"HS256","typ":"JWT"}');
  const body = base64url(goJSONStringify(claims ?? {}));
  return `${header}.${body}.${base64url(crypto.createHmac('sha256', stringValue(secret)).update(`${header}.${body}`).digest())}`;
}

function volcSignV4(input) {
  if (input !== null && typeof input !== 'object') throw new TypeError('volcSignV4 request must be an object');
  const request = input ?? {};
  let parsed;
  try { parsed = goURL(stringValue(request.URL)); } catch { throw new Error('invalid Volcengine signing URL'); }
  const method = stringValue(request.Method);
  const accessKey = stringValue(request.AccessKey);
  const secretKey = stringValue(request.SecretKey);
  const region = stringValue(request.Region) || 'cn-north-1';
  const service = stringValue(request.Service) || 'cv';
  const suppliedTimestamp = Number(request.Timestamp ?? 0);
  const timestamp = Number.isFinite(suppliedTimestamp) && suppliedTimestamp !== 0 ? suppliedTimestamp : Date.now() / 1000;
  const {xDate, shortDate} = goTimestamp(timestamp);
  const bodyHash = crypto.createHash('sha256').update(stringValue(request.Body), 'utf8').digest('hex');
  const headers = Object.create(null);
  const suppliedHeaders = request.Headers;
  if (suppliedHeaders !== null && typeof suppliedHeaders === 'object') {
    for (const name of Object.keys(suppliedHeaders)) headers[name.toLowerCase()] = stringValue(suppliedHeaders[name]).trim();
  }
  headers.host = parsed.host;
  headers['x-date'] = xDate;
  headers['x-content-sha256'] = bodyHash;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method.toUpperCase(), parsed.path, parsed.query, canonicalHeaders, signedHeaders, bodyHash].join('\n');
  const scope = `${shortDate}/${region}/${service}/request`;
  const canonicalHash = crypto.createHash('sha256').update(canonicalRequest).digest('hex');
  const stringToSign = ['HMAC-SHA256', xDate, scope, canonicalHash].join('\n');
  const sign = (key, value) => crypto.createHmac('sha256', key).update(value).digest();
  const signingKey = sign(sign(sign(sign(secretKey, shortDate), region), service), 'request');
  const signature = sign(signingKey, stringToSign).toString('hex');
  return {
    Authorization: `HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'X-Date': xDate,
    'X-Content-Sha256': bodyHash,
  };
}

function validateJSONClone(root) {
  let remainingBytes = 1024 * 1024;
  let remainingNodes = 32768;
  const ancestors = new WeakSet();
  function spend(bytes) {
    if (bytes > remainingBytes) throw new Error('json.clone: JSON value exceeds size limit');
    remainingBytes -= bytes;
  }
  function visit(value, depth) {
    if (depth > 32) throw new Error('json.clone: JSON value exceeds depth limit');
    if (remainingNodes <= 0) throw new Error('json.clone: JSON value exceeds node limit');
    remainingNodes -= 1;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      spend(Buffer.byteLength(JSON.stringify(value)));
      return;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('json.clone: JSON numbers must be finite');
      spend(Buffer.byteLength(JSON.stringify(value)));
      return;
    }
    if (typeof value !== 'object') throw new Error('json.clone: value must contain only JSON objects, arrays and scalars');
    if (ancestors.has(value)) throw new Error('json.clone: cyclic value is not JSON');
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        spend(2 + Math.max(0, value.length - 1));
        if (value.length > remainingNodes) throw new Error('json.clone: JSON array exceeds node limit');
        for (let index = 0; index < value.length; index += 1) {
          if (!Object.prototype.hasOwnProperty.call(value, index)) throw new Error('json.clone: sparse arrays are not JSON values');
          visit(value[index], depth + 1);
        }
        return;
      }
      if (!isJSONObject(value)) throw new Error('json.clone accepts only plain objects, arrays and JSON scalars');
      const keys = Object.keys(value);
      if (keys.length > remainingNodes) throw new Error('json.clone: JSON object exceeds node limit');
      spend(2 + Math.max(0, keys.length - 1));
      for (const key of keys) {
        spend(Buffer.byteLength(JSON.stringify(key)) + 1);
        visit(value[key], depth + 1);
      }
    } finally {
      ancestors.delete(value);
    }
  }
  if (root === undefined) throw new Error('json.clone requires a JSON value');
  visit(root, 0);
}

const hostUtils = {
  hasCapability: (name) => job.capabilities.includes(name),
  'json.clone': (value) => { validateJSONClone(value); return null; },
  unixNow: () => Math.floor(Date.now() / 1000),
  uuid: () => crypto.randomUUID(),
  sha256,
  hmacSHA256,
  signRS256,
  jwtSignHS256: (payload, secret) => jwtSignHS256(payload, secret),
  base64: (value) => Buffer.from(stringValue(value), 'utf8').toString('base64'),
  base64URL: (value) => base64url(stringValue(value)),
  base64URLDecode: (value) => {
    const text = stringValue(value);
    if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new TypeError('invalid base64url');
    return Buffer.from(text, 'base64url').toString('utf8');
  },
  volcSignV4,
  attachments: () => {
    if (job.mediaEnabled !== true) throw new Error('utils.attachments is available in request processing hooks only');
    return callHost('attachments', {});
  },
  media: (ref) => {
    if (job.mediaEnabled !== true) throw new Error('utils.media is available in request processing hooks only');
    return callHost('media', {ref: stringValue(ref)});
  },
  mediaText: (ref, options) => {
    if (job.mediaEnabled !== true) throw new Error('utils.mediaText is available in request processing hooks only');
    if (options !== null && options !== undefined && (typeof options !== 'object' || Array.isArray(options))) throw new TypeError('utils.mediaText options must be an object');
    const maxChars = options?.maxChars === undefined ? 128 * 1024 : Number(options.maxChars);
    if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 128 * 1024) throw new RangeError('utils.mediaText maxChars must be between 1 and 131072');
    return callHost('mediaText', {ref: stringValue(ref), maxChars});
  },
  keywords: (field, text, options) => {
    if (!Array.isArray(job.keywordFields) || job.keywordFields.length === 0) throw new Error('utils.keywords is available in request processing hooks only');
    if (typeof field !== 'string') throw new TypeError('utils.keywords field must be a string');
    if (!job.keywordFields.includes(field)) throw new TypeError(`utils.keywords: ${JSON.stringify(field)} is not a keywords field of the instance config`);
    if (typeof text !== 'string') throw new TypeError('utils.keywords text must be a string');
    let caseSensitive = false;
    if (options !== null && options !== undefined) {
      if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('utils.keywords options must be an object');
      if (options.caseSensitive !== undefined && typeof options.caseSensitive !== 'boolean') throw new TypeError('utils.keywords caseSensitive must be a boolean');
      caseSensitive = options.caseSensitive === true;
    }
    return callHost('keywords', { field, text, caseSensitive });
  },
  paramOverride: (body, override) => {
    if (job.paramOverrideEnabled !== true) throw new Error(`utils.paramOverride is not available in ${job.hook}`);
    for (const [name, value] of [['body', body], ['override', override]]) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`utils.paramOverride ${name} must be an object`);
    }
    return callHost('paramOverride', { body, override });
  },
  fetch: (input) => {
    if (job.allowFetch === false) throw new Error('utils.fetch is not available for this hook');
    if (fetchState.remaining <= 0) throw new Error('utils.fetch allows at most 4 requests per hook call');
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('utils.fetch request must be an object');
    const request = {url: '', method: 'GET', headers: {}, responseType: 'json'};
    for (const [name, value] of Object.entries(input)) {
      if (name === 'url') {
        if (typeof value !== 'string') throw new TypeError('utils.fetch url must be a string');
        request.url = value;
      } else if (name === 'method') {
        if (value === null) continue;
        if (typeof value !== 'string') throw new TypeError('utils.fetch method must be a string');
        request.method = value.trim().toUpperCase() || 'GET';
      } else if (name === 'headers') {
        if (value === null) continue;
        if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('utils.fetch headers must be an object');
        for (const [header, text] of Object.entries(value)) {
          if (typeof text !== 'string') throw new TypeError(`utils.fetch header ${header} must be a string`);
          request.headers[header.trim()] = text;
        }
      } else if (name === 'responseType') {
        if (value === null) continue;
        if (value !== 'json' && value !== 'bytes') throw new TypeError('utils.fetch responseType must be "json" or "bytes"');
        request.responseType = value;
      } else if (name === 'body') {
        if (!job.fetchBodyHooks.has(job.hook)) throw new TypeError(`utils.fetch request has unsupported member ${name}`);
        if (value === null) continue;
        if (typeof value !== 'string') throw new TypeError('utils.fetch body must be a string');
        request.body = value;
      } else throw new TypeError(`utils.fetch request has unsupported member ${name}`);
    }
    if (!['GET', 'HEAD', 'POST'].includes(request.method) || (request.method === 'POST' && !job.fetchBodyHooks.has(job.hook))) throw new TypeError('utils.fetch supports only the methods allowed for this hook');
    if (request.method !== 'POST' && request.body !== undefined) throw new TypeError('utils.fetch body requires method POST');
    if (Buffer.byteLength(request.url) > 64 * 1024 || Buffer.byteLength(request.body ?? '') > 1024 * 1024) throw new TypeError('utils.fetch request exceeds size limit');
    fetchState.remaining -= 1;
    const { control, result } = job;
    const payload = textEncoder.encode(goJSONStringify(request));
    if (payload.length >= result.length) throw new TypeError('utils.fetch request exceeds size limit');
    result.fill(0, 0, result.length);
    result.set(payload);
    Atomics.store(control, 2, payload.length);
    Atomics.store(control, 0, 1);
    Atomics.notify(control, 0);
    parentPort.postMessage({ type: 'fetch' });
    if (Atomics.wait(control, 0, 1) !== 'ok') throw new Error('plugin fetch interrupted');
    const size = Atomics.load(control, 2);
    if (size === 0) throw new Error('utils.fetch request failed');
    const response = JSON.parse(textDecoder.decode(result.subarray(0, size)));
    if (response.error) throw new Error(response.error);
    if (request.responseType === 'bytes') {
      const bytes = Uint8Array.from(Buffer.from(response.body, 'base64'));
      return {status: response.status, headers: response.headers, body: bytes.buffer};
    }
    return response;
  },
};

const context = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});
for (const name of ['JSON', 'Math', 'Date', 'ArrayBuffer', 'Uint8Array', 'Object', 'Function', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'RegExp', 'Error', 'TypeError', 'RangeError', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Proxy', 'Reflect', 'BigInt', 'Intl']) {
  Object.defineProperty(context, name, { value: vm.runInContext(name, context), writable: true, enumerable: false, configurable: false });
}
context.globalThis = vm.runInContext('this', context);
realmObjectPrototype = vm.runInContext('Object.prototype', context);
const parseJSON = vm.runInContext('JSON.parse', context);
const stringifyJSON = vm.runInContext('JSON.stringify', context);

const cloneJSON = vm.runInContext(`(function clone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clone);
  const result = {};
  for (const key of Object.keys(value)) Object.defineProperty(result, key, {value: clone(value[key]), writable: true, enumerable: true, configurable: true});
  return result;
})`, context);

const installFacades = vm.runInContext(`(function (target, host, clone) {
  for (const name of Object.keys(host)) {
    Object.defineProperty(target, name, {
      value: function (...args) {
        try {
          const value = host[name](...args);
          if (name === 'json.clone') return clone(args[0]);
          return value;
        } catch (error) {
          const wrapped = new Error(error && error.message ? String(error.message) : String(error));
          wrapped.name = error && error.name ? String(error.name) : 'Error';
          throw wrapped;
        }
      },
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }
})`, context);
context.utils = vm.runInContext('Object.create(null)', context);
installFacades(context.utils, hostUtils, cloneJSON);

const installGlobals = vm.runInContext(`(function (URL, URLSearchParams, TextDecoder, setter) {
  const urls = new WeakMap();
  const params = new WeakMap();
  const decoders = new WeakMap();
  class SafeURLSearchParams {
    constructor(init) { try { params.set(this, new URLSearchParams(init)); } catch (error) { throw new Error(error.message); } }
    append(name, value) { params.get(this).append(name, value); }
    delete(name) { params.get(this).delete(name); }
    get(name) { return params.get(this).get(name); }
    getAll(name) { return Array.from(params.get(this).getAll(name)); }
    has(name) { return params.get(this).has(name); }
    set(name, value) { params.get(this).set(name, value); }
    sort() { params.get(this).sort(); }
    toString() { return params.get(this).toString(); }
    forEach(callback, thisArg) { params.get(this).forEach(callback, thisArg); }
    *entries() { for (const [key, value] of params.get(this).entries()) yield [key, value]; }
    *keys() { yield* params.get(this).keys(); }
    *values() { yield* params.get(this).values(); }
    [Symbol.iterator]() { return this.entries(); }
    get size() { return [...params.get(this)].length; }
  }
  class SafeURL {
    constructor(input, base) { try { urls.set(this, new URL(input, base)); } catch (error) { throw new Error(error.message); } }
    get href() { return urls.get(this).href; }
    get origin() { return urls.get(this).origin; }
    get protocol() { return urls.get(this).protocol; }
    get username() { return urls.get(this).username; }
    get password() { return urls.get(this).password; }
    get host() { return urls.get(this).host; }
    get hostname() { return urls.get(this).hostname; }
    get port() { return urls.get(this).port; }
    get pathname() { return urls.get(this).pathname; }
    get search() { return urls.get(this).search; }
    get hash() { return urls.get(this).hash; }
    get searchParams() {
      const value = Object.create(SafeURLSearchParams.prototype);
      params.set(value, urls.get(this).searchParams);
      return value;
    }
    toString() { return urls.get(this).toString(); }
    toJSON() { return urls.get(this).toJSON(); }
  }
  class SafeTextEncoder {
    encode(input = '') {
      const bytes = [];
      for (const character of String(input)) {
        let point = character.codePointAt(0);
        if (point <= 0x7f) bytes.push(point);
        else if (point <= 0x7ff) bytes.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
        else if (point <= 0xffff) bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
        else bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 0x3f), 0x80 | (point & 0x3f));
      }
      return new Uint8Array(bytes);
    }
  }
  class SafeTextDecoder {
    constructor(label) { try { decoders.set(this, new TextDecoder(label)); } catch (error) { throw new Error(error.message); } }
    decode(input) { return decoders.get(this).decode(input); }
  }
  Object.defineProperties(globalThis, {
    URL: { value: SafeURL, writable: true, configurable: false },
    URLSearchParams: { value: SafeURLSearchParams, writable: true, configurable: false },
    TextEncoder: { value: SafeTextEncoder, writable: true, configurable: false },
    TextDecoder: { value: SafeTextDecoder, writable: true, configurable: false },
    atob: { value: function (value) { try { return Buffer.from(String(value), 'base64').toString('binary'); } catch (error) { throw new Error(error.message); } }, writable: true, configurable: false },
    btoa: { value: function (value) { try { return Buffer.from(String(value), 'binary').toString('base64'); } catch (error) { throw new Error(error.message); } }, writable: true, configurable: false },
    console: { value: { log() {}, warn() {}, error() {}, info() {}, debug() {} }, writable: true, configurable: false },
    setTimeout: { value: function () { throw new Error('timers are not available in task plugins'); }, writable: true, configurable: false },
    clearTimeout: { value: function () {}, writable: true, configurable: false },
    fetch: { value: function () { throw new Error('use utils.fetch in task plugins'); }, writable: true, configurable: false },
    __plugin_exports: { value: setter, writable: false, configurable: false },
  });
})`, context);
installGlobals(URL, URLSearchParams, TextDecoder, (value) => { context.__exports = value; });

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const script = new vm.Script(workerData.code, { filename: `${workerData.pluginKey}@${workerData.version}.js` });
script.runInContext(context, { timeout: 5000, breakOnSigint: true });
const exportsObject = context.__exports;
const exportTypes = Object.fromEntries(Object.entries(exportsObject ?? {}).map(([name, exported]) => [name, typeof exported]));
for (const container of ['native', 'protocols']) {
  const value = exportsObject?.[container];
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const visit = (object, prefix) => {
      for (const [name, exported] of Object.entries(object)) {
        const path = `${prefix}.${name}`;
        exportTypes[path] = typeof exported;
        if (exported !== null && typeof exported === 'object' && !Array.isArray(exported)) visit(exported, path);
      }
    };
    visit(value, container);
  }
}

function fail(error, status = 3) {
  const message = error instanceof Error ? error.message : String(error);
  parentPort.postMessage({ type: 'done', status, error: message });
  job = null;
}

parentPort.on('message', (next) => {
  if (job !== null) {
    parentPort.postMessage({ type: 'done', status: 3, error: 'plugin worker is already running a hook' });
    return;
  }
  job = next;
  fetchState.remaining = 4;
  Atomics.store(job.control, 0, 1);
  let hook;
  let args;
  try {
    const exports = exportsObject;
    hook = job.hook === '@meta' ? exports?.meta : exports?.[job.hook];
    if (Array.isArray(job.hookPath)) {
      hook = exports;
      for (const segment of job.hookPath) {
        hook = hook !== null && typeof hook === 'object' ? Object.getOwnPropertyDescriptor(hook, segment)?.value : undefined;
      }
    }
    if (!['@meta', '@exports'].includes(job.hook) && typeof hook !== 'function') throw new Error(`plugin hook ${job.hook} is not exported`);
    const decodedArgs = parseJSON(stringifyJSON(job.hookArgs));
    args = deepFreeze(job.preserveJSONOrder ? decodedArgs : sortedJSON(decodedArgs));
  } catch (error) {
    fail(error);
    return;
  }
  parentPort.postMessage({ type: 'started' });
  let value;
  try {
    value = job.hook === '@meta' ? hook : job.hook === '@exports' ? exportTypes : hook(...args);
    if (value !== null && typeof value === 'object' && typeof value.then === 'function') throw new Error('async task plugin hooks are not supported');
  } catch (error) {
    fail(error);
    return;
  }
  let normalized;
  try {
    const result = plainJSON(value) ?? null;
    normalized = job.preserveJSONOrder ? result : sortedJSON(result);
  } catch (error) {
    fail(error, 4);
    return;
  }
  parentPort.postMessage({ type: 'done', status: 0, value: normalized });
  job = null;
});
parentPort.postMessage({ type: 'ready' });
