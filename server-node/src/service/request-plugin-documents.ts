import { inflateRawSync } from 'node:zlib';

export interface ExtractedPluginText {
  text: string;
  truncated: boolean;
  unchecked: string;
}

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_DOCXXML_BYTES = 32 * 1024 * 1024;
const MAX_DOCX_DEPTH = 256;
const MAX_PDF_PAGES = 100;
const DOCUMENT_TIMEOUT_MS = 3000;
const DOCUMENT_WAIT_MS = 5000;
let activeDocumentSlots = 0;
const documentWaiters: Array<{ grant: () => void; cancel: () => void }> = [];

class PluginTextSink {
  private text = '';
  private units = 0;
  truncated = false;

  constructor(private readonly max: number) {}

  write(value: string): boolean {
    for (const char of value) {
      const width = char.length;
      if (this.units + width > this.max) {
        this.truncated = true;
        return false;
      }
      this.text += char;
      this.units += width;
    }
    return true;
  }

  newline(): void {
    if (this.text !== '' && !this.text.endsWith('\n')) this.write('\n');
  }

  result(): string {
    return this.text;
  }
}

export function cutPluginTextUTF16(text: string, limit: number): string {
  let units = 0;
  let offset = 0;
  for (const char of text) {
    if (units + char.length > limit) break;
    units += char.length;
    offset += char.length;
  }
  return text.slice(0, offset);
}

export function readPluginPlainText(bytes: Buffer, maxChars: number): ExtractedPluginText {
  let data = bytes;
  let utf16 = false;
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) data = data.subarray(3);
  else if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    data = data.subarray(2);
    utf16 = true;
  } else if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    data = Buffer.from(data.subarray(2));
    for (let index = 0; index + 1 < data.length; index += 2) {
      const first = data[index];
      data[index] = data[index + 1];
      data[index + 1] = first;
    }
    utf16 = true;
  }
  let text: string;
  if (utf16) {
    const units: string[] = [];
    for (let index = 0; index + 1 < data.length; index += 2) units.push(String.fromCharCode(data[index] | data[index + 1] << 8));
    text = units.join('');
  } else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { return { text: '', truncated: false, unchecked: 'unreadable' }; }
  }
  const sink = new PluginTextSink(maxChars);
  for (const char of text) {
    if (char === '\0') return { text: '', truncated: false, unchecked: 'unreadable' };
    if (!sink.write(char)) break;
  }
  return { text: sink.result(), truncated: sink.truncated, unchecked: '' };
}

export async function readPluginDocumentText(
  bytes: Buffer,
  format: 'pdf' | 'docx',
  maxChars: number,
  signal: AbortSignal,
): Promise<ExtractedPluginText> {
  if (bytes.length > MAX_DOCUMENT_BYTES) return { text: '', truncated: false, unchecked: 'too_large' };
  if (!await acquireDocumentSlot(signal)) return { text: '', truncated: false, unchecked: 'busy' };
  const controller = new AbortController();
  const deadline = Date.now() + DOCUMENT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), DOCUMENT_TIMEOUT_MS);
  const abort = (): void => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) controller.abort();
  try {
    return format === 'docx'
      ? readDocx(bytes, maxChars, controller.signal, deadline)
      : await readPdf(bytes, maxChars, controller.signal);
  } catch {
    return { text: '', truncated: false, unchecked: controller.signal.aborted ? 'too_large' : 'unreadable' };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    releaseDocumentSlot();
  }
}

function acquireDocumentSlot(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (activeDocumentSlots < 2) {
    activeDocumentSlots += 1;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const remove = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      const index = documentWaiters.indexOf(waiter);
      if (index >= 0) documentWaiters.splice(index, 1);
      return true;
    };
    const cancel = (): void => {
      if (remove()) resolve(false);
    };
    const waiter = {
      grant: (): void => {
        if (!remove()) return;
        resolve(true);
      },
      cancel,
    };
    const timer = setTimeout(cancel, DOCUMENT_WAIT_MS);
    signal.addEventListener('abort', cancel, { once: true });
    documentWaiters.push(waiter);
  });
}

function releaseDocumentSlot(): void {
  activeDocumentSlots -= 1;
  const waiter = documentWaiters.shift();
  if (waiter === undefined) return;
  activeDocumentSlots += 1;
  waiter.grant();
}

function readDocx(bytes: Buffer, maxChars: number, signal: AbortSignal, deadline: number): ExtractedPluginText {
  const archive = readDocxXml(bytes, signal);
  if (archive === null) return { text: '', truncated: false, unchecked: 'unreadable' };
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: !archive.truncated }).decode(archive.xml); }
  catch { return { text: '', truncated: false, unchecked: 'unreadable' }; }
  const sink = new PluginTextSink(maxChars);
  let depth = 0;
  let inText = false;
  let tokens = 0;
  const pattern = /<!--[\s\S]*?-->|<![^>]*>|<\?[\s\S]*?\?>|<\/?[^>]+>|[^<]+/g;
  for (const match of source.matchAll(pattern)) {
    if (tokens++ % 1024 === 0 && (signal.aborted || Date.now() >= deadline)) {
      return { text: '', truncated: false, unchecked: 'too_large' };
    }
    const token = match[0];
    if (token.startsWith('<!--') || token.startsWith('<?') || token.startsWith('<!')) continue;
    if (token.startsWith('</')) {
      depth = Math.max(0, depth - 1);
      const name = xmlName(token);
      if (name === 't') inText = false;
      else if (name === 'p') sink.newline();
    } else if (token.startsWith('<')) {
      if (++depth > MAX_DOCX_DEPTH) return { text: '', truncated: false, unchecked: 'unreadable' };
      if (token.endsWith('/>')) depth = Math.max(0, depth - 1);
      const name = xmlName(token);
      if (name === 't') inText = true;
      else if (name === 'tab') sink.write('\t');
      else if (name === 'br' || name === 'cr') sink.write('\n');
    } else if (inText) {
      sink.write(decodeXmlText(token));
    }
    if (sink.truncated) break;
  }
  return { text: sink.result().replace(/\n+$/, ''), truncated: sink.truncated || archive.truncated, unchecked: '' };
}

function readDocxXml(bytes: Buffer, signal: AbortSignal): { xml: Buffer; truncated: boolean } | null {
  let end = -1;
  const lower = Math.max(0, bytes.length - 65_557);
  for (let index = bytes.length - 22; index >= lower; index -= 1) {
    if (bytes[index] === 0x50 && bytes[index + 1] === 0x4b && bytes[index + 2] === 0x05 && bytes[index + 3] === 0x06) {
      end = index;
      break;
    }
  }
  if (end < 0 || end + 22 > bytes.length) return null;
  const entries = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  const offset = bytes.readUInt32LE(end + 16);
  if (entries === 0xffff || size === 0xffffffff || offset === 0xffffffff || offset + size > bytes.length) return null;
  let cursor = offset;
  for (let index = 0; index < entries; index += 1) {
    if (signal.aborted || cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) return null;
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    const next = nameEnd + extraLength + commentLength;
    if (nameEnd > bytes.length || next > offset + size) return null;
    const name = bytes.subarray(nameStart, nameEnd).toString('utf8');
    if (name === 'word/document.xml') {
      if (flags & 1 || localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const localNameLength = bytes.readUInt16LE(localOffset + 26);
      const localExtraLength = bytes.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      if (start + compressedSize > bytes.length) return null;
      const compressed = bytes.subarray(start, start + compressedSize);
      if (method === 0) {
        const truncated = compressedSize > MAX_DOCXXML_BYTES;
        return { xml: compressed.subarray(0, MAX_DOCXXML_BYTES), truncated };
      }
      if (method !== 8 || uncompressedSize > MAX_DOCXXML_BYTES + 1) return null;
      try {
        const output = inflateRawSync(compressed, { maxOutputLength: MAX_DOCXXML_BYTES + 1 });
        return { xml: output.subarray(0, MAX_DOCXXML_BYTES), truncated: output.length > MAX_DOCXXML_BYTES };
      } catch {
        return null;
      }
    }
    cursor = next;
  }
  return null;
}

function xmlName(token: string): string {
  const match = /^<\/?\s*([^\s/>]+)/.exec(token);
  return match?.[1]?.split(':').pop() ?? '';
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const hex = entity.startsWith('#x');
    const point = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!Number.isFinite(point) || point <= 0 || point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) return '\ufffd';
    return String.fromCodePoint(point);
  });
}

async function readPdf(bytes: Buffer, maxChars: number, signal: AbortSignal): Promise<ExtractedPluginText> {
  const { getDocument } = await import('pdfjs-dist');
  const loading = getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    verbosity: 0,
  });
  const sink = new PluginTextSink(maxChars);
  let truncated = false;
  let failed = false;
  try {
    // pdfjs exposes no encryption flag on the document; files that need a real
    // password reject `loading.promise` with a PasswordException and fall into
    // the catch below, which is how the original implementation's checkPDF encrypted case maps here.
    const document = await loading.promise;
    const pages = document.numPages;
    if (pages > MAX_PDF_PAGES) truncated = true;
    for (let number = 1; number <= Math.min(pages, MAX_PDF_PAGES); number += 1) {
      if (signal.aborted) {
        if (sink.result() === '') return { text: '', truncated: false, unchecked: 'too_large' };
        return { text: sink.result().trim(), truncated: true, unchecked: '' };
      }
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      sink.newline();
      for (const item of content.items) {
        if (!('str' in item)) continue;
        if (!sink.write(item.str)) break;
        if (item.hasEOL) sink.newline();
      }
      if (sink.truncated) break;
    }
    const text = sink.result().trim();
    if (text === '') return { text: '', truncated: false, unchecked: failed || signal.aborted ? signal.aborted ? 'too_large' : 'unreadable' : 'no_text' };
    return { text, truncated: truncated || sink.truncated || signal.aborted, unchecked: '' };
  } catch {
    failed = true;
    const text = sink.result().trim();
    if (text !== '') return { text, truncated: true, unchecked: '' };
    return { text: '', truncated: false, unchecked: signal.aborted ? 'too_large' : 'unreadable' };
  } finally {
    try { await loading.destroy(); } catch {}
  }
}
