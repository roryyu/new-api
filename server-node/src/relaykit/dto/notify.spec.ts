/**
 * `relaykit/dto/notify.go` — what a notice looks like once it leaves the gateway.
 *
 * The four fields are value types with no `omitempty` (Go lines 3-8), so every
 * one of them is on the wire even when empty, and `NewNotify` copies its four
 * arguments in order (lines 18-25). The three type names are the strings stored
 * in the notification rate-limit key (lines 12-16).
 *
 * `content` reaches the recipient already filled in: each `{{value}}` placeholder
 * takes the next entry of `values` (`service/user_notify.go:130`, `:139`, `:208`;
 * `service/webhook.go:39`), which is why the pair travels together instead of a
 * finished sentence. A template with more placeholders than values keeps the rest
 * verbatim, because Go replaces one occurrence per value and never a whole run.
 */

import { contentValueParam, fillNotifyContent, newNotify, NotifyType } from './notify';

describe('a notify the gateway sends out', () => {
  // dto.NewNotify (notify.go:18) into a struct whose tags carry no omitempty (notify.go:3-8).
  it.each([
    {
      name: 'a quota notice writes all four fields',
      notify: newNotify(NotifyType.QuotaExceed, 'Quota exceeded', 'used {{value}} of {{value}}', [1000, 2000]),
      expected: {
        type: 'quota_exceed',
        title: 'Quota exceeded',
        content: 'used {{value}} of {{value}}',
        values: [1000, 2000],
      },
    },
    {
      name: 'an admin notice with no values still writes an empty list',
      notify: newNotify(NotifyType.ChannelTest, 'Channel test completed', 'all channels checked', []),
      expected: {
        type: 'channel_test',
        title: 'Channel test completed',
        content: 'all channels checked',
        values: [],
      },
    },
    {
      name: 'empty title and content stay on the wire',
      notify: newNotify(NotifyType.ChannelUpdate, '', '', []),
      expected: { type: 'channel_update', title: '', content: '', values: [] },
    },
  ])('$name', ({ notify, expected }) => {
    expect(JSON.parse(JSON.stringify(notify))).toEqual(expected);
  });

  it('names the three kinds the limiter counts notices by', () => {
    expect(NotifyType.QuotaExceed).toBe('quota_exceed');
    expect(NotifyType.ChannelUpdate).toBe('channel_update');
    expect(NotifyType.ChannelTest).toBe('channel_test');
  });
});

describe('the {{value}} placeholder in a notice', () => {
  it('is the token both the renderer and the senders look for', () => {
    expect(contentValueParam).toBe('{{value}}');
  });

  // service/user_notify.go:129-131: one Replace with count 1 per value, in order.
  it.each([
    {
      name: 'two values fill two placeholders',
      content: 'used {{value}} of {{value}}',
      values: [1000, 2000],
      expected: 'used 1000 of 2000',
    },
    {
      name: 'extra placeholders stay as written',
      content: '{{value}}/{{value}}',
      values: ['only'],
      expected: 'only/{{value}}',
    },
    {
      name: 'no values means no substitution',
      content: 'balance {{value}}',
      values: [],
      expected: 'balance {{value}}',
    },
    {
      name: 'a null value prints as Go prints a nil interface',
      content: 'channel {{value}}',
      values: [null],
      expected: 'channel <nil>',
    },
    {
      name: 'a float value drops the trailing zero as %v does',
      content: 'ratio {{value}}',
      values: [0.5],
      expected: 'ratio 0.5',
    },
    {
      name: 'a repeated placeholder only fills the first one',
      content: '{{value}} {{value}} {{value}}',
      values: ['a', 'b'],
      expected: 'a b {{value}}',
    },
  ])('$name', ({ content, values, expected }) => {
    expect(fillNotifyContent(content, values)).toBe(expected);
  });
});
