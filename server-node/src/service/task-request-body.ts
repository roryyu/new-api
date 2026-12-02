import type { Request } from 'express';
import { basename } from 'node:path';
import { loadEnv } from '../config/env';
import { invalidRequest } from '../relay/errors';
import type { TaskUploadFile } from './task-adaptor';

const CREDENTIAL_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'mj-api-secret',
]);

export interface DecodedTaskBody {
  body: Record<string, any>;
  files: TaskUploadFile[];
  fileContents: Record<string, Buffer>;
  form?: TaskMultipartForm;
}

export interface TaskMultipartPart {
  index: number;
  name: string;
  filename: string;
  mimeType: string;
  content: Buffer;
  contentStart: number;
  contentEnd: number;
  readable: boolean;
}

export interface TaskMultipartField {
  part: number;
  name: string;
  value: string;
}

export interface TaskMultipartFile {
  part: number;
  field: string;
  filename: string;
  mimeType: string;
  ref: string;
  content: Buffer;
}

export interface TaskMultipartForm {
  boundary: string;
  raw: Buffer;
  fields: Record<string, string | string[]>;
  fieldOrder: string[];
  textFields: TaskMultipartField[];
  files: TaskMultipartFile[];
  parts: TaskMultipartPart[];
}

export function taskRequestHeaders(req: Request): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value !== 'string' || CREDENTIAL_HEADERS.has(name.toLowerCase())) continue;
    result[canonicalHeaderName(name)] = value;
  }
  result['Content-Type'] ??= '';
  result['Accept'] ??= '';
  return result;
}

export function taskQueryValues(req: Request): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [name, value] of new URL(req.originalUrl, 'http://localhost').searchParams) {
    (result[name] ??= []).push(value);
  }
  return result;
}

export async function decodeTaskBody(req: Request): Promise<DecodedTaskBody> {
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (Buffer.isBuffer(rawBody) && (mediaType === 'application/json' || mediaType.endsWith('+json'))) {
    if (rawBody.length === 0) return { body: { kind: 'none' }, files: [], fileContents: {} };
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody); }
    catch { throw invalidRequest('Request body must be valid UTF-8'); }
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { throw invalidRequest('Invalid JSON request body'); }
    return { body: { kind: 'json', value }, files: [], fileContents: {} };
  }
  if (Buffer.isBuffer(req.body) && mediaType === 'multipart/form-data') {
    return decodeMultipart(req.body, contentType);
  }
  if (Buffer.isBuffer(req.body) && mediaType !== '') {
    if (req.body.length === 0) return { body: { kind: 'none' }, files: [], fileContents: {} };
    if (mediaType === 'application/x-www-form-urlencoded') {
      const fields: Record<string, string[]> = {};
      for (const [name, value] of new URLSearchParams(new TextDecoder().decode(req.body))) {
        (fields[name] ??= []).push(value);
      }
      return { body: { kind: 'form', fields }, files: [], fileContents: {} };
    }
    if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(req.body); }
      catch { throw invalidRequest('Request body must be valid UTF-8'); }
      let value: unknown;
      try { value = JSON.parse(text); }
      catch { throw invalidRequest('Invalid JSON request body'); }
      return { body: { kind: 'json', value }, files: [], fileContents: {} };
    }
    throw invalidRequest('Unsupported request media type');
  }
  if (req.body === undefined || req.body === null || typeof req.body === 'string' && req.body === '') {
    return { body: { kind: 'none' }, files: [], fileContents: {} };
  }
  if (mediaType !== '' && mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
    throw invalidRequest('Unsupported request media type');
  }
  return { body: { kind: 'json', value: req.body }, files: [], fileContents: {} };
}

async function decodeMultipart(buffer: Buffer, contentType: string): Promise<DecodedTaskBody> {
  const form = parseTaskMultipart(buffer, contentType);
  const files: TaskUploadFile[] = [];
  const fileContents: Record<string, Buffer> = {};
  const maxBytes = (loadEnv().relay.maxFileDownloadMb > 0 ? loadEnv().relay.maxFileDownloadMb : 64) * 1024 * 1024;
  let total = 0;
  for (const file of form.files) {
    if (files.length >= 32 || Buffer.byteLength(file.filename) > 255) throw invalidRequest('Multipart upload exceeds the allowed limits');
    total += file.content.length;
    if (file.content.length > maxBytes || total > maxBytes) throw invalidRequest('Uploaded files exceed the allowed size');
    const upload = { ref: file.ref, field: file.field, filename: file.filename, mimeType: file.mimeType || 'application/octet-stream', size: file.content.length };
    files.push(upload);
    fileContents[file.ref] = file.content;
  }
  return { body: { kind: 'multipart', fields: form.fields, files }, files, fileContents, form };
}

export function parseTaskMultipart(raw: Buffer, contentType: string): TaskMultipartForm {
  const type = parseMediaType(contentType);
  if (type.name.toLowerCase() !== 'multipart/form-data') throw invalidRequest('Invalid multipart form data');
  const boundary = type.params['boundary'] ?? '';
  if (boundary === '' || Buffer.byteLength(boundary) > 70 || /[\r\n]/.test(boundary)) throw invalidRequest('Invalid multipart form data');
  const marker = Buffer.from(`--${boundary}`, 'utf8');
  if (!raw.includes(Buffer.from(`--${boundary}--`, 'utf8'))) throw invalidRequest('Invalid multipart form data');
  const first = delimiterAt(raw, marker, 0);
  if (first < 0) throw invalidRequest('Invalid multipart form data');
  const firstLineEnd = raw.indexOf(0x0a, first);
  if (firstLineEnd < 0) throw invalidRequest('Invalid multipart form data');
  const newline = firstLineEnd > first && raw[firstLineEnd - 1] === 0x0d
    ? Buffer.from('\r\n')
    : Buffer.from('\n');
  const parts: TaskMultipartPart[] = [];
  let delimiter = first;
  while (delimiter >= 0) {
    const lineEnd = raw.indexOf(0x0a, delimiter);
    if (lineEnd < 0) throw invalidRequest('Invalid multipart form data');
    const line = raw.subarray(delimiter + marker.length, lineEnd).toString('latin1').replace(/\r$/, '');
    if (!/^(?:[ \t]*(?:--)?[ \t]*)$/.test(line)) throw invalidRequest('Invalid multipart form data');
    const closing = line.includes('--');
    if (closing) break;
    const headersStart = lineEnd + 1;
    const headersEnd = findHeaderEnd(raw, headersStart, newline);
    if (headersEnd < 0) throw invalidRequest('Invalid multipart form data');
    const headers = parsePartHeaders(raw.subarray(headersStart, headersEnd).toString('latin1'));
    const contentStart = headersEnd + newline.length * 2;
    const next = delimiterAt(raw, marker, contentStart);
    if (next < 0) throw invalidRequest('Invalid multipart form data');
    const nextLineEnd = raw.indexOf(0x0a, next);
    if (nextLineEnd < 0) throw invalidRequest('Invalid multipart form data');
    const nextLine = raw.subarray(next + marker.length, nextLineEnd).toString('latin1').replace(/\r$/, '');
    if (!/^(?:[ \t]*(?:--)?[ \t]*)$/.test(nextLine)) throw invalidRequest('Invalid multipart form data');
    const contentEnd = next - newline.length;
    if (contentEnd < contentStart) throw invalidRequest('Invalid multipart form data');
    if (parts.length >= 256) throw invalidRequest('Multipart form exceeds the allowed limits');
    const disposition = parseMediaType(headers['content-disposition'] ?? '');
    const name = disposition.params['name'] ?? '';
    if (Buffer.byteLength(name) > 256) throw invalidRequest('Multipart form exceeds the allowed limits');
    const filename = basename(disposition.params['filename'] ?? '');
    const transfer = (headers['content-transfer-encoding'] ?? '').trim().toLowerCase();
    const readable = transfer === '' || transfer === '7bit' || transfer === '8bit' || transfer === 'binary';
    parts.push({
      index: parts.length,
      name,
      filename,
      mimeType: parseMediaType(headers['content-type'] ?? '').name.toLowerCase(),
      content: raw.subarray(contentStart, contentEnd),
      contentStart,
      contentEnd,
      readable,
    });
    delimiter = nextLine.includes('--') ? -1 : next;
  }
  if (parts.length === 0 && firstLineEnd > first) {
    const line = raw.subarray(first + marker.length, firstLineEnd).toString('latin1').replace(/\r$/, '');
    if (!line.includes('--')) throw invalidRequest('Invalid multipart form data');
  }
  const fields: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  const fieldOrder: string[] = [];
  const textFields: TaskMultipartField[] = [];
  const files: TaskMultipartFile[] = [];
  const indexes = new Map<string, number>();
  for (const part of parts) {
    if (!part.readable || part.name === '') continue;
    if (part.filename !== '') {
      const index = indexes.get(part.name) ?? 0;
      indexes.set(part.name, index + 1);
      const ref = `request_file:${part.name}${index === 0 ? '' : `#${index}`}`;
      files.push({ part: part.index, field: part.name, filename: part.filename, mimeType: part.mimeType, ref, content: part.content });
      continue;
    }
    let value: string;
    try { value = new TextDecoder('utf-8', { fatal: true }).decode(part.content); }
    catch { continue; }
    textFields.push({ part: part.index, name: part.name, value });
    if (!Object.hasOwn(fields, part.name)) {
      fields[part.name] = value;
      fieldOrder.push(part.name);
    } else {
      const previous = fields[part.name];
      fields[part.name] = Array.isArray(previous) ? [...previous, value] : [previous, value];
    }
  }
  return { boundary, raw, fields, fieldOrder, textFields, files, parts };
}

export function rebuildTaskMultipart(form: TaskMultipartForm, value: unknown): Buffer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('a form body must be an object');
  const next = value as Record<string, unknown>;
  const previous = form.fields;
  if (Object.keys(previous).length !== Object.keys(next).length) throw new Error('a form body takes new values for its text fields only');
  for (const [name, before] of Object.entries(previous)) {
    if (!Object.hasOwn(next, name)) throw new Error('a form body takes new values for its text fields only');
    const after = next[name];
    if (typeof before === 'string') {
      if (typeof after !== 'string') throw new Error('a form body takes new values for its text fields only');
    } else if (!Array.isArray(after) || after.length !== before.length || after.some((item) => typeof item !== 'string')) {
      throw new Error('a form body takes new values for its text fields only');
    }
  }
  if (JSON.stringify(next).includes(form.boundary)) throw new Error('a form field value must not contain the form boundary');
  const replacements = new Map<number, string>();
  const seen = new Map<string, number>();
  for (const field of form.textFields) {
    const index = seen.get(field.name) ?? 0;
    seen.set(field.name, index + 1);
    const patched = next[field.name];
    const after = Array.isArray(patched) ? patched[index] : patched;
    if (typeof after === 'string' && after !== field.value) replacements.set(field.part, after);
  }
  if (replacements.size === 0) return form.raw;
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const part of form.parts) {
    const replacement = replacements.get(part.index);
    if (replacement === undefined) continue;
    chunks.push(form.raw.subarray(offset, part.contentStart), Buffer.from(replacement, 'utf8'));
    offset = part.contentEnd;
  }
  chunks.push(form.raw.subarray(offset));
  return Buffer.concat(chunks);
}

function delimiterAt(raw: Buffer, marker: Buffer, from: number): number {
  let offset = from;
  while (offset <= raw.length - marker.length) {
    const index = raw.indexOf(marker, offset);
    if (index < 0) return -1;
    if (index === 0 || raw[index - 1] === 0x0a) return index;
    offset = index + 1;
  }
  return -1;
}

function findHeaderEnd(raw: Buffer, start: number, newline: Buffer): number {
  let offset = start;
  while (offset <= raw.length) {
    const index = raw.indexOf(newline, offset);
    if (index < 0) return -1;
    if (index === offset) return offset - newline.length;
    offset = index + newline.length;
  }
  return -1;
}

function parsePartHeaders(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  let current = '';
  for (const line of text.split('\n')) {
    const value = line.replace(/\r$/, '');
    if (/^[ \t]/.test(value) && current !== '') {
      result[current] += ` ${value.trim()}`;
      continue;
    }
    const colon = value.indexOf(':');
    if (colon <= 0) continue;
    current = value.slice(0, colon).trim().toLowerCase();
    result[current] = value.slice(colon + 1).trim();
  }
  return result;
}

function parseMediaType(value: string): { name: string; params: Record<string, string> } {
  const segments: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const char of value) {
    if (escaped) {
      current += char;
      escaped = false;
    } else if (quoted && char === '\\') {
      escaped = true;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === ';') {
      segments.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  segments.push(current);
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const segment of segments.slice(1)) {
    const equal = segment.indexOf('=');
    if (equal < 0) continue;
    const name = segment.slice(0, equal).trim().toLowerCase();
    let parameter = segment.slice(equal + 1).trim();
    if (parameter.startsWith('"') && parameter.endsWith('"')) parameter = parameter.slice(1, -1).replace(/\\(.)/g, '$1');
    params[name] = parameter;
  }
  return { name: segments[0]?.trim() ?? '', params };
}

function canonicalHeaderName(name: string): string {
  return name.split('-').map((part) => part === '' ? '' : part[0].toUpperCase() + part.slice(1).toLowerCase()).join('-');
}
