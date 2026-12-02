/**
 * Port of the estimation half of `tokenkit/tokenkit.go`.
 *
 * Weights were calibrated against upstream usage on real agent traffic (Claude
 * Code and Codex sessions). `FamilyUnknown` keeps the earlier OpenAI weights
 * because no other vendor was calibrated.
 */

import { Family, modelFamily } from './family';

interface Weights {
  /** Latin word (each run of letters). */
  word: number;
  /** Each run of digits. */
  number: number;
  /** Each Chinese, Japanese, or Korean character. */
  cjk: number;
  /** Each ordinary punctuation mark. */
  symbol: number;
  /** Each math symbol (∑, ∫, ∂, √, …). */
  mathSymbol: number;
  /** Each URL delimiter (`/ : ? & = ; # %`). */
  urlDelim: number;
  /** Each `@`, which splits words. */
  atSign: number;
  /** Each emoji. */
  emoji: number;
  /** Each newline or tab. */
  newline: number;
  /** Each other whitespace character. */
  space: number;
}

const FAMILY_WEIGHTS: Record<Family, Weights> = {
  [Family.Gemini]: {
    word: 0.89,
    number: 2.42,
    cjk: 0.93,
    symbol: 0.65,
    mathSymbol: 1.05,
    urlDelim: 1.3,
    atSign: 2.5,
    emoji: 1.08,
    newline: 1.28,
    space: 0,
  },
  [Family.Claude]: {
    word: 1.24,
    number: 1.53,
    cjk: 1.38,
    symbol: 0.66,
    mathSymbol: 4.52,
    urlDelim: 0.74,
    atSign: 2.82,
    emoji: 2.6,
    newline: 1.19,
    space: 0.14,
  },
  [Family.Claude47]: {
    word: 1.52,
    number: 1.77,
    cjk: 1.4,
    symbol: 0.89,
    mathSymbol: 4.52,
    urlDelim: 1.45,
    atSign: 2.82,
    emoji: 2.6,
    newline: 1.38,
    space: 0.21,
  },
  [Family.OpenAI]: {
    word: 0.75,
    number: 1.86,
    cjk: 0.96,
    symbol: 0.6,
    mathSymbol: 2.68,
    urlDelim: 0.77,
    atSign: 2,
    emoji: 2.12,
    newline: 0.95,
    space: 0.17,
  },
  [Family.Unknown]: {
    word: 1.02,
    number: 1.55,
    cjk: 0.85,
    symbol: 0.4,
    mathSymbol: 2.68,
    urlDelim: 1,
    atSign: 2,
    emoji: 2.12,
    newline: 0.5,
    space: 0.42,
  },
};

const LETTER = /\p{L}/u;
const NUMBER = /\p{N}/u;
const SPACE = /\p{White_Space}/u;
const MARK = /\p{M}/u;
const HAN = /\p{Script=Han}/u;

const MATH_SYMBOL_LITERAL =
  '∑∫∂√∞≤≥≠≈±×÷∈∉∋∌⊂⊃⊆⊇∪∩∧∨¬∀∃∄∅∆∇∝∟∠∡∢°′″‴⁺⁻⁼⁽⁾ⁿ₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎²³¹⁴⁵⁶⁷⁸⁹⁰';
const URL_DELIM = '/:?&=;#%';

export function estimate(model: string, text: string): number {
  if (text === '') return 0;
  return estimateFamily(modelFamily(model), text);
}

/** Unrecognized families use the `FamilyUnknown` weights. */
export function estimateFamily(family: Family, text: string): number {
  const w = FAMILY_WEIGHTS[family] ?? FAMILY_WEIGHTS[Family.Unknown];
  // none = 0, latin = 1, number = 2
  let run: 0 | 1 | 2 = 0;
  let count = 0;

  for (const char of text) {
    if (SPACE.test(char)) {
      run = 0;
      count += char === '\n' || char === '\t' ? w.newline : w.space;
      continue;
    }
    if (isCJK(char)) {
      run = 0;
      count += w.cjk;
      continue;
    }
    if (isEmoji(char)) {
      run = 0;
      count += w.emoji;
      continue;
    }
    // A run of letters or digits counts once; switching between letters and
    // digits starts a new run.
    if (LETTER.test(char) || NUMBER.test(char)) {
      const next: 1 | 2 = NUMBER.test(char) ? 2 : 1;
      if (run !== next) {
        count += next === 2 ? w.number : w.word;
        run = next;
      }
      continue;
    }
    run = 0;
    if (isMathSymbol(char)) count += w.mathSymbol;
    else if (char === '@') count += w.atSign;
    else if (URL_DELIM.includes(char)) count += w.urlDelim;
    else count += w.symbol;
  }

  return Math.ceil(count);
}

function isCJK(codePoint: string): boolean {
  const r = codePoint.codePointAt(0)!;
  return (
    HAN.test(codePoint) ||
    (r >= 0x3040 && r <= 0x30ff) || // Japanese kana
    (r >= 0xac00 && r <= 0xd7a3) // Korean Hangul syllables
  );
}

function isEmoji(codePoint: string): boolean {
  const r = codePoint.codePointAt(0)!;
  return (
    (r >= 0x1f300 && r <= 0x1f9ff) || // pictographs, emoticons, supplemental symbols
    (r >= 0x2600 && r <= 0x26ff) || // miscellaneous symbols
    (r >= 0x2700 && r <= 0x27bf) || // dingbats
    (r >= 0x1fa00 && r <= 0x1faff) // symbols and pictographs extended-A
  );
}

function isMathSymbol(codePoint: string): boolean {
  if (MATH_SYMBOL_LITERAL.includes(codePoint)) return true;
  const r = codePoint.codePointAt(0)!;
  return (
    (r >= 0x2200 && r <= 0x22ff) || // mathematical operators
    (r >= 0x2a00 && r <= 0x2aff) || // supplemental mathematical operators
    (r >= 0x1d400 && r <= 0x1d7ff) // mathematical alphanumeric symbols
  );
}

/** Exported for the tokenizer's run-classification pass. */
export function isMark(codePoint: string): boolean {
  return MARK.test(codePoint);
}
