import { RE2 } from 're2-wasm';

export interface AffinityRegex {
  test(value: string): boolean;
}

export function compileAffinityRegex(pattern: string): AffinityRegex | null {
  try {
    const expression = new RE2(pattern, 'u');
    return { test: (value) => expression.test(value) };
  } catch {
    return null;
  }
}
