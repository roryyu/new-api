/**
 * The `setting/console_setting.ValidateConsoleSettings` contract, asserted at the
 * validator boundary because `controller.UpdateOption` is the only place these
 * JSON lists are checked before they reach every visitor's status page. Each case
 * names the message key the console renders, so a reworded key fails here instead
 * of silently changing what an administrator sees.
 */

import { describe, expect, it } from '@jest/globals';

import { messageText, type Message } from '../../common/message';
import { validateConsoleSettings } from './validation';

function capture(run: () => void): Message | null {
  try {
    run();
    return null;
  } catch (error) {
    return error as Message;
  }
}

const validApiInfo = JSON.stringify([
  { url: 'https://api.example.com/v1', route: 'Chat completions', description: 'Standard chat API', color: 'blue' },
]);
const validAnnouncements = JSON.stringify([
  { content: 'Scheduled maintenance', publishDate: '2026-01-02T15:04:05Z', type: 'warning', extra: '02:00 UTC' },
]);
const validFaq = JSON.stringify([{ question: 'How do I top up?', answer: 'Use the wallet page.' }]);
const validGroups = JSON.stringify([
  { categoryName: 'Core', url: 'https://kuma.example.com', slug: 'core_services-1', description: 'Primary status' },
]);

describe('validateConsoleSettings', () => {
  it('accepts each list type when an entry satisfies every field rule', () => {
    expect(capture(() => validateConsoleSettings(validApiInfo, 'ApiInfo'))).toBeNull();
    expect(capture(() => validateConsoleSettings(validAnnouncements, 'Announcements'))).toBeNull();
    expect(capture(() => validateConsoleSettings(validFaq, 'FAQ'))).toBeNull();
    expect(capture(() => validateConsoleSettings(validGroups, 'UptimeKumaGroups'))).toBeNull();
  });

  it('treats an empty setting as unset and rejects an unknown type', () => {
    expect(capture(() => validateConsoleSettings('', 'ApiInfo'))).toBeNull();
    expect(capture(() => validateConsoleSettings('', 'Nonsense'))).toBeNull();
    expect(messageText(capture(() => validateConsoleSettings('[]', 'Nonsense'))!)).toBe('Unknown setting type: Nonsense');
  });

  it.each([
    { type: 'ApiInfo', value: '[{"url":"https://a.example.com","route":"r","description":"d","color":"magenta"}]', key: 'API info #1 has an invalid color value' },
    { type: 'ApiInfo', value: '[{"url":"ftp://a.example.com","route":"r","description":"d","color":"blue"}]', key: 'API info #1 has an invalid URL format' },
    { type: 'ApiInfo', value: '[{"url":"https://a.example.com","route":"r","color":"blue"}]', key: 'API info #1 is missing the description field' },
    { type: 'ApiInfo', value: '[{"url":"https://a.example.com","route":"<script>alert(1)</script>","description":"d","color":"blue"}]', key: 'API info #1 contains disallowed content' },
    { type: 'ApiInfo', value: '[{"url":"https://a.example.com","description":"d","color":"blue"}]', key: 'API info #1 is missing the route description field' },
    { type: 'Announcements', value: '[{"content":"c","publishDate":"2026-01-02"}]', key: 'Announcement #1 has an invalid publish date format' },
    { type: 'Announcements', value: '[{"content":"c","publishDate":"","type":"default"}]', key: 'Announcement #1 publish date cannot be empty' },
    { type: 'Announcements', value: '[{"content":"c","publishDate":"2026-01-02T15:04:05Z","type":"urgent"}]', key: 'Announcement #1 has an invalid type value' },
    { type: 'Announcements', value: '[{"content":"c"}]', key: 'Announcement #1 is missing the publish date field' },
    { type: 'Announcements', value: '[{"content":"' + 'x'.repeat(501) + '","publishDate":"2026-01-02T15:04:05Z"}]', key: 'Announcement #1 content cannot exceed 500 characters' },
    { type: 'FAQ', value: '[{"question":"q"}]', key: 'FAQ #1 is missing the answer field' },
    { type: 'FAQ', value: '[{"question":"' + 'q'.repeat(201) + '","answer":"a"}]', key: 'FAQ #1 question cannot exceed 200 characters' },
    { type: 'UptimeKumaGroups', value: '[{"categoryName":"A","url":"https://a.example.com","slug":"a-b!"}]', key: 'Group #1 slug can only contain letters, numbers, underscores and hyphens' },
    { type: 'UptimeKumaGroups', value: '[{"categoryName":"A","url":"https://a.example.com","slug":"a"},{"categoryName":"A","url":"https://b.example.com","slug":"b"}]', key: 'Group #2 category name duplicates another group' },
    { type: 'UptimeKumaGroups', value: '[{"url":"https://a.example.com","slug":"a"}]', key: 'Group #1 is missing the category name field' },
    { type: 'UptimeKumaGroups', value: '[{"categoryName":"onLoad= A","url":"https://a.example.com","slug":"a"}]', key: 'Group #1 contains disallowed content' },
  ])('rejects $type entry with $key', ({ type, value, key }) => {
    const message = capture(() => validateConsoleSettings(value, type));
    expect(message).not.toBeNull();
    expect(messageText(message!)).toBe(key);
  });

  it('applies the entry cap after the per-entry rules of the same list', () => {
    const tooMany = JSON.stringify(Array.from({ length: 51 }, () => ({ url: 'x' })));
    expect(messageText(capture(() => validateConsoleSettings(tooMany, 'ApiInfo'))!)).toBe('API info cannot exceed 50 entries');

    const notAList = JSON.stringify({ url: 'https://a.example.com' });
    const message = capture(() => validateConsoleSettings(notAList, 'ApiInfo'))!;
    expect(message.key).toBe('Invalid API info format: {{error}}');
    expect(message.params).toEqual({ error: 'json is not an array of objects' });
  });

  it('counts characters the way the original implementation does, by UTF-16 code units', () => {
    // 101 astral characters are 202 units, past the 200-unit FAQ question cap.
    const value = JSON.stringify([{ question: '😀'.repeat(101), answer: 'a' }]);
    expect(messageText(capture(() => validateConsoleSettings(value, 'FAQ'))!)).toBe('FAQ #1 question cannot exceed 200 characters');
  });
});
