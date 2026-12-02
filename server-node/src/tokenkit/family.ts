/**
 * Port of the model-family half of `tokenkit/tokenkit.go`.
 */

export enum Family {
  OpenAI = 'openai',
  Claude = 'claude',
  /** Claude Opus 4.7 and later, including Claude 5, Fable, and Mythos. */
  Claude47 = 'claude4.7',
  Gemini = 'gemini',
  Unknown = 'unknown',
}

const OPENAI_MARKERS = ['gpt-', 'o1', 'o3', 'o4', 'chatgpt'];

/**
 * Classify a model name case-insensitively. Vendor prefixes and date suffixes
 * are allowed, for example `us.anthropic.claude-opus-4-7-v1:0`.
 */
export function modelFamily(model: string): Family {
  const name = model.toLowerCase();
  if (name.includes('gemini')) return Family.Gemini;
  if (name.includes('claude')) {
    return claudeUsesOpus47Tokenizer(name) ? Family.Claude47 : Family.Claude;
  }
  if (OPENAI_MARKERS.some((marker) => name.includes(marker))) return Family.OpenAI;
  return Family.Unknown;
}

/**
 * Whether a lower-cased Claude model name uses the tokenizer and
 * high-resolution image tier introduced with Claude Opus 4.7. Names without a
 * version are treated as new.
 */
export function claudeUsesOpus47Tokenizer(model: string): boolean {
  const version = modelVersion(model, 'claude-');
  if (version === null) return true;
  return version.major > 4 || (version.major === 4 && version.minor >= 7);
}

export interface ModelVersion {
  major: number;
  minor: number;
}

/**
 * Read the first one- or two-digit version numbers after `prefix`, skipping
 * family names (`claude-opus-4-7`, `gemini-3.7-flash`). A date such as
 * `20250929` ends the version, because it carries more than two digits.
 */
export function modelVersion(model: string, prefix: string): ModelVersion | null {
  const index = model.indexOf(prefix);
  if (index < 0) return null;
  const name = model.slice(index + prefix.length);
  const version: number[] = [];
  for (const part of name.split(/[-.]/)) {
    if (part === '') continue;
    const digits = leadingDigitCount(part);
    if (digits === 0 || digits > 2) {
      if (version.length > 0) break;
      continue;
    }
    version.push(Number.parseInt(part.slice(0, digits), 10));
    if (version.length === 2 || digits < part.length) break;
  }
  if (version.length === 0) return null;
  return { major: version[0], minor: version.length > 1 ? version[1] : 0 };
}

function leadingDigitCount(part: string): number {
  let count = 0;
  while (count < part.length && part.charCodeAt(count) >= 48 && part.charCodeAt(count) <= 57) count++;
  return count;
}
