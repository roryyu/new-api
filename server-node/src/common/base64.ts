/**
 * `encoding/base64.StdEncoding` — the accept set the original implementation's decoder implements.
 *
 * The gateway decodes client-supplied image, audio and file payloads with it, so
 * the two behaviours that leak into responses are kept: a payload the original implementation rejects must
 * fail here rather than decode to different bytes, and the failure text is
 * `illegal base64 data at input byte N` because callers wrap it into a relay error
 * an operator reads.
 *
 * Node's `Buffer.from(value, 'base64')` ignores everything invalid, so validation
 * happens first. Like the original implementation, carriage returns and newlines are skipped inside the
 * encoded text (a MIME-part wrapped payload still decodes) but no other whitespace
 * is tolerated; like the non-`Strict()` decoder, unused bits in the final group
 * are ignored rather than reported.
 */

const ALPHABET = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/');

/**
 * The byte offset the original implementation would report for an invalid string, or -1 when the text is
 * a well-formed padded base64 payload.
 */
function firstIllegalByte(text: string): number {
  let positionInGroup = 0;
  let groupStart = 0;
  let paddingSeen = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\r' || char === '\n') continue;
    if (char === '=') {
      // Padding only fills the last one or two slots of a four-byte quantum.
      if (positionInGroup < 2) return index;
      paddingSeen = true;
      positionInGroup += 1;
      if (positionInGroup === 4) {
        positionInGroup = 0;
        paddingSeen = false;
      }
      continue;
    }
    if (paddingSeen) return index; // data after padding
    if (!ALPHABET.has(char)) return index;
    if (positionInGroup === 0) groupStart = index;
    positionInGroup += 1;
    if (positionInGroup === 4) positionInGroup = 0;
  }
  return positionInGroup === 0 ? -1 : groupStart; // a truncated final quantum
}

/** `base64.StdEncoding.EncodeToString`. */
export function encodeStdBase64(data: Buffer): string {
  return data.toString('base64');
}

/** `base64.StdEncoding.DecodeString`, throwing the original implementation's `CorruptInputError` text. */
export function decodeStdBase64(value: string): Buffer {
  const illegalAt = firstIllegalByte(value);
  if (illegalAt >= 0) throw new Error(`illegal base64 data at input byte ${illegalAt}`);
  return Buffer.from(value.replace(/[\r\n]/g, ''), 'base64');
}
