interface KeywordNode {
  next: Map<number, KeywordNode>;
  fail: KeywordNode | null;
  outputs: number[];
}

interface KeywordMatcher {
  root: KeywordNode;
  longest: number;
  words: string[];
}

interface KeywordListCache {
  value: string;
  matchers: Map<boolean, KeywordMatcher>;
}

const keywordLists = new Map<string, KeywordListCache>();
const MAX_KEYWORD_LISTS = 256;

function lowerRune(character: string): string {
  const lowered = character.toLowerCase();
  return lowered.length > 1 && character === '\u0130' ? 'i' : lowered;
}

function lowerText(value: string): string {
  return [...value].map(lowerRune).join('');
}

function parseWords(value: string, caseSensitive: boolean): { words: string[]; runes: number[][] } {
  const words: string[] = [];
  const runes: number[][] = [];
  const seen = new Set<string>();
  for (const line of value.split('\n')) {
    const original = line.trim();
    if (original === '') continue;
    const word = caseSensitive ? original : lowerText(original);
    if (seen.has(word)) continue;
    seen.add(word);
    words.push(original);
    runes.push([...word].map((character) => character.codePointAt(0) ?? 0));
  }
  return { words, runes };
}

function buildMatcher(words: string[], runes: number[][], longest: number): KeywordMatcher {
  const root: KeywordNode = { next: new Map(), fail: null, outputs: [] };
  for (const [index, word] of runes.entries()) {
    let node = root;
    for (const character of word) {
      let next = node.next.get(character);
      if (next === undefined) {
        next = { next: new Map(), fail: null, outputs: [] };
        node.next.set(character, next);
      }
      node = next;
    }
    node.outputs.push(index);
  }
  const queue: KeywordNode[] = [];
  for (const node of root.next.values()) {
    node.fail = root;
    queue.push(node);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const node = queue[index];
    for (const [character, child] of node.next) {
      let failure = node.fail;
      while (failure !== null && !failure.next.has(character)) failure = failure.fail;
      child.fail = failure?.next.get(character) ?? root;
      child.outputs.push(...child.fail.outputs);
      queue.push(child);
    }
  }
  return { root, longest, words };
}

function find(matcher: KeywordMatcher, text: string, limit: number): string[] {
  if (matcher.root.next.size === 0 || text === '') return [];
  const source = [...text].map((character) => character.codePointAt(0) ?? 0);
  const capacity = Math.max(4096, 2 * matcher.longest);
  const chunk: number[] = [];
  const found = new Set<number>();
  const result: string[] = [];
  let offset = 0;
  while (offset < source.length) {
    while (offset < source.length && chunk.length < capacity) chunk.push(source[offset++]);
    let node = matcher.root;
    for (const character of chunk) {
      while (node !== matcher.root && !node.next.has(character)) node = node.fail ?? matcher.root;
      node = node.next.get(character) ?? matcher.root;
      for (const index of node.outputs) {
        if (found.has(index)) continue;
        found.add(index);
        result.push(matcher.words[index]);
        if (result.length === limit) return result;
      }
    }
    if (offset === source.length) break;
    chunk.splice(0, Math.max(0, chunk.length - (matcher.longest - 1)));
  }
  return result;
}

export function matchKeywords(
  value: string,
  text: string,
  caseSensitive: boolean,
  limit = 32,
  cacheScope?: string,
): string[] {
  let cached = cacheScope === undefined ? undefined : keywordLists.get(cacheScope);
  if (cached === undefined || cached.value !== value) {
    if (cacheScope !== undefined && cached === undefined && keywordLists.size >= MAX_KEYWORD_LISTS) keywordLists.clear();
    cached = { value, matchers: new Map() };
    if (cacheScope !== undefined) keywordLists.set(cacheScope, cached);
  }
  let matcher = cached.matchers.get(caseSensitive);
  if (matcher === undefined) {
    const parsed = parseWords(value, caseSensitive);
    const longest = parsed.runes.reduce((length, word) => Math.max(length, word.length), 0);
    matcher = buildMatcher(parsed.words, parsed.runes, longest);
    cached.matchers.set(caseSensitive, matcher);
  }
  return find(matcher, caseSensitive ? text : lowerText(text), limit);
}
