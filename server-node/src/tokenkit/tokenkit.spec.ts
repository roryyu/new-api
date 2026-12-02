import { describe, expect, it } from '@jest/globals';
import { encode as encodeCl100k } from 'gpt-tokenizer/cjs/encoding/cl100k_base';
import { encode as encodeO200k } from 'gpt-tokenizer/cjs/encoding/o200k_base';
import { estimate, estimateFamily } from './estimate';
import { Family, modelFamily } from './family';
import { count } from './tokenizer';

// Transcribed from tokenkit/tokenkit_test.go.
describe('modelFamily', () => {
  it.each([
    ['claude-3-5-sonnet-20240620', Family.Claude],
    ['claude-sonnet-4-20250514', Family.Claude],
    ['claude-sonnet-4-5-20250929', Family.Claude],
    ['claude-haiku-4-5', Family.Claude],
    ['claude-sonnet-4-6', Family.Claude],
    // Claude Opus 4.7 introduced the tokenizer every later Claude model uses.
    ['claude-opus-4-7', Family.Claude47],
    ['claude-opus-4-7@20260416', Family.Claude47],
    ['us.anthropic.claude-opus-4-7-v1:0', Family.Claude47],
    ['claude-sonnet-5', Family.Claude47],
    ['claude-fable-5-1', Family.Claude47],
    ['Claude-Opus-5-5', Family.Claude47],
    ['claude-mythos-preview', Family.Claude47],
    ['gemini-3.7-flash', Family.Gemini],
    ['gpt-5.6-sol', Family.OpenAI],
    ['gpt-6-astra', Family.OpenAI],
    ['o3-mini', Family.OpenAI],
    ['deepseek-v4', Family.Unknown],
  ] as Array<[string, Family]>)('%s', (model, want) => {
    expect(modelFamily(model)).toBe(want);
  });
});

describe('estimate', () => {
  const text = 'func main() {\n\tfmt.Println("统计 token", 42)\n}\nSee https://example.com/a?b=1';

  it('uses the weights of each family', () => {
    expect(estimateFamily(Family.Claude, text)).not.toBe(estimateFamily(Family.Claude47, text));
    expect(estimateFamily(Family.Claude, text)).toBe(estimate('claude-haiku-4-5', text));
    expect(estimateFamily(Family.Claude47, text)).toBe(estimate('claude-sonnet-5', text));
    expect(estimateFamily(Family.Unknown, text)).toBe(estimate('deepseek-v4', text));
    expect(estimateFamily(Family.Unknown, text)).toBe(estimateFamily('other' as Family, text));
    expect(estimate('claude-sonnet-5', '')).toBe(0);
  });
});

describe('count', () => {
  const text = '大语言模型按 token 计费；Large language models bill by token. 🙂';

  // Anchors from the published tiktoken encodings, so the library under the
  // port is real BPE rather than a stand-in.
  it('matches the published o200k_base and cl100k_base vectors', () => {
    expect(encodeO200k('hello world')).toEqual([24912, 2375]);
    expect(encodeCl100k('hello world')).toEqual([15339, 1917]);
    expect(encodeO200k(text).length).not.toBe(encodeCl100k(text).length);
  });

  it('uses tiktoken for OpenAI models and the estimator otherwise', () => {
    const o200k = encodeO200k(text).length;
    const cl100k = encodeCl100k(text).length;
    expect(count('gpt-5.6-sol', text)).toBe(o200k);
    expect(count('gpt-6-astra', text)).toBe(o200k);
    expect(count('gpt-4o-mini', text)).toBe(o200k);
    expect(count('gpt-4', text)).toBe(cl100k);
    expect(count('gpt-3.5-turbo', text)).toBe(cl100k);
    expect(count('claude-sonnet-5', text)).toBe(estimate('claude-sonnet-5', text));
    expect(count('gpt-4', '')).toBe(0);
  });

  // Long runs without separators are cut before encoding so BPE stays linear;
  // ordinary text is counted exactly and cut runs stay within 0.5%.
  it('cuts only long runs', () => {
    const ordinary = 'func main() {\n\tfmt.Println("统计 token，按模型计费。", 42)\n}\n| a | b |\n|---|---|\n'.repeat(200);
    expect(count('gpt-5.6-sol', ordinary)).toBe(encodeO200k(ordinary).length);

    const cjk = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919) % (0x9fa5 - 0x4e00)))).join('');
    for (const run of [cjk, 'token'.repeat(2000), `a${' '.repeat(10000)}b`, '='.repeat(10000)]) {
      const exact = encodeO200k(run).length;
      const got = count('gpt-5.6-sol', run);
      expect(Math.abs(got - exact) / exact).toBeLessThanOrEqual(0.005);
    }
  });
});
