/**
 * Port of `common/log_text.go`.
 *
 * Server log lines are English source text. `log-text.zh-CN.json` holds the
 * Chinese text of the lines that have one, keyed by their English format, and
 * `DEFAULT_LANGUAGE` picks which prints.
 */

import { sprintf } from '../relaykit/kit/go-format';
import zhCN from '../i18n/log-text.zh-CN.json';

let logTexts: Record<string, string> | null = null;

/**
 * Select the language of server log lines. A language starting with "zh" prints
 * the Chinese text; anything else prints English.
 */
export function setLogLanguage(language: string): void {
  logTexts = language.trim().toLowerCase().startsWith('zh') ? (zhCN as Record<string, string>) : null;
}

/**
 * Format a server log line in the selected language. `format` is the English
 * text and the key of its translation.
 */
export function logText(format: string, ...args: unknown[]): string {
  return sprintf(logTexts?.[format] ?? format, ...args);
}
