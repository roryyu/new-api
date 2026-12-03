/**
 * The body a `/pg/chat/completions` request may
 * carry to pick which group the playground chat runs against.
 *
 * Both fields are optional strings, and absent means "no override":
 * the distributor only touches the session's using-group when `group` came as a
 * non-empty string, and refuses the request outright when that group is not one
 * the user may use. So this predicate IS
 * that gate, kept next to the DTO it reads.
 */

/** `dto.PlayGroundRequest` — the model and group the playground chat runs against. */
export interface PlayGroundRequest {
  model?: string;
  group?: string;
}

/**
 * Whether the requested group replaces the session's using-group, per
 * an absent or empty `group` keeps it.
 */
export function takesPlaygroundGroup(request: PlayGroundRequest): boolean {
  return (request.group ?? '') !== '';
}

/**
 * The group the relay will actually use, per:
 * the requested group when it is allowed for the session, otherwise the session
 * group, because a denied override leaves the context untouched.
 */
export function resolvePlaygroundGroup(
  request: PlayGroundRequest,
  usingGroup: string,
  isUsableGroup: (usingGroup: string, group: string) => boolean,
): string {
  const group = request.group ?? '';
  if (group === '') return usingGroup;
  if (!isUsableGroup(usingGroup, group) && group !== usingGroup) return usingGroup;
  return group;
}
