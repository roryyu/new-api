/**
 * Image decoding helpers — the header readers the
 * gateway uses to learn an image's dimensions without decoding a pixel.
 *
 * The original implementation composes `image.DecodeConfig` (with the gif, jpeg and png decoders linked
 * in), `webp.DecodeConfig` and its own ISOBMFF walk for HEIF/HEIC. Those return
 * only `image.Config`, so the width, height and format name are all that can
 * matter to the caller: the gateway uses them for image token counting, for the
 * size limits it sends upstream, and for the `image/<format>` MIME type it
 * reports when a response header gave nothing better.
 *
 * Each reader mirrors the standard-library accept set, including where the original implementation is
 * stricter than a casual parser: a GIF must open with `GIF87a`/`GIF89a`, a PNG
 * must have a 13-byte `IHDR` as its first chunk, a JPEG walks segments until it
 * reaches an SOF, and an `ff d8`-only prefix is not an image. The original implementation also validates
 * the color model and bit depth it would decode with; the port skips that, as
 * nothing downstream reads a color space, only the dimensions.
 *
 * One documented divergence: `the reference WebP decoder` reports an error for a
 * `VP8X` extended header, while this reader takes the canvas size it states. The
 * values agree for every file the original implementation accepts, and a `VP8X` file whose real size is
 * known bills and routes more accurately than one guessed as octet-stream.
 */

import type { ImageConfig } from '../relaykit/types/file-source';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_SIGNATURES = ['GIF87a', 'GIF89a'];

/** `image/png.DecodeConfig`: the signature plus an `IHDR` chunk carrying the size. */
function decodePngConfig(data: Buffer): ImageConfig | null {
  // The source range is bounded explicitly: Node's compare orders by length once
  // the common prefix matches, so a whole file would never equal its signature.
  if (data.length < 24 || data.compare(PNG_SIGNATURE, 0, 8, 0, 8) !== 0) return null;
  // `readHeader` requires a 13-byte IHDR payload, and the original implementation rejects a size above
  // 2^30-1 as "invalid image size".
  if (data.readUInt32BE(8) !== 13) return null;
  if (data.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width > 2 ** 30 - 1 || height > 2 ** 30 - 1) return null;
  return { width, height, format: 'png' };
}

/** `image/jpeg.DecodeConfig`: skip segments until an SOF states the size. */
function decodeJpegConfig(data: Buffer): ImageConfig | null {
  if (data.length < 2 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < data.length) {
    if (data[offset] !== 0xff) return null; // The original implementation expects the next marker, not raw data
    const marker = data[offset + 1];
    if (marker === 0xff) {
      offset += 1; // a run of 0xff fill bytes precedes the real marker
      continue;
    }
    offset += 2;
    // Standalone markers carry no length: TEM, RSTn, SOI and EOI.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9 || marker === 0xda) return null; // EOI or start of scan, no SOF seen
      continue;
    }
    if (offset + 2 > data.length) return null;
    const segmentLength = data.readUInt16BE(offset);
    // SOF0..SOF15 except DHT (0xc4), JPEG extended process (0xc8) and DAC (0xcc).
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      if (offset + 7 > data.length) return null;
      return {
        width: data.readUInt16BE(offset + 5),
        height: data.readUInt16BE(offset + 3),
        format: 'jpeg',
      };
    }
    if (segmentLength < 2) return null;
    offset += segmentLength;
  }
  return null;
}

/** `image/gif.DecodeConfig`: the logical screen descriptor holds a little-endian size. */
function decodeGifConfig(data: Buffer): ImageConfig | null {
  if (data.length < 10) return null;
  if (!GIF_SIGNATURES.includes(data.toString('latin1', 0, 6))) return null;
  return { width: data.readUInt16LE(6), height: data.readUInt16LE(8), format: 'gif' };
}

/**
 * `webp.DecodeConfig`: a RIFF container whose first `VP8 `/`VP8L`/`VP8X` chunk
 * states the canvas. Chunk payloads are padded to an even byte count.
 */
function decodeWebpConfig(data: Buffer): ImageConfig | null {
  if (data.length < 12) return null;
  if (data.toString('latin1', 0, 4) !== 'RIFF') return null;
  if (data.toString('latin1', 8, 12) !== 'WEBP') return null;
  let offset = 12;
  while (offset + 8 <= data.length) {
    const fourCc = data.toString('latin1', offset, offset + 4);
    const chunkSize = data.readUInt32LE(offset + 4);
    const payload = offset + 8;
    if (payload + chunkSize > data.length) return null;
    if (fourCc === 'VP8 ' && chunkSize >= 10) {
      // A keyframe carries a 3-byte start code at 3..5, then two 14-bit sizes.
      return {
        width: data.readUInt16LE(payload + 6) & 0x3fff,
        height: data.readUInt16LE(payload + 8) & 0x3fff,
        format: 'webp',
      };
    }
    if (fourCc === 'VP8L' && chunkSize >= 5) {
      // The signature byte is followed by 14-bit width-1 and height-1 fields.
      const bits = data.readUInt32LE(payload + 1);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, format: 'webp' };
    }
    if (fourCc === 'VP8X' && chunkSize >= 10) {
      // Canvas size is stored minus one in two 24-bit little-endian fields.
      const width = (data[payload + 4] | (data[payload + 5] << 8) | (data[payload + 6] << 16)) + 1;
      const height = (data[payload + 7] | (data[payload + 8] << 8) | (data[payload + 9] << 16)) + 1;
      return { width, height, format: 'webp' };
    }
    offset = payload + chunkSize + (chunkSize % 2);
  }
  return null;
}

/** `detectHEIF`: the ISOBMFF `ftyp` brand, or '' when the data is not HEIF. */
export function detectHeif(data: Buffer): string {
  if (data.length < 12) return '';
  if (data.toString('latin1', 4, 8) !== 'ftyp') return '';
  switch (data.toString('latin1', 8, 12)) {
    case 'heic':
    case 'heix':
    case 'hevc':
    case 'hevx':
    case 'heim':
    case 'heis':
      return 'image/heic';
    case 'mif1':
    case 'msf1':
      return 'image/heif';
    default:
      return '';
  }
}

/** `findISPE`: recurse through container boxes to the `ispe` declaration. */
function findIspe(data: Buffer): { width: number; height: number } | null {
  let offset = 0;
  while (offset + 8 <= data.length) {
    const boxSize = data.readUInt32BE(offset);
    const boxType = data.toString('latin1', offset + 4, offset + 8);
    if (boxSize < 8 || offset + boxSize > data.length) return null;
    const content = data.subarray(offset + 8, offset + boxSize);
    if (boxType === 'iprp' || boxType === 'ipco') {
      const found = findIspe(content);
      if (found !== null) return found;
    } else if (boxType === 'ispe' && content.length >= 12) {
      // `ispe` is a full box: 4 version/flag bytes, then width and height.
      const width = content.readUInt32BE(4);
      const height = content.readUInt32BE(8);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += boxSize;
  }
  return null;
}

/** `parseHEIFDimensions`: walk top-level boxes until the `meta` box is found. */
function parseHeifDimensions(data: Buffer): { width: number; height: number } | null {
  const size = data.length;
  if (size < 12) return null;
  let offset = 0;
  while (offset + 8 <= size) {
    let boxSize = data.readUInt32BE(offset);
    const boxType = data.toString('latin1', offset + 4, offset + 8);
    let headerLength = 8;
    if (boxSize === 1) {
      // 64-bit extended size; beyond 2^53 the value cannot be a real box length.
      if (offset + 16 > size) break;
      boxSize = Number(data.readBigUInt64BE(offset + 8));
      headerLength = 16;
    } else if (boxSize === 0) {
      boxSize = size - offset; // the box runs to the end of the data
    }
    if (boxSize < headerLength || offset + boxSize > size) break;
    if (boxType === 'meta') {
      const metaData = data.subarray(offset + headerLength, offset + boxSize);
      if (metaData.length < 4) return null;
      return findIspe(metaData.subarray(4)); // full-box version/flags header
    }
    offset += boxSize;
  }
  return null;
}

/**
 * `decodeImageConfig`: the format name the original implementation would report plus its dimensions.
 * Throws with the original implementation's two error texts so callers branch on the same messages.
 */
export function decodeImageConfig(data: Buffer): { config: ImageConfig; format: string } {
  for (const decode of [decodePngConfig, decodeJpegConfig, decodeGifConfig]) {
    const config = decode(data);
    if (config !== null) return { config, format: config.format };
  }
  const webp = decodeWebpConfig(data);
  if (webp !== null) return { config: webp, format: 'webp' };
  const heifMime = detectHeif(data);
  if (heifMime !== '') {
    const format = heifMime === 'image/heic' ? 'heic' : 'heif';
    const dimensions = parseHeifDimensions(data);
    if (dimensions === null) throw new Error('failed to decode HEIF/HEIC image dimensions');
    return { config: { width: dimensions.width, height: dimensions.height, format }, format };
  }
  throw new Error('failed to decode image config: unsupported format');
}

/**
 * The subset of `image.DecodeConfig` that `GetFileTypeFromUrl` uses: a format
 * name only for gif, jpeg and png, with no webp or HEIF fallback.
 */
export function decodeStandardImageFormat(data: Buffer): string {
  for (const decode of [decodeGifConfig, decodeJpegConfig, decodePngConfig]) {
    const config = decode(data);
    if (config !== null) return config.format;
  }
  return '';
}
