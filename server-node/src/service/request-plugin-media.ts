import { createHash } from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import type { PluginMediaSource } from '../plugin-runtime/runtime';
import type { TaskMultipartForm } from './task-request-body';
import {
  cutPluginTextUTF16,
  readPluginDocumentText,
  readPluginPlainText,
} from './request-plugin-documents';

export interface InlineMedia {
  index: number;
  path: string;
  mimePath: string;
  mime: string;
  data: string;
  bytes: Buffer;
  filename: string;
  audio: boolean;
}

export interface MediaView {
  body: unknown;
  media: InlineMedia[];
}

export interface MediaReencodeEffect {
  format: string;
  quality?: number;
  maxSide?: number;
}

export interface MediaReencodeResult {
  ops: Array<{ op: 'replace'; path: string; value: unknown }>;
  change?: {
    from: { mime: string; bytes: number };
    to: { mime: string; bytes: number };
    lossless: boolean;
  };
}

export interface PluginAttachmentRecord {
  kind: string;
  mime: string;
  status: 'checked' | 'truncated' | 'unchecked';
  reason: string;
  rewritten: boolean;
}

interface MediaItem {
  mime: string;
  filename: string;
  bytes: Buffer;
  size: number;
  hash: string;
  format: 'text' | 'pdf' | 'docx' | '';
  audio: boolean;
  inline?: InlineMedia;
}

interface Attachment {
  ref: string;
  kind: string;
  mime: string;
  size: number;
  filename: string;
  path: string;
  url: string;
  rewritable: boolean;
}

interface Extraction {
  text: string;
  truncated: boolean;
  unchecked: string;
}

const MAX_REQUEST_TEXT_CHARS = 512 * 1024;
const MAX_MEDIA_TEXT_CHARS = 128 * 1024;
const MAX_RECORDED_ATTACHMENTS = 16;
const MAX_FETCH_MEDIA = 8;
const MAX_FETCH_MEDIA_BYTES = 32 * 1024 * 1024;
const MAX_REENCODE_BYTES = 20 * 1024 * 1024;
const MAX_REENCODE_PIXELS = 40_000_000;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const TEXT_EXTENSIONS = new Set([
  '.txt', '.text', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.log', '.html', '.htm', '.css', '.js',
  '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.py', '.go', '.java', '.kt', '.kts',
  '.scala', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.rs', '.swift', '.m', '.sh',
  '.bash', '.zsh', '.ps1', '.sql', '.r', '.lua', '.pl', '.dart', '.tex', '.rst', '.srt', '.vtt',
  '.properties', '.proto', '.graphql', '.diff', '.patch',
]);

const TEXT_MIMES = new Set([
  'application/json', 'application/ld+json', 'application/xml', 'application/xhtml+xml',
  'application/yaml', 'application/x-yaml', 'application/toml', 'application/x-toml',
  'application/javascript', 'application/x-javascript', 'application/ecmascript',
  'application/sql', 'application/graphql', 'application/x-httpd-php', 'application/x-sh',
  'application/x-shellscript', 'application/x-tex', 'application/x-latex', 'application/rtf',
  'application/csv', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const UNSUPPORTED_DOCUMENT_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.odt', '.ods', '.odp', '.rtf', '.epub',
]);

export function mediaRef(index: number): string {
  return `[media:${index}]`;
}

export function parseMediaRef(ref: string): number | null {
  if (!ref.startsWith('[media:') || !ref.endsWith(']')) return null;
  const digits = ref.slice(7, -1);
  if (digits.length === 0 || digits.length > 6 || !/^(0|[1-9][0-9]*)$/.test(digits)) return null;
  const index = Number(digits);
  return Number.isSafeInteger(index) ? index : null;
}

function escapePointer(token: string): string {
  return token.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function inlineMediaSize(data: string): number {
  return Math.floor(data.length * 3 / 4) - [...data.slice(-2)].filter((char) => char === '=').length;
}

function decodeBase64(data: string): Buffer {
  return Buffer.from(data, 'base64');
}

export function scanInlineMedia(body: unknown): MediaView {
  const media: InlineMedia[] = [];
  const walk = (value: unknown, pointer: string, key: string): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${pointer}/${index}`, ''));
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') {
        const comma = value.indexOf(',');
        if (comma >= 0) {
          const header = value.slice(0, comma);
          if (header.startsWith('data:') && header.endsWith(';base64')) {
            const item = makeInlineMedia(media.length, pointer, '', header.slice(5, -7).split(';', 1)[0] ?? '', value.slice(comma + 1), '', false);
            media.push(item);
            return mediaRef(item.index);
          }
        }
      }
      return value;
    }
    const record = value as Record<string, unknown>;
    let mimeMember = '';
    if (record.type === 'base64' && typeof record.media_type === 'string') mimeMember = 'media_type';
    else if ((key === 'inlineData' || key === 'inline_data') && typeof record.mimeType === 'string') mimeMember = 'mimeType';
    else if ((key === 'inlineData' || key === 'inline_data') && typeof record.mime_type === 'string') mimeMember = 'mime_type';
    else if (key === 'input_audio' && typeof record.format === 'string') mimeMember = 'format';
    const own = media.length;
    const result: Record<string, unknown> = {};
    for (const [name, member] of Object.entries(record)) {
      const memberPointer = `${pointer}/${escapePointer(name)}`;
      if (name === 'data' && mimeMember !== '' && typeof member === 'string') {
        const audio = mimeMember === 'format';
        const item = makeInlineMedia(media.length, memberPointer, audio ? '' : `${pointer}/${mimeMember}`, audio ? `audio/${String(record[mimeMember]).toLowerCase()}` : String(record[mimeMember]), member, '', audio);
        media.push(item);
        result[name] = mediaRef(item.index);
      } else {
        result[name] = walk(member, memberPointer, name);
      }
    }
    if (typeof record.filename === 'string' && record.filename !== '') {
      for (let index = own; index < media.length; index++) {
        const item = media[index];
        if (item.path.lastIndexOf('/') === pointer.length && item.path.startsWith(pointer)) item.filename = record.filename;
      }
    }
    return result;
  };
  return { body: walk(body, '', ''), media };
}

function makeInlineMedia(index: number, pointer: string, mimePath: string, mime: string, data: string, filename: string, audio: boolean): InlineMedia {
  return { index, path: pointer, mimePath, mime, data, bytes: decodeBase64(data), filename, audio };
}

export function isRewritableMedia(item: InlineMedia): boolean {
  return !item.audio && textFormat(item.mime, item.filename) === 'text';
}

export function textFormat(mime: string, filename: string): 'text' | 'docx' | 'pdf' | '' {
  const type = mime.toLowerCase();
  const extension = path.extname(filename).toLowerCase();
  if (type.startsWith('image/') || type.startsWith('audio/') || type.startsWith('video/')) return '';
  if (type === 'application/pdf' || extension === '.pdf') return 'pdf';
  if (type === DOCX_MIME || extension === '.docx') return 'docx';
  if (type.startsWith('text/') || type.endsWith('+json') || type.endsWith('+xml') || TEXT_MIMES.has(type) || TEXT_EXTENSIONS.has(extension)) return 'text';
  return '';
}

export function mediaKind(mime: string, filename: string): string {
  const type = mime.toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  if (textFormat(mime, filename) !== '' || UNSUPPORTED_DOCUMENT_EXTENSIONS.has(path.extname(filename).toLowerCase())) return 'document';
  if (type.includes('officedocument') || type.includes('ms-excel') || type.includes('ms-powerpoint') || type.includes('msword') || type.includes('opendocument')) return 'document';
  return 'other';
}

function typeByExtension(filename: string): string {
  switch (path.extname(filename).toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg': case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.mp3': return 'audio/mpeg';
    case '.wav': return 'audio/wav';
    case '.m4a': return 'audio/mp4';
    case '.mp4': return 'video/mp4';
    case '.pdf': return 'application/pdf';
    case '.docx': return DOCX_MIME;
    default: return TEXT_EXTENSIONS.has(path.extname(filename).toLowerCase()) ? 'text/plain' : 'application/octet-stream';
  }
}

function safeMime(mime: string): string {
  return mime.includes('/') && /^[A-Za-z0-9/.+-_]+$/.test(mime) ? mime : 'application/octet-stream';
}

function cleanInlineBase64(data: string): string {
  let result = '';
  for (const char of data) {
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n') continue;
    if (!/[A-Za-z0-9+/=]/.test(char)) throw new Error('a media payload is not base64');
    result += char;
  }
  return result;
}

function webpCanvasMismatch(bytes: Buffer, width: number, height: number): boolean {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (type === 'VP8X') {
      const canvasWidth = 1 + bytes.readUIntLE(offset + 8 + 4, 3);
      const canvasHeight = 1 + bytes.readUIntLE(offset + 8 + 7, 3);
      return canvasWidth !== width || canvasHeight !== height;
    }
    offset += 8 + size + (size & 1);
  }
  return false;
}

export function imageDimensions(bytes: Buffer): { width?: number; height?: number } {
  if (bytes.length >= 24 && bytes.toString('ascii', 0, 8) === '\x89PNG\r\n\x1a\n') {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 10 && (bytes.toString('ascii', 0, 6) === 'GIF87a' || bytes.toString('ascii', 0, 6) === 'GIF89a')) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset++; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = bytes.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > bytes.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const type = bytes.toString('ascii', 12, 16);
    if (type === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    if (type === 'VP8 ' && bytes.length >= 30) return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    if (type === 'VP8L' && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  return {};
}

export async function reencodeInlineMedia(item: InlineMedia, effect: MediaReencodeEffect, signal: AbortSignal): Promise<MediaReencodeResult | null> {
  if (inlineMediaSize(item.data) > MAX_REENCODE_BYTES) return null;
  const format = effect.format === 'auto' ? '' : effect.format;
  if (format !== '' && format !== 'jpeg' && format !== 'png' && format !== 'webp') throw new Error('unsupported image format');
  const input = item.bytes;
  const metadata = await sharp(input, { animated: true }).metadata();
  if (metadata.format === 'gif' && (metadata.pages ?? 1) > 1) return null;
  if (metadata.width === undefined || metadata.height === undefined) throw new Error('image dimensions are unavailable');
  if (metadata.width * metadata.height > MAX_REENCODE_PIXELS) return null;
  if (metadata.format === 'webp' && webpCanvasMismatch(input, metadata.width, metadata.height)) throw new Error('webp canvas dimensions do not match the first frame');
  const target = effect.format === 'auto' ? (metadata.hasAlpha === true ? 'png' : 'jpeg') : effect.format;
  let pipeline = sharp(input, { animated: false });
  if (effect.maxSide !== undefined) {
    const width = Math.max(1, Math.floor(metadata.width * Math.min(1, effect.maxSide / Math.max(metadata.width, metadata.height))));
    const height = Math.max(1, Math.floor(metadata.height * Math.min(1, effect.maxSide / Math.max(metadata.width, metadata.height))));
    if (width !== metadata.width || height !== metadata.height) pipeline = pipeline.resize(width, height, { fit: 'fill', withoutEnlargement: true });
  }
  let output: Buffer;
  if (target === 'jpeg') {
    pipeline = pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: effect.quality ?? 75, mozjpeg: false });
  } else if (target === 'png') {
    pipeline = pipeline.png({ compressionLevel: 6 });
  } else {
    pipeline = pipeline.webp({ lossless: true, effort: 4 });
  }
  output = await pipeline.toBuffer();
  if (signal.aborted) throw new Error('media reencoding canceled');
  if (output.length >= item.bytes.length) return null;
  const mime = target === 'jpeg' ? 'image/jpeg' : target === 'png' ? 'image/png' : 'image/webp';
  const ops: MediaReencodeResult['ops'] = [];
  if (item.mimePath === '') {
    ops.push({ op: 'replace', path: item.path, value: `data:${mime};base64,${output.toString('base64')}` });
  } else {
    ops.push({ op: 'replace', path: item.mimePath, value: mime }, { op: 'replace', path: item.path, value: output.toString('base64') });
  }
  return {
    ops,
    change: { from: { mime: item.mime, bytes: item.bytes.length }, to: { mime, bytes: output.length }, lossless: target !== 'jpeg' },
  };
}

export class RequestMediaPool {
  private chars = 0;
  private readonly texts = new Map<string, Extraction>();

  async text(item: MediaItem, signal: AbortSignal): Promise<Extraction> {
    const key = `${item.hash}\0${item.size}\0${item.format}`;
    const cached = this.texts.get(key);
    if (cached !== undefined) return cached;
    const budget = MAX_REQUEST_TEXT_CHARS - this.chars;
    if (budget <= 0) return { text: '', truncated: false, unchecked: 'limit' };
    const maxChars = Math.min(MAX_MEDIA_TEXT_CHARS, budget);
    const result = item.format === 'text'
      ? readPluginPlainText(item.bytes, maxChars)
      : await readPluginDocumentText(item.bytes, item.format as 'pdf' | 'docx', maxChars, signal);
    this.texts.set(key, result);
    this.chars += result.text.length;
    return result;
  }
}

export class RequestCallMedia implements PluginMediaSource {
  private listed = false;
  private attachmentItems: Attachment[] = [];
  private readonly marks = new Map<string, PluginAttachmentRecord>();
  private readonly order: string[] = [];

  constructor(
    private readonly pool: RequestMediaPool,
    private readonly view: unknown,
    private readonly inlineMedia: InlineMedia[],
    private readonly form?: TaskMultipartForm,
  ) {}

  private collectAttachments(): Attachment[] {
    if (this.listed) return this.attachmentItems;
    this.listed = true;
    this.walkAttachments(this.view, '', '', '');
    for (let index = 0; index < (this.form?.files.length ?? 0); index++) {
      const file = this.form!.files[index];
      const ref = mediaRef(this.inlineMedia.length + index);
      const item = this.item(ref);
      if (item === null) continue;
      this.attachmentItems.push({
        ref,
        kind: mediaKind(item.mime, item.filename), mime: item.mime, size: item.size,
        filename: item.filename, path: file.field, url: '', rewritable: false,
      });
    }
    return this.attachmentItems;
  }

  attachments(): unknown[] {
    return this.collectAttachments().map((value) => ({
      ref: value.ref, kind: value.kind, mime: value.mime, size: value.size,
      filename: value.filename || undefined, path: value.path,
      ...(value.url === '' ? {} : { url: value.url }),
      ...(value.rewritable ? { rewritable: true } : {}),
    }));
  }

  media(ref: string): unknown | null {
    const item = this.item(ref);
    if (item === null) return null;
    const dimensions = mediaKind(item.mime, item.filename) === 'image' ? imageDimensions(item.bytes) : {};
    return {
      kind: mediaKind(item.mime, item.filename), mime: item.mime, size: item.size,
      filename: item.filename || undefined,
      ...(item.inline !== undefined && isRewritableMedia(item.inline) ? { rewritable: true } : {}),
      ...dimensions,
    };
  }

  async mediaText(ref: string, maxChars: number, signal: AbortSignal): Promise<unknown | null> {
    const item = this.item(ref);
    if (item === null) return null;
    let result: Extraction = { text: '', truncated: false, unchecked: 'unsupported' };
    if (item.format !== '' && !item.audio) result = await this.pool.text(item, signal);
    if (result.unchecked !== '') {
      this.mark(ref, 'unchecked', result.unchecked);
      return { unchecked: result.unchecked };
    }
    let text = result.text;
    const truncated = result.truncated || text.length > maxChars;
    if (text.length > maxChars) text = cutPluginTextUTF16(text, maxChars);
    this.mark(ref, truncated ? 'truncated' : 'checked', '');
    return { text, truncated };
  }

  async fetchBody(body: string, signal: AbortSignal): Promise<{ body: Buffer; size: number } | null> {
    const urls = new Map<string, string>();
    if (this.listed) {
      for (const item of this.attachmentItems) {
        if (item.ref === '' && item.url !== '') urls.set(item.url, `url:${item.path}`);
      }
    }
    if (!body.includes('"[media:') && urls.size === 0) return null;
    const replacements: Array<{ start: number; end: number; value: string }> = [];
    let total = 0;
    let failure: Error | null = null;
    forEachJSONString(body, (start, end, isKey) => {
      if (isKey || failure !== null) return;
      const raw = body.slice(start + 1, end - 1);
      const urlKey = urls.get(raw);
      if (urlKey !== undefined) {
        this.mark(urlKey, 'checked', '');
        return;
      }
      const item = this.item(raw);
      if (item === null) return;
      if (replacements.length === MAX_FETCH_MEDIA) {
        failure = new Error(`a body may send at most ${MAX_FETCH_MEDIA} media`);
        return;
      }
      total += item.size;
      if (total > MAX_FETCH_MEDIA_BYTES) {
        failure = new Error(`the media of a body must not exceed ${MAX_FETCH_MEDIA_BYTES} bytes`);
        return;
      }
      replacements.push({ start, end, value: this.dataURL(item) });
      this.mark(raw, 'checked', '');
    });
    if (failure !== null) throw failure;
    if (replacements.length === 0) return null;
    let rebuilt = '';
    let offset = 0;
    for (const replacement of replacements) {
      rebuilt += body.slice(offset, replacement.start) + replacement.value;
      offset = replacement.end;
    }
    rebuilt += body.slice(offset);
    const bytes = Buffer.from(rebuilt, 'utf8');
    if (signal.aborted) throw new Error('media fetch canceled');
    return { body: bytes, size: bytes.length };
  }

  exists(index: number): boolean {
    return index >= 0 && (index < this.inlineMedia.length || (this.form !== undefined && index - this.inlineMedia.length < this.form.files.length));
  }

  readInPart(ref: string): boolean {
    return this.marks.get(ref)?.status === 'truncated';
  }

  markNotRewritable(ref: string): void {
    this.mark(ref, 'unchecked', '');
    const mark = this.marks.get(ref)!;
    mark.status = 'unchecked';
    mark.reason = 'not_rewritable';
    mark.rewritten = false;
  }

  markRewritten(ref: string): void {
    this.mark(ref, 'checked', '');
    this.marks.get(ref)!.rewritten = true;
  }

  takeRecord(): { attachments: PluginAttachmentRecord[]; moreAttachments: number } {
    const records: PluginAttachmentRecord[] = [];
    if (this.listed) {
      for (const attachment of this.attachmentItems) {
        const key = attachment.ref === '' ? `url:${attachment.path}` : attachment.ref;
        records.push(this.recordFor(attachment.kind, attachment.mime, key, attachment.ref === '' ? 'reference' : ''));
      }
    } else {
      const ordered = [...this.order].sort((first, second) => (parseMediaRef(first) ?? 0) - (parseMediaRef(second) ?? 0));
      for (const ref of ordered) {
        const item = this.item(ref);
        if (item !== null) records.push(this.recordFor(mediaKind(item.mime, item.filename), item.mime, ref, ''));
      }
    }
    return {
      attachments: records.slice(0, MAX_RECORDED_ATTACHMENTS),
      moreAttachments: Math.max(0, records.length - MAX_RECORDED_ATTACHMENTS),
    };
  }

  private recordFor(kind: string, mime: string, key: string, defaultReason: string): PluginAttachmentRecord {
    const mark = this.marks.get(key);
    return mark === undefined
      ? { kind, mime, status: 'unchecked', reason: defaultReason, rewritten: false }
      : { kind, mime, status: mark.status, reason: mark.reason, rewritten: mark.rewritten };
  }

  private mark(ref: string, status: PluginAttachmentRecord['status'], reason: string): void {
    const rank = { unchecked: 1, truncated: 2, checked: 3 };
    let mark = this.marks.get(ref);
    if (mark === undefined) {
      mark = { kind: '', mime: '', status: 'unchecked', reason: '', rewritten: false };
      this.marks.set(ref, mark);
      this.order.push(ref);
    }
    if (rank[status] > rank[mark.status]) {
      mark.status = status;
      mark.reason = reason;
    }
  }

  private item(ref: string): MediaItem | null {
    const index = parseMediaRef(ref);
    if (index === null) return null;
    if (index < this.inlineMedia.length) return this.inlineItem(this.inlineMedia[index]);
    const fileIndex = index - this.inlineMedia.length;
    const file = this.form?.files[fileIndex];
    if (file === undefined) return null;
    const mime = file.mimeType === '' || file.mimeType === 'application/octet-stream' ? typeByExtension(file.filename) : file.mimeType;
    return {
      mime, filename: file.filename, bytes: file.content, size: file.content.length,
      hash: createHash('sha256').update(file.content).digest('hex'),
      format: textFormat(mime, file.filename), audio: false,
    };
  }

  private inlineItem(item: InlineMedia): MediaItem {
    return {
      mime: item.mime, filename: item.filename, bytes: item.bytes, size: inlineMediaSize(item.data),
      hash: createHash('sha256').update(item.data).digest('hex'),
      format: textFormat(item.mime, item.filename), audio: item.audio, inline: item,
    };
  }

  private dataURL(item: MediaItem): string {
    const header = `"data:${safeMime(item.mime)};base64,`;
    const payload = item.inline === undefined ? item.bytes.toString('base64') : cleanInlineBase64(item.inline.data);
    return `${header}${payload}"`;
  }

  private walkAttachments(value: unknown, pointer: string, key: string, parentType: string): void {
    if (Array.isArray(value)) {
      value.forEach((item, index) => this.walkAttachments(item, `${pointer}/${index}`, '', parentType));
      return;
    }
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') {
        const index = parseMediaRef(value);
        if (index !== null && index < this.inlineMedia.length) {
          const item = this.inlineMedia[index];
          this.attachmentItems.push({
            ref: value, kind: mediaKind(item.mime, item.filename), mime: item.mime, size: inlineMediaSize(item.data),
            filename: item.filename, path: pointer, url: '', rewritable: isRewritableMedia(item),
          });
        } else if (key === 'image_url') this.remoteImage(value, pointer);
      }
      return;
    }
    const record = value as Record<string, unknown>;
    const blockType = typeof record.type === 'string' ? record.type : '';
    const filename = typeof record.filename === 'string' ? record.filename : '';
    if (key === 'file' && typeof record.file_id === 'string') {
      this.addReference('document', '', '', filename, `${pointer}/file_id`);
    } else if ((blockType === 'input_file' || blockType === 'input_image') && typeof record.file_id === 'string') {
      this.addReference(blockType === 'input_image' ? 'image' : 'document', '', '', filename, `${pointer}/file_id`);
    } else if (blockType === 'input_file' && typeof record.file_url === 'string') {
      this.addReference('document', '', record.file_url, filename, `${pointer}/file_url`);
    } else if (key === 'source' && (blockType === 'url' || blockType === 'file')) {
      const kind = parentType === 'image' ? 'image' : 'document';
      if (blockType === 'url' && typeof record.url === 'string') this.addReference(kind, '', record.url, '', `${pointer}/url`);
      else this.addReference(kind, '', '', '', `${pointer}/file_id`);
    } else if (key === 'fileData' || (key === 'file_data' && typeof record.file_uri === 'string')) {
      const mime = typeof record.mimeType === 'string' ? record.mimeType : typeof record.mime_type === 'string' ? record.mime_type : '';
      const uri = typeof record.fileUri === 'string' ? record.fileUri : typeof record.file_uri === 'string' ? record.file_uri : '';
      this.addReference(mediaKind(mime, ''), mime, uri, '', pointer);
    } else if (key === 'image_url' && typeof record.url === 'string') {
      this.remoteImage(record.url, `${pointer}/url`);
    }
    for (const [name, member] of Object.entries(record)) this.walkAttachments(member, `${pointer}/${escapePointer(name)}`, name, blockType);
  }

  private remoteImage(url: string, pointer: string): void {
    if (url.startsWith('https://') || url.startsWith('http://')) this.addReference('image', '', url, '', pointer);
  }

  private addReference(kind: string, mime: string, url: string, filename: string, pointer: string): void {
    this.attachmentItems.push({ ref: '', kind, mime, url, filename, path: pointer, size: 0, rewritable: false });
  }
}

function forEachJSONString(body: string, visit: (start: number, end: number, isKey: boolean) => void): void {
  let inString = false;
  let start = 0;
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (!inString) {
      if (char === '"') { inString = true; start = index; }
      continue;
    }
    if (char === '\\') { index++; continue; }
    if (char !== '"') continue;
    inString = false;
    let next = index + 1;
    while (next < body.length && /\s/.test(body[next])) next++;
    visit(start, index + 1, body[next] === ':');
  }
}
