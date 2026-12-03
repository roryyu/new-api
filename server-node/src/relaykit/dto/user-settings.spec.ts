/**
 * The JSON a user's preferences are stored as, and the read rules that make the
 * pointer fields mean something.
 *
 * The struct is marshaled into the `setting` column, so which keys survive a
 * save is the whole difference between "never chosen"
 * and "chosen off":
 *
 * - `quota_warning_enabled` and `channel_notify_enabled` are `*bool` with
 * omitempty. A chosen `false` must be written, because the original implementation reads
 * a nil pointer as "receive it" (`:6`).
 * - `upstream_model_update_notify_enabled`, `accept_unset_model_ratio_model` and
 *   `record_ip_log` are plain `bool` with omitempty: their off
 *   value stores no key at all, and reading back gives false either way.
 * - `gotify_priority` is an `int` with NO omitempty, so it is the one
 *   scalar always present in the stored JSON, zero included.
 */

import { marshalUserSetting, UserNotifyMethod, type UserSetting } from './user-settings';

/** A stored setting: `gotify_priority` is an int with no omitempty, so the original implementation always has a value for it. */
function setting(values: Partial<UserSetting>): UserSetting {
  return { gotifyPriority: 0,...values };
}

/**
 * `stored` minus `gotify_priority`, which the original implementation always writes.
 * The parameter is the full record type, because leaving a required key out of an
 * object type makes a rest spread copy every key instead of removing one.
 */
function stored(values: Partial<UserSetting>): Record<string, unknown> {
  const marshalled: Record<string, unknown> = marshalUserSetting(setting(values));
  delete marshalled.gotify_priority;
  return marshalled;
}

describe('the stored user preference JSON', () => {
  it('writes only gotify priority for a user who never chose anything', () => {
    expect(marshalUserSetting(setting({}))).toEqual({ gotify_priority: 0 });
  });

  // The three cases of: unset means the root admin
  // receives notices, so an unset flag has to stay distinguishable from a chosen
  // false through the stored JSON alone.
  const switchCases: Array<{ name: string; s: Partial<UserSetting>; expected: Record<string, unknown> }> = [
    {
      name: 'a chosen false is stored as false',
      s: { channelNotifyEnabled: false, quotaWarningEnabled: false },
      expected: { channel_notify_enabled: false, quota_warning_enabled: false },
    },
    {
      name: 'a chosen true is stored as true',
      s: { channelNotifyEnabled: true, quotaWarningEnabled: true },
      expected: { channel_notify_enabled: true, quota_warning_enabled: true },
    },
    { name: 'an unset switch stores nothing', s: {}, expected: {} },
    {
      name: 'a null from an older client stores nothing either',
      s: { channelNotifyEnabled: null, quotaWarningEnabled: null } as unknown as Partial<UserSetting>,
      expected: {},
    },
  ];

  it.each(switchCases)('$name', ({ s, expected }) => {
    expect(stored(s)).toEqual(expected);
  });

  const valueSwitchCases: Array<{ name: string; value: boolean; expected: Record<string, unknown> }> = [
    { name: 'off stores nothing', value: false, expected: {} },
    { name: 'on stores true', value: true, expected: { upstream_model_update_notify_enabled: true } },
  ];

  it.each(valueSwitchCases)('a value-type switch where $name', ({ value, expected }) => {
    expect(stored({ upstreamModelUpdateNotifyEnabled: value })).toEqual(expected);
  });

  it('keeps a threshold of zero out of storage, which means the site default', () => {
    // treats quota_warning_threshold 0 as "use the
    // site default", and float64 with omitempty stores exactly that as no key.
    expect(stored({ quotaWarningThreshold: 0 })).toEqual({});
    expect(stored({ quotaWarningThreshold: 500000 })).toEqual({ quota_warning_threshold: 500000 });
  });

  it('stores a webhook notification choice with its url and secret', () => {
    expect(
      stored({
        notifyType: UserNotifyMethod.Webhook,
        webhookUrl: 'https://example.com/hook',
        webhookSecret: 'hook-secret',
      }),
    ).toEqual({
      notify_type: 'webhook',
      webhook_url: 'https://example.com/hook',
      webhook_secret: 'hook-secret',
    });
  });

  it('names the four delivery methods the console offers', () => {
    expect(UserNotifyMethod).toEqual({
      Email: 'email',
      Webhook: 'webhook',
      Bark: 'bark',
      Gotify: 'gotify',
    });
  });
});
