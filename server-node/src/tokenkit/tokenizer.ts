/**
 * Port of `tokenkit/tokenizer.go`.
 *
 * GPT and o-series models are counted with real tiktoken BPE (`gpt-tokenizer`),
 * the rest fall back to the weighted estimator. The chunking loop is not an
 * optional performance tweak: it reproduces how Go bounds BPE cost, so a
 * pathological run counts identically on both gateways.
 */

import { encode as encodeCl100k } from 'gpt-tokenizer/cjs/encoding/cl100k_base';
import { encode as encodeO200k } from 'gpt-tokenizer/cjs/encoding/o200k_base';
import { Family, modelFamily } from './family';
import { estimate } from './estimate';

/**
 * Bounds a run of letters, whitespace, or symbols passed to the encoder in one
 * piece. BPE cost grows with the square of a pre-tokenized piece: 100,000
 * Chinese characters without punctuation take about 20 s in one piece. Cutting
 * longer runs keeps counting linear; ordinary text has no such runs, and a cut
 * changes the count only inside the run (under 0.5% for CJK).
 */
const MAX_RUN_BYTES = 1024;

enum RunClass {
  None,
  Letter,
  Number,
  Space,
  Symbol,
}

/** Token count of `text` for `model`; exact for OpenAI models, estimated otherwise. */
export function count(model: string, text: string): number {
  if (text === '') return 0;
  const lowered = model.toLowerCase();
  if (modelFamily(lowered) !== Family.OpenAI) return estimate(lowered, text);
  const encode = usesCl100k(lowered) ? encodeCl100k : encodeO200k;

  let total = 0;
  let start = 0; // UTF-16 index where the current uncounted slice begins
  let runClass = RunClass.None;
  let runStartByte = 0; // UTF-8 byte offset where the current run began
  let bytePos = 0;

  for (let offset = 0; offset < text.length; ) {
    const code = text.codePointAt(offset) as number;
    const units = code > 0xffff ? 2 : 1;
    const rune = units === 2 ? text.slice(offset, offset + 2) : text[offset];
    const classOf = runClassOf(rune);
    if (classOf !== runClass) {
      runClass = classOf;
      runStartByte = bytePos;
    } else if (classOf !== RunClass.Number && bytePos - runStartByte >= MAX_RUN_BYTES) {
      total += encode(text.slice(start, offset)).length;
      start = offset;
      runStartByte = bytePos;
    }
    offset += units;
    bytePos += utf8Length(rune);
  }
  return total + encode(text.slice(start)).length;
}

/**
 * Groups runes the way tiktoken's pre-tokenizer joins them into pieces. Digits
 * are split into groups of three by the encoder itself.
 */
function runClassOf(rune: string): RunClass {
  const code = rune.codePointAt(0) as number;
  if (code < 0x80) {
    if ((code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)) return RunClass.Letter;
    if (code >= 0x30 && code <= 0x39) return RunClass.Number;
    if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return RunClass.Space;
    return RunClass.Symbol;
  }
  if (/[\p{L}\p{M}]/u.test(rune)) return RunClass.Letter;
  if (/\p{N}/u.test(rune)) return RunClass.Number;
  if (/\p{White_Space}/u.test(rune)) return RunClass.Space;
  return RunClass.Symbol;
}

function utf8Length(rune: string): number {
  const code = rune.codePointAt(0) as number;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4;
}

/**
 * Whether an OpenAI model predates o200k_base: GPT-4 (but not GPT-4o, GPT-4.1,
 * or GPT-4.5) and GPT-3.5. Every later model, including GPT-5, GPT-6, and the
 * o-series, uses o200k_base.
 */
function usesCl100k(model: string): boolean {
  const name = model.startsWith('ft:') ? model.slice('ft:'.length) : model;
  return (
    name === 'gpt-4' ||
    name.startsWith('gpt-4-') ||
    name.startsWith('gpt-3.5') ||
    name.startsWith('gpt-35')
  );
}
