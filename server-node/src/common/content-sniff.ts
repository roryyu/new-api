/**
 * `net/http.DetectContentType` — the WHATWG MIME-sniffing table from the original implementation's
 * standard library, ported byte for byte.
 *
 * Two gateway paths need the exact acceptance set rather than a close
 * approximation: `smartDetectMimeType` only falls back to sniffing when the
 * response carries no usable `Content-Type`, and `GetFileTypeFromUrl` sniffs
 * progressively larger prefixes (512 B, 8 KiB, 24 KiB, 64 KiB) of a body it has
 * not fully downloaded. A looser table would report `text/plain` for a binary
 * payload — or `application/octet-stream` for a real image — and change which
 * upstream endpoint and which billing unit the request is routed to.
 *
 * The rules that a naive implementation gets wrong are recorded at each
 * matcher: `exactSig` compares from byte 0 and ignores leading whitespace,
 * `htmlSig` and the `<?xml` matcher skip it, an HTML tag needs a
 * tag-terminating byte after the prefix, and the final text matcher decides on
 * bytes that MIME sniffing calls "forbidden".
 */

/** `sniffLen` — the algorithm never looks past the first 512 bytes. */
const SNIFF_LEN = 512;

interface SniffSig {
  /** The MIME type this pattern reports, or '' when it does not match. */
  match(data: Buffer, firstNonWs: number): string;
}

/** `isWS`: the whitespace bytes of https://mimesniff.spec.whatwg.org/. */
function isWs(byte: number): boolean {
  return byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
}

/** `isTT`: the bytes that may end an HTML tag name. */
function isTagTerminator(byte: number): boolean {
  return byte === 0x20 || byte === 0x3e; // ' ' or '>'
}

/** `exactSig` — compared against byte 0, so leading whitespace defeats it. */
function exactSig(signature: string, contentType: string): SniffSig {
  const bytes = Buffer.from(signature, 'latin1');
  // `bytes.length` bounds the source range too: Node's compare orders by length
  // once the common prefix is equal, which would reject every real file.
  return {
    match: (data) => (data.length >= bytes.length && data.compare(bytes, 0, bytes.length, 0, bytes.length) === 0 ? contentType : ''),
  };
}

/** `maskedSig` — every byte must agree where the mask has a bit set. */
function maskedSig(pattern: string, mask: string, contentType: string, skipWs = false): SniffSig {
  const bytes = Buffer.from(pattern, 'latin1');
  const maskBytes = Buffer.from(mask, 'latin1');
  return {
    match: (data, firstNonWs) => {
      const body = skipWs ? data.subarray(firstNonWs) : data;
      if (bytes.length !== maskBytes.length || body.length < bytes.length) return '';
      for (let index = 0; index < bytes.length; index += 1) {
        if ((body[index] & maskBytes[index]) !== bytes[index]) return '';
      }
      return contentType;
    },
  };
}

/** `htmlSig` — case-insensitive prefix, then a tag-terminating byte. */
function htmlSig(prefix: string): SniffSig {
  return {
    match: (data, firstNonWs) => {
      const body = data.subarray(firstNonWs);
      if (body.length < prefix.length + 1) return '';
      for (let index = 0; index < prefix.length; index += 1) {
        const wanted = prefix.charCodeAt(index);
        const actual = wanted >= 0x41 && wanted <= 0x5a ? body[index] & 0xdf : body[index];
        if (wanted !== actual) return '';
      }
      return isTagTerminator(body[prefix.length]) ? 'text/html; charset=utf-8' : '';
    },
  };
}

/** `mp4Sig` — an `ftyp` box whose brand list contains `mp4`. */
function mp4Sig(): SniffSig {
  return {
    match: (data) => {
      if (data.length < 12) return '';
      const boxSize = data.readUInt32BE(0);
      if (data.length < boxSize || boxSize % 4 !== 0) return '';
      if (data.compare(Buffer.from('ftyp', 'latin1'), 0, 4, 4, 8) !== 0) return '';
      // The major brand at offset 12 is the version field, not a compatible brand.
      for (let start = 8; start < boxSize; start += 4) {
        if (start === 12) continue;
        if (data.compare(Buffer.from('mp4', 'latin1'), 0, 3, start, start + 3) === 0) return 'video/mp4';
      }
      return '';
    },
  };
}

/** `textSig` — last resort: no forbidden byte means the payload is text. */
function textSig(): SniffSig {
  return {
    match: (data, firstNonWs) => {
      for (let index = firstNonWs; index < data.length; index += 1) {
        const byte = data[index];
        if (
          byte <= 0x08 ||
          byte === 0x0b ||
          (byte >= 0x0e && byte <= 0x1a) ||
          (byte >= 0x1c && byte <= 0x1f)
        ) {
          return '';
        }
      }
      return 'text/plain; charset=utf-8';
    },
  };
}

/** `sniffSignatures`, in the original implementation's order because the first match wins. */
const SNIFF_SIGNATURES: SniffSig[] = [
  htmlSig('<!DOCTYPE HTML'),
  htmlSig('<HTML'),
  htmlSig('<HEAD'),
  htmlSig('<SCRIPT'),
  htmlSig('<IFRAME'),
  htmlSig('<H1'),
  htmlSig('<DIV'),
  htmlSig('<FONT'),
  htmlSig('<TABLE'),
  htmlSig('<A'),
  htmlSig('<STYLE'),
  htmlSig('<TITLE'),
  htmlSig('<B'),
  htmlSig('<BODY'),
  htmlSig('<BR'),
  htmlSig('<P'),
  htmlSig('<!--'),
  maskedSig('<?xml', '\xff\xff\xff\xff\xff', 'text/xml; charset=utf-8', true),
  exactSig('%PDF-', 'application/pdf'),
  exactSig('%!PS-Adobe-', 'application/postscript'),
  // UTF byte-order marks.
  maskedSig('\xfe\xff\x00\x00', '\xff\xff\x00\x00', 'text/plain; charset=utf-16be'),
  maskedSig('\xff\xfe\x00\x00', '\xff\xff\x00\x00', 'text/plain; charset=utf-16le'),
  maskedSig('\xef\xbb\xbf\x00', '\xff\xff\xff\x00', 'text/plain; charset=utf-8'),
  exactSig('\x00\x00\x01\x00', 'image/x-icon'),
  exactSig('\x00\x00\x02\x00', 'image/x-icon'),
  exactSig('BM', 'image/bmp'),
  exactSig('GIF87a', 'image/gif'),
  exactSig('GIF89a', 'image/gif'),
  maskedSig('RIFF\x00\x00\x00\x00WEBPVP', '\xff\xff\xff\xff\x00\x00\x00\x00\xff\xff\xff\xff\xff\xff', 'image/webp'),
  exactSig('\x89PNG\r\n\x1a\n', 'image/png'),
  exactSig('\xff\xd8\xff', 'image/jpeg'),
  // Audio and video, in the order prescribed by the specification.
  maskedSig('FORM\x00\x00\x00\x00AIFF', '\xff\xff\xff\xff\x00\x00\x00\x00\xff\xff\xff\xff', 'audio/aiff'),
  maskedSig('ID3', '\xff\xff\xff', 'audio/mpeg'),
  maskedSig('OggS\x00', '\xff\xff\xff\xff\xff', 'application/ogg'),
  maskedSig('MThd\x00\x00\x00\x06', '\xff\xff\xff\xff\xff\xff\xff\xff', 'audio/midi'),
  maskedSig('RIFF\x00\x00\x00\x00AVI ', '\xff\xff\xff\xff\x00\x00\x00\x00\xff\xff\xff\xff', 'video/avi'),
  maskedSig('RIFF\x00\x00\x00\x00WAVE', '\xff\xff\xff\xff\x00\x00\x00\x00\xff\xff\xff\xff', 'audio/wave'),
  mp4Sig(),
  exactSig('\x1a\x45\xdf\xa3', 'video/webm'),
  // Fonts: 34 null bytes then "LP" (or the \x0f\x0f pair) is an EOT font.
  maskedSig(
    '\x00'.repeat(34) + 'LP',
    '\x00'.repeat(34) + '\xff\xff',
    'application/vnd.ms-fontobject',
  ),
  exactSig('\x00\x01\x00\x00', 'font/ttf'),
  exactSig('OTTO', 'font/otf'),
  exactSig('ttcf', 'font/collection'),
  exactSig('wOFF', 'font/woff'),
  exactSig('wOF2', 'font/woff2'),
  exactSig('\x1f\x8b\x08', 'application/x-gzip'),
  exactSig('PK\x03\x04', 'application/zip'),
  // RAR follows rarlab.com/technote.htm#rarsign rather than the spec's signature.
  exactSig('Rar!\x1a\x07\x00', 'application/x-rar-compressed'),
  exactSig('Rar!\x1a\x07\x01\x00', 'application/x-rar-compressed'),
  exactSig('\x00\x61\x73\x6d', 'application/wasm'),
  textSig(),
];

/** `http.DetectContentType` — always returns a MIME type. */
export function detectContentType(data: Buffer): string {
  const sniffed = data.length > SNIFF_LEN ? data.subarray(0, SNIFF_LEN) : data;
  let firstNonWs = 0;
  while (firstNonWs < sniffed.length && isWs(sniffed[firstNonWs])) firstNonWs += 1;
  for (const sig of SNIFF_SIGNATURES) {
    const contentType = sig.match(sniffed, firstNonWs);
    if (contentType !== '') return contentType;
  }
  return 'application/octet-stream';
}
