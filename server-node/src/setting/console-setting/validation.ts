/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/

/**
 * The checks an administrator's
 * console JSON must pass before `controller.UpdateOption` persists it. The
 * values reach the public status page as links, colours and free text, so this
 * is the boundary that keeps a malformed or script-bearing entry out of every
 * visitor's page instead of only out of the editor.
 */

import { unmarshal } from '../../common/json';
import { newMessage } from '../../common/message';

/** `console_setting.urlRegex` — scheme, host or IPv4, optional port and path. */
const URL_PATTERN =
  /^https?:\/\/(?:(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?|(?:25[0-5]|2[0-4]\d|[01]?\d\d?\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?))(?::[0-9]{1,5})?(?:\/.*)?$/;

/** `console_setting.slugRegex` */
const SLUG_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** `time.Parse(time.RFC3339, …)`: the zone offset is required, not optional. */
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** `console_setting.dangerousChars`, compared case-insensitively as the original implementation does. */
const DANGEROUS_CHARS = ['<script', '<iframe', 'javascript:', 'onload=', 'onerror=', 'onclick='];

/** `console_setting.validColors` */
const VALID_COLORS = new Set([
  'blue', 'green', 'cyan', 'purple', 'pink', 'red', 'orange', 'amber', 'yellow', 'lime',
  'light-green', 'teal', 'light-blue', 'indigo', 'violet', 'grey', 'slate',
]);

/** The `type` values an announcement may carry. */
const VALID_ANNOUNCEMENT_TYPES = new Set(['default', 'ongoing', 'success', 'warning', 'error']);

interface ConsoleListRules {
  /** The `parseJSONArray` failure key for this list. */
  formatErrorKey: string;
  /** `len(list) > maxEntries`. */
  maxEntries: number;
  /** The `<Name> cannot exceed N entries` key, which takes no parameter. */
  tooManyEntriesKey: string;
}

const API_INFO_RULES: ConsoleListRules = {
  formatErrorKey: 'Invalid API info format: {{error}}',
  maxEntries: 50,
  tooManyEntriesKey: 'API info cannot exceed 50 entries',
};
const ANNOUNCEMENT_RULES: ConsoleListRules = {
  formatErrorKey: 'Invalid announcements format: {{error}}',
  maxEntries: 100,
  tooManyEntriesKey: 'Announcements cannot exceed 100 entries',
};
const FAQ_RULES: ConsoleListRules = {
  formatErrorKey: 'Invalid FAQ format: {{error}}',
  maxEntries: 100,
  tooManyEntriesKey: 'FAQ cannot exceed 100 entries',
};
const UPTIME_KUMA_RULES: ConsoleListRules = {
  formatErrorKey: 'Invalid Uptime Kuma group settings format: {{error}}',
  maxEntries: 20,
  tooManyEntriesKey: 'Uptime Kuma groups cannot exceed 20 entries',
};

/**
 * `console_setting.itemMessages` — the URL and content checks are shared by the
 * API info and Uptime Kuma lists and differ only in their wording.
 */
interface ItemMessages {
  invalidUrl: string;
  unsafeContent: string;
}

const API_INFO_MESSAGES: ItemMessages = {
  invalidUrl: 'API info #{{index}} has an invalid URL format',
  unsafeContent: 'API info #{{index}} contains disallowed content',
};

const GROUP_MESSAGES: ItemMessages = {
  invalidUrl: 'Group #{{index}} has an invalid URL format',
  unsafeContent: 'Group #{{index}} contains disallowed content',
};

/** `console_setting.ValidateConsoleSettings` — throws the message the original implementation returns. */
export function validateConsoleSettings(settingsStr: string, settingType: string): void {
  if (settingsStr === '') return;
  switch (settingType) {
    case 'ApiInfo':
      validateApiInfo(settingsStr);
      return;
    case 'Announcements':
      validateAnnouncements(settingsStr);
      return;
    case 'FAQ':
      validateFaq(settingsStr);
      return;
    case 'UptimeKumaGroups':
      validateUptimeKumaGroups(settingsStr);
      return;
    default:
      throw newMessage('Unknown setting type: {{type}}', { type: settingType });
  }
}

function validateApiInfo(apiInfoStr: string): void {
  const list = parseJsonList(apiInfoStr, API_INFO_RULES);
  for (const [index, apiInfo] of list.entries()) {
    const position = index + 1;
    const url = requireText(apiInfo, 'url', 'API info #{{index}} is missing the URL field', position);
    const route = requireText(apiInfo, 'route', 'API info #{{index}} is missing the route description field', position);
    const description = requireText(apiInfo, 'description', 'API info #{{index}} is missing the description field', position);
    const color = requireText(apiInfo, 'color', 'API info #{{index}} is missing the color field', position);

    validateUrl(url, position, API_INFO_MESSAGES);
    limitCharacters(url, 500, 'API info #{{index}} URL cannot exceed 500 characters', position);
    limitCharacters(route, 100, 'API info #{{index}} route description cannot exceed 100 characters', position);
    limitCharacters(description, 200, 'API info #{{index}} description cannot exceed 200 characters', position);

    if (!VALID_COLORS.has(color)) {
      throw newMessage('API info #{{index}} has an invalid color value', { index: position });
    }
    checkDangerousContent(description, position, API_INFO_MESSAGES);
    checkDangerousContent(route, position, API_INFO_MESSAGES);
  }
}

function validateAnnouncements(announcementsStr: string): void {
  const list = parseJsonList(announcementsStr, ANNOUNCEMENT_RULES);
  for (const [index, announcement] of list.entries()) {
    const position = index + 1;
    const content = requireText(announcement, 'content', 'Announcement #{{index}} is missing the content field', position);
    if (!Object.hasOwn(announcement, 'publishDate')) {
      throw newMessage('Announcement #{{index}} is missing the publish date field', { index: position });
    }
    const publishDate = announcement['publishDate'];
    if (typeof publishDate !== 'string' || publishDate === '') {
      throw newMessage('Announcement #{{index}} publish date cannot be empty', { index: position });
    }
    if (!RFC3339_PATTERN.test(publishDate) || Number.isNaN(Date.parse(publishDate))) {
      throw newMessage('Announcement #{{index}} has an invalid publish date format', { index: position });
    }
    const type = announcement['type'];
    if (typeof type === 'string' && !VALID_ANNOUNCEMENT_TYPES.has(type)) {
      throw newMessage('Announcement #{{index}} has an invalid type value', { index: position });
    }
    limitCharacters(content, 500, 'Announcement #{{index}} content cannot exceed 500 characters', position);
    const extra = announcement['extra'];
    if (typeof extra === 'string') {
      limitCharacters(extra, 100, 'Announcement #{{index}} note cannot exceed 100 characters', position);
    }
  }
}

function validateFaq(faqStr: string): void {
  const list = parseJsonList(faqStr, FAQ_RULES);
  for (const [index, faq] of list.entries()) {
    const position = index + 1;
    const question = requireText(faq, 'question', 'FAQ #{{index}} is missing the question field', position);
    const answer = requireText(faq, 'answer', 'FAQ #{{index}} is missing the answer field', position);
    limitCharacters(question, 200, 'FAQ #{{index}} question cannot exceed 200 characters', position);
    limitCharacters(answer, 1000, 'FAQ #{{index}} answer cannot exceed 1000 characters', position);
  }
}

function validateUptimeKumaGroups(groupsStr: string): void {
  const groups = parseJsonList(groupsStr, UPTIME_KUMA_RULES);
  const seenNames = new Set<string>();
  for (const [index, group] of groups.entries()) {
    const position = index + 1;
    const categoryName = requireText(group, 'categoryName', 'Group #{{index}} is missing the category name field', position);
    if (seenNames.has(categoryName)) {
      throw newMessage('Group #{{index}} category name duplicates another group', { index: position });
    }
    seenNames.add(categoryName);
    const url = requireText(group, 'url', 'Group #{{index}} is missing the URL field', position);
    const slug = requireText(group, 'slug', 'Group #{{index}} is missing the slug field', position);
    const descriptionValue = group['description'];
    const description = typeof descriptionValue === 'string' ? descriptionValue : '';

    validateUrl(url, position, GROUP_MESSAGES);
    limitCharacters(categoryName, 50, 'Group #{{index}} category name cannot exceed 50 characters', position);
    limitCharacters(url, 500, 'Group #{{index}} URL cannot exceed 500 characters', position);
    limitCharacters(slug, 100, 'Group #{{index}} slug cannot exceed 100 characters', position);
    limitCharacters(description, 200, 'Group #{{index}} description cannot exceed 200 characters', position);

    if (!SLUG_PATTERN.test(slug)) {
      throw newMessage('Group #{{index}} slug can only contain letters, numbers, underscores and hyphens', { index: position });
    }
    checkDangerousContent(description, position, GROUP_MESSAGES);
    checkDangerousContent(categoryName, position, GROUP_MESSAGES);
  }
}

/**
 * `console_setting.parseJSONArray` plus the entry cap. A value that is not an
 * array of objects is the same format failure the original implementation reports from `json.Unmarshal`
 * into `[]map[string]any`.
 */
function parseJsonList(jsonStr: string, rules: ConsoleListRules): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = unmarshal(jsonStr);
  } catch (error) {
    throw newMessage(rules.formatErrorKey, { error: error instanceof Error ? error.message : String(error) });
  }
  const isObjectList = Array.isArray(parsed)
    && parsed.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item));
  if (!isObjectList) throw newMessage(rules.formatErrorKey, { error: 'json is not an array of objects' });
  const list = parsed as Record<string, unknown>[];
  if (list.length > rules.maxEntries) throw newMessage(rules.tooManyEntriesKey);
  return list;
}

/** A field the original implementation reads with `value, ok:= item[key].(string)` and requires non-empty. */
function requireText(item: Record<string, unknown>, field: string, messageKey: string, index: number): string {
  const value = item[field];
  if (typeof value !== 'string' || value === '') throw newMessage(messageKey, { index });
  return value;
}

/** `console_setting.validateURL` */
function validateUrl(urlStr: string, index: number, messages: ItemMessages): void {
  if (!URL_PATTERN.test(urlStr)) throw newMessage(messages.invalidUrl, { index });
}

/**
 * `console_setting.exceedsMaxCharacters`, which counts UTF-16 code units — the
 * same units a JavaScript string length reports.
 */
function limitCharacters(value: string, max: number, messageKey: string, index: number): void {
  if (value.length > max) throw newMessage(messageKey, { index });
}

/** `console_setting.checkDangerousContent` */
function checkDangerousContent(content: string, index: number, messages: ItemMessages): void {
  const lower = content.toLowerCase();
  if (DANGEROUS_CHARS.some((dangerous) => lower.includes(dangerous))) {
    throw newMessage(messages.unsafeContent, { index });
  }
}
