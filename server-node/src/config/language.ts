/**
 * Language bootstrap: `DEFAULT_LANGUAGE` picks two independent channels in the
 * The original implementation gateway, and both are reproduced here.
 *
 * - Server log lines: a language starting with "zh" prints the Chinese text of
 *   the lines that have one, from `common/log_text.zh-CN.json`.
 * - Backend message text (client errors, emails, notifications): the fallback
 *   language for a reader who states none.
 */

import { setLogLanguage } from '../common/log-text';
import { setDefaultLanguage } from '../i18n';

export function applyLanguage(defaultLanguage: string): void {
  setLogLanguage(defaultLanguage);
  setDefaultLanguage(defaultLanguage);
}
