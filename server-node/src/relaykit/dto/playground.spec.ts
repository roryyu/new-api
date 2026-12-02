/**
 * `relaykit/dto/playground.go` — the playground body's two optional strings and
 * the group decision the distributor makes from them.
 *
 * A `/pg/chat/completions` request is parsed into this struct
 * (`middleware/distributor.go:84-85`) and only a non-empty `group` reaches into
 * the session context at all (lines 90-96): a group the user may use replaces
 * the using-group, a group outside that set is denied and leaves it untouched,
 * and no group at all means the session keeps what it already had.
 */

import { resolvePlaygroundGroup, takesPlaygroundGroup, type PlayGroundRequest } from './playground';

/** The usable-group set the tests stand in for `service.GroupInUserUsableGroups`. */
function usable(...groups: string[]) {
  const allowed = new Set(groups);
  return (_usingGroup: string, group: string) => allowed.has(group);
}

describe('a playground request body', () => {
  // Both fields are `json:",omitempty"` strings (playground.go:4-6). A JSON null
  // leaves a string field at its zero value, so every branch below treats an
  // absent group and a null group the same way.
  it.each([
    { name: 'only the model', body: '{"model":"gpt-4o"}', expectedGroup: '' },
    { name: 'both fields', body: '{"model":"gpt-4o","group":"vip"}', expectedGroup: 'vip' },
    { name: 'an empty object', body: '{}', expectedGroup: '' },
    { name: 'a null group', body: '{"group":null}', expectedGroup: '' },
    { name: 'an explicit empty group', body: '{"group":""}', expectedGroup: '' },
  ])('parses $name', ({ body, expectedGroup }) => {
    const request = JSON.parse(body) as PlayGroundRequest;
    expect(request.group ?? '').toBe(expectedGroup);
  });
});

describe('the group a playground relay uses', () => {
  it.each([
    { name: 'absent', request: { model: 'gpt-4o' } as PlayGroundRequest, expected: false },
    { name: 'empty string', request: { group: '' } as PlayGroundRequest, expected: false },
    { name: 'a real group', request: { group: 'vip' } as PlayGroundRequest, expected: true },
  ])('overrides the session group only when group is non-empty ($name)', ({ request, expected }) => {
    expect(takesPlaygroundGroup(request)).toBe(expected);
  });

  // middleware/distributor.go:91 — the check is skipped entirely when the requested
  // group equals the session group, so a same-name override is always accepted.
  it.each([
    {
      name: 'an allowed group replaces the session group',
      request: { group: 'vip' } as PlayGroundRequest,
      usingGroup: 'default',
      usableGroups: ['vip'],
      expected: 'vip',
    },
    {
      name: 'a disallowed group is denied and the session group stands',
      request: { group: 'other-tenant' } as PlayGroundRequest,
      usingGroup: 'default',
      usableGroups: ['vip'],
      expected: 'default',
    },
    {
      name: 'the session group itself needs no permission',
      request: { group: 'default' } as PlayGroundRequest,
      usingGroup: 'default',
      usableGroups: [],
      expected: 'default',
    },
    {
      name: 'no group keeps the session group',
      request: {} as PlayGroundRequest,
      usingGroup: 'default',
      usableGroups: ['vip'],
      expected: 'default',
    },
  ])('$name', ({ request, usingGroup, usableGroups, expected }) => {
    expect(resolvePlaygroundGroup(request, usingGroup, usable(...usableGroups))).toBe(expected);
  });
});
