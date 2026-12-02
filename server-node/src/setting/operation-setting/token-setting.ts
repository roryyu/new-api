/**
 * `setting/operation_setting/token_setting.go` — how many API tokens one user
 * may hold.
 *
 * Go registers the struct in `init()`, and an option row named
 * `token_setting.max_user_tokens` replaces the field, so the registration and
 * the schema that makes it possible live together here.
 */

import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `operation_setting.TokenSetting`. */
export interface TokenSetting {
  /** `max_user_tokens` — the per-user token ceiling. */
  maxUserTokens: number;
}

const tokenSetting: TokenSetting = {
  maxUserTokens: 1000,
};

const schema = {
  maxUserTokens: { key: 'max_user_tokens', kind: 'int' },
} as const satisfies ConfigSchema<TokenSetting>;

globalConfig.register('token_setting', tokenSetting, schema);

/** `GetTokenSetting` returns the live struct, so callers see option writes. */
export function getTokenSetting(): TokenSetting {
  return tokenSetting;
}

/** `GetMaxUserTokens`. */
export function getMaxUserTokens(): number {
  return tokenSetting.maxUserTokens;
}
