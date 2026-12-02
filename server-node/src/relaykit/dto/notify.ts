/**
 * `relaykit/dto/notify.go` — a notification the gateway sends out.
 *
 * `content` is a template with `{{value}}` placeholders filled from `values` in
 * order, which is why the pair travels together instead of a finished sentence.
 */

/** `dto.Notify`. */
export interface Notify {
  type: string;
  title: string;
  content: string;
  values: unknown[];
}

/** `dto.ContentValueParam`. */
export const contentValueParam = '{{value}}';

/** `dto.NotifyType*` — which notice this is. */
export const NotifyType = {
  QuotaExceed: 'quota_exceed',
  ChannelUpdate: 'channel_update',
  ChannelTest: 'channel_test',
} as const;

/** `dto.NewNotify`. */
export function newNotify(
  type: string,
  title: string,
  content: string,
  values: unknown[],
): Notify {
  return { type, title, content, values };
}

/**
 * The text a recipient actually sees. Go replaces one occurrence of the
 * placeholder per value, in order (`service/user_notify.go:129-131`), so a
 * template with more placeholders than values keeps the rest as written, and a
 * value renders through `%v`, which prints a nil interface as `<nil>`.
 */
export function fillNotifyContent(content: string, values: readonly unknown[]): string {
  let result = content;
  for (const value of values) {
    const index = result.indexOf(contentValueParam);
    if (index === -1) break;
    result = `${result.slice(0, index)}${formatNotifyValue(value)}${result.slice(index + contentValueParam.length)}`;
  }
  return result;
}

function formatNotifyValue(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  return String(value);
}
