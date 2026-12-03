/**
 * The request-context keys the gateway stores per request.
 *
 * Values live on `res.locals`, which is the map the access logger reads when it
 * renders its line. The original implementation keeps the same values in `c.Keys`.
 */

/** `constant.ContextKeyLanguage`, set by the `I18n` middleware. */
export const CONTEXT_KEY_LANGUAGE = 'language';

/** `middleware.RouteTagKey`, set by every route group in `router/`. */
export const ROUTE_TAG_KEY = 'route_tag';

/**
 * The identity fields the auth middleware
 * publishes for handlers, relay pricing and rate limiters. The spellings are the
 * wire contract between `WriteContext` and every
 * `GetContextKeyString(c, constant.ContextKey…)`, so they stay as the original implementation writes them.
 */
export const CONTEXT_KEY_USER_ID = 'id';
export const CONTEXT_KEY_USER_SETTING = 'user_setting';
export const CONTEXT_KEY_USER_QUOTA = 'user_quota';
export const CONTEXT_KEY_USER_STATUS = 'user_status';
export const CONTEXT_KEY_USER_EMAIL = 'user_email';
export const CONTEXT_KEY_USER_GROUP = 'user_group';
export const CONTEXT_KEY_USER_NAME = 'username';

/** `ContextKeyAuditLogged` — a handler already audited the request. */
export const CONTEXT_KEY_AUDIT_LOGGED = 'audit_logged';
