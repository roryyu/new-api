export const MAX_PLUGIN_ICON_DATA_URI_BYTES = 512 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const XML_NAME = /^[\p{L}_:][\p{L}\p{N}_.:-]*$/u;

export interface DecodedPluginIcon {
  mediaType: 'image/png' | 'image/svg+xml';
  data: Buffer;
}

export function decodePluginIconDataURI(icon: string): DecodedPluginIcon {
  if (Buffer.byteLength(icon) > MAX_PLUGIN_ICON_DATA_URI_BYTES) {
    throw new Error(`plugin icon must not exceed ${MAX_PLUGIN_ICON_DATA_URI_BYTES} bytes`);
  }
  const separator = icon.indexOf(';base64,');
  const mediaType = icon.startsWith('data:') && separator >= 5 ? icon.slice(5, separator) : '';
  if (mediaType !== 'image/png' && mediaType !== 'image/svg+xml') {
    throw new Error('plugin icon must be data:image/png;base64,... or data:image/svg+xml;base64,...');
  }
  const payload = icon.slice(separator + 8).replace(/[\r\n]/g, '');
  if (payload.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload)) {
    throw new Error('plugin icon payload is not valid base64');
  }
  const data = Buffer.from(payload, 'base64');
  if (data.toString('base64') !== payload) throw new Error('plugin icon payload is not valid base64');
  validatePluginIconImage(mediaType, data);
  return { mediaType, data };
}

export function validatePluginIconImage(mediaType: string, data: Buffer): void {
  if (mediaType === 'image/png') {
    if (!data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      throw new Error('plugin icon PNG payload is not a PNG image');
    }
    return;
  }
  if (mediaType !== 'image/svg+xml') throw new Error('plugin icon must be image/png or image/svg+xml');
  validateSvg(data);
}

function validateSvg(data: Buffer): void {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new Error('plugin icon SVG is not well-formed XML');
  }
  const stack: string[] = [];
  let cursor = 0;
  let rootSeen = false;
  let rootClosed = false;
  let styleDepth = 0;
  while (cursor < text.length) {
    if (text[cursor] !== '<') {
      const next = text.indexOf('<', cursor);
      const end = next < 0 ? text.length : next;
      const value = text.slice(cursor, end);
      if (styleDepth > 0 && (referencesExternal(value) || value.toLowerCase().includes('@import'))) throw externalSvgError();
      if ((rootSeen && !rootClosed || !rootSeen) && !/^[\s]*$/.test(value)) {
        throw new Error('plugin icon SVG is not well-formed XML');
      }
      cursor = end;
      continue;
    }
    if (text.startsWith('<!--', cursor)) {
      const end = text.indexOf('-->', cursor + 4);
      if (end < 0 || text.slice(cursor + 4, end).includes('--')) throw malformedSvgError();
      cursor = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', cursor)) {
      const end = text.indexOf(']]>', cursor + 9);
      if (end < 0) throw malformedSvgError();
      const value = text.slice(cursor + 9, end);
      if (styleDepth > 0 && (referencesExternal(value) || value.toLowerCase().includes('@import'))) throw externalSvgError();
      if (!rootSeen && !/^[\s]*$/.test(value) || rootClosed) throw malformedSvgError();
      cursor = end + 3;
      continue;
    }
    if (text.startsWith('<?', cursor)) {
      const end = text.indexOf('?>', cursor + 2);
      if (end < 0) throw malformedSvgError();
      const body = text.slice(cursor + 2, end).trim();
      const target = /^([^\s?]+)/.exec(body)?.[1];
      if (target !== 'xml') throw new Error('plugin icon SVG must not contain processing instructions');
      cursor = end + 2;
      continue;
    }
    if (text.startsWith('</', cursor)) {
      const end = text.indexOf('>', cursor + 2);
      if (end < 0) throw malformedSvgError();
      const name = text.slice(cursor + 2, end).trim();
      if (!XML_NAME.test(name) || stack.pop() !== name) throw malformedSvgError();
      if (name.toLowerCase() === 'style') styleDepth = Math.max(0, styleDepth - 1);
      if (stack.length === 0) rootClosed = true;
      cursor = end + 1;
      continue;
    }
    if (text.startsWith('<!', cursor)) throw new Error('plugin icon SVG must not contain a DOCTYPE or other directives');
    const parsed = readStartTag(text, cursor);
    const local = localName(parsed.name).toLowerCase();
    if (!rootSeen) {
      if (local !== 'svg') throw new Error('plugin icon SVG root element must be svg');
      rootSeen = true;
    } else if (rootClosed) throw malformedSvgError();
    if (local === 'script' || local === 'foreignobject') {
      throw new Error(`plugin icon SVG must not contain ${parsed.name} elements`);
    }
    const attributes = new Set<string>();
    for (const attribute of parsed.attributes) {
      const key = `${attribute.prefix}:${attribute.local}`;
      if (attributes.has(key)) throw malformedSvgError();
      attributes.add(key);
      if (attribute.prefix === 'xmlns' || attribute.prefix === '' && attribute.local === 'xmlns') continue;
      if (attribute.local.toLowerCase().startsWith('on')) {
        throw new Error('plugin icon SVG must not contain event handler attributes');
      }
      if (referencesExternal(decodeXmlEntities(attribute.value))) throw externalSvgError();
    }
    if (local === 'style' && !parsed.selfClosing) styleDepth += 1;
    if (!parsed.selfClosing) stack.push(parsed.name);
    else if (stack.length === 0) rootClosed = true;
    cursor = parsed.end;
  }
  if (!rootSeen || stack.length !== 0 || !rootClosed) throw malformedSvgError();
}

interface XmlAttribute {
  prefix: string;
  local: string;
  value: string;
}

function readStartTag(text: string, start: number): { name: string; attributes: XmlAttribute[]; selfClosing: boolean; end: number } {
  let cursor = start + 1;
  while (/\s/.test(text[cursor] ?? '')) cursor += 1;
  const nameMatch = /^[\p{L}_:][\p{L}\p{N}_.:-]*/u.exec(text.slice(cursor));
  if (nameMatch === null) throw malformedSvgError();
  const name = nameMatch[0];
  cursor += name.length;
  const attributes: XmlAttribute[] = [];
  let selfClosing = false;
  while (cursor < text.length) {
    while (/\s/.test(text[cursor] ?? '')) cursor += 1;
    if (text.startsWith('/>', cursor)) {
      selfClosing = true;
      return { name, attributes, selfClosing, end: cursor + 2 };
    }
    if (text[cursor] === '>') return { name, attributes, selfClosing, end: cursor + 1 };
    const match = /^([\p{L}_:][\p{L}\p{N}_.:-]*)\s*=\s*(["'])/u.exec(text.slice(cursor));
    if (match === null) throw malformedSvgError();
    const rawName = match[1];
    const quote = match[2];
    cursor += match[0].length;
    const valueStart = cursor;
    while (cursor < text.length && text[cursor] !== quote) {
      if (text[cursor] === '<') throw malformedSvgError();
      cursor += 1;
    }
    if (cursor >= text.length) throw malformedSvgError();
    const value = text.slice(valueStart, cursor);
    decodeXmlEntities(value);
    const separator = rawName.indexOf(':');
    attributes.push({
      prefix: separator < 0 ? '' : rawName.slice(0, separator),
      local: separator < 0 ? rawName : rawName.slice(separator + 1),
      value,
    });
    cursor += 1;
  }
  throw malformedSvgError();
}

function localName(name: string): string {
  const separator = name.indexOf(':');
  return separator < 0 ? name : name.slice(separator + 1);
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&([^;]*);|&/g, (entity, body: string | undefined) => {
    if (body === undefined) throw malformedSvgError();
    if (body === 'amp') return '&';
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'quot') return '"';
    if (body === 'apos') return "'";
    if (/^#(?:[0-9]+|[xX][0-9a-fA-F]+)$/.test(body)) {
      const point = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(point) || point <= 0 || point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) throw malformedSvgError();
      return String.fromCodePoint(point);
    }
    throw malformedSvgError();
  });
}

function referencesExternal(value: string): boolean {
  const compact = [...value].filter((character) => {
    const point = character.codePointAt(0) ?? 0;
    return !/\s/u.test(character) && !(point < 0x20 || point >= 0x7f && point <= 0x9f);
  }).join('').toLowerCase();
  return compact.includes('javascript:') || compact.includes('http://') || compact.includes('https://');
}

function malformedSvgError(): Error {
  return new Error('plugin icon SVG is not well-formed XML');
}

function externalSvgError(): Error {
  return new Error('plugin icon SVG must not reference scripts or external resources');
}
