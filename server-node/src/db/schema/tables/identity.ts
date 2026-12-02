/**
 * The identity and session tables of `model/user.go`, `model/user_session.go`,
 * `model/auth_flow.go`, `model/external_identity_claim.go`, `model/passkey.go`,
 * `model/twofa.go`, `model/password_crypto.go`, `model/user_access_token.go`,
 * `model/user_oauth_binding.go`, `model/custom_oauth_provider.go`,
 * `model/redemption.go`, `model/checkin.go`, `model/option.go` and
 * `model/setup.go`.
 *
 * Width choices follow the gateway's own guarantees rather than the loosest
 * reading of a tag: `model/main.go`'s `ensureUserQuotaColumns` refuses to start
 * when `quota`, `used_quota`, `aff_quota` or `aff_history` is a 32-bit column,
 * so those stay 64-bit here even though `model/user.go` tags them `type:int`.
 */

import type { Table } from '../columns';
import { bigId, deletedAt, id, int32, int64, optional, required, string, text, varchar } from '../columns';

/** `model/user.go`'s `User`; GORM names the table `users`. */
export const userTable: Table = {
  model: 'User',
  table: 'users',
  columns: [
    id(),
    string('username'),
    required('password', { kind: 'varchar', length: 128 }),
    string('display_name'),
    int32('role', { default: { type: 'int', value: 1 } }),
    int32('status', { default: { type: 'int', value: 1 } }),
    string('email'),
    string('github_id'),
    string('discord_id'),
    string('oidc_id'),
    string('wechat_id'),
    string('telegram_id'),
    optional('access_token', { kind: 'char', length: 32 }),
    optional('access_token_created_at', { kind: 'bigint' }),
    // The wallet, 64-bit because the gateway will not run against a 32-bit one.
    int64('quota', { default: { type: 'int', value: 0 } }),
    int64('used_quota', { default: { type: 'int', value: 0 } }),
    int32('request_count', { default: { type: 'int', value: 0 } }),
    varchar('group', 64, { default: { type: 'string', value: 'default' } }),
    varchar('aff_code', 32),
    int32('aff_count', { default: { type: 'int', value: 0 } }),
    int64('aff_quota', { default: { type: 'int', value: 0 } }),
    int64('aff_history', { default: { type: 'int', value: 0 } }),
    int32('inviter_id', { default: { type: 'int', value: 0 } }),
    deletedAt(),
    string('linux_do_id'),
    text('setting'),
    varchar('remark', 255),
    varchar('stripe_customer', 64),
    int64('created_at'),
    int64('last_login_at', { default: { type: 'int', value: 0 } }),
    int64('auth_version', { default: { type: 'int', value: 1 } }),
  ],
  indexes: [
    { name: 'idx_users_username', columns: ['username'], unique: true },
    { name: 'idx_users_display_name', columns: ['display_name'] },
    { name: 'idx_users_email', columns: ['email'] },
    { name: 'idx_users_github_id', columns: ['github_id'] },
    { name: 'idx_users_discord_id', columns: ['discord_id'] },
    { name: 'idx_users_oidc_id', columns: ['oidc_id'] },
    { name: 'idx_users_wechat_id', columns: ['wechat_id'] },
    { name: 'idx_users_telegram_id', columns: ['telegram_id'] },
    { name: 'idx_users_linux_do_id', columns: ['linux_do_id'] },
    { name: 'idx_users_stripe_customer', columns: ['stripe_customer'] },
    { name: 'idx_users_inviter_id', columns: ['inviter_id'] },
    { name: 'idx_users_deleted_at', columns: ['deleted_at'] },
    { name: 'uni_users_access_token', columns: ['access_token'], unique: true },
    { name: 'uni_users_aff_code', columns: ['aff_code'], unique: true },
  ],
};

/** `model/user_session.go`: one row per browser session, keyed by the cookie id. */
export const userSessionTable: Table = {
  model: 'UserSession',
  table: 'user_sessions',
  columns: [
    required('sid', { kind: 'varchar', length: 64 }, { primaryKey: true }),
    required('user_id', { kind: 'int' }),
    int64('version', { default: { type: 'int', value: 1 } }),
    int64('user_auth_version'),
    required('status', { kind: 'varchar', length: 16 }),
    required('refresh_hash', { kind: 'char', length: 64 }),
    optional('previous_refresh_hash', { kind: 'varchar', length: 64 }),
    int64('previous_valid_until', { default: { type: 'int', value: 0 } }),
    required('login_method', { kind: 'varchar', length: 32 }),
    optional('ip', { kind: 'varchar', length: 64 }),
    optional('user_agent', { kind: 'text' }),
    int64('created_at'),
    int64('last_active_at'),
    int64('expires_at'),
    int64('revoked_at', { default: { type: 'int', value: 0 } }),
    optional('revoked_reason', { kind: 'varchar', length: 64 }),
  ],
  indexes: [
    { name: 'idx_user_sessions_user_status_expiry', columns: ['user_id', 'status', 'expires_at'] },
    { name: 'idx_user_sessions_user_created', columns: ['user_id', 'created_at'] },
    { name: 'idx_user_sessions_status_revoked', columns: ['status', 'revoked_at'] },
    { name: 'idx_user_sessions_expires_at', columns: ['expires_at'] },
  ],
};

/** `model/auth_flow.go`: a single-use, hashed, expiring hand-off. */
export const authFlowTable: Table = {
  model: 'AuthFlow',
  table: 'auth_flows',
  columns: [
    bigId(),
    required('token_hash', { kind: 'char', length: 64 }),
    required('purpose', { kind: 'varchar', length: 32 }),
    optional('provider', { kind: 'varchar', length: 64 }),
    optional('intent', { kind: 'varchar', length: 16 }),
    int32('user_id'),
    optional('session_id', { kind: 'varchar', length: 64 }),
    optional('payload', { kind: 'text' }),
    required('created_at', { kind: 'timestamp' }),
    required('expires_at', { kind: 'timestamp' }),
    optional('consumed_at', { kind: 'timestamp' }),
  ],
  indexes: [
    { name: 'uni_auth_flows_token_hash', columns: ['token_hash'], unique: true },
    { name: 'idx_auth_flow_purpose_expiry', columns: ['purpose', 'expires_at'] },
    { name: 'idx_auth_flows_user_id', columns: ['user_id'] },
    { name: 'idx_auth_flows_session_id', columns: ['session_id'] },
    { name: 'idx_auth_flows_consumed_at', columns: ['consumed_at'] },
  ],
};

/** `model/external_identity_claim.go`: a provider subject a user may claim. */
export const externalIdentityClaimTable: Table = {
  model: 'ExternalIdentityClaim',
  table: 'external_identity_claims',
  columns: [
    bigId(),
    required('provider', { kind: 'varchar', length: 32 }),
    required('subject', { kind: 'varchar', length: 128 }),
    required('user_id', { kind: 'int' }),
    required('created_at', { kind: 'timestamp' }),
  ],
  indexes: [
    { name: 'idx_external_identity_subject', columns: ['provider', 'subject'], unique: true },
    { name: 'idx_external_identity_user', columns: ['provider', 'user_id'], unique: true },
    { name: 'idx_external_identity_claims_user_id', columns: ['user_id'] },
  ],
};

/** `model/passkey.go`: at most one passkey per user. */
export const passkeyCredentialTable: Table = {
  model: 'PasskeyCredential',
  table: 'passkey_credentials',
  columns: [
    id(),
    required('user_id', { kind: 'int' }),
    optional('rp_id', { kind: 'varchar', length: 253 }),
    required('credential_id', { kind: 'varchar', length: 512 }),
    required('public_key', { kind: 'text' }),
    required('attestation_type', { kind: 'varchar', length: 255 }),
    required('aaguid', { kind: 'varchar', length: 512 }),
    int64('sign_count', { default: { type: 'int', value: 0 } }),
    required('clone_warning', { kind: 'bool' }),
    required('user_present', { kind: 'bool' }),
    required('user_verified', { kind: 'bool' }),
    required('backup_eligible', { kind: 'bool' }),
    required('backup_state', { kind: 'bool' }),
    required('transports', { kind: 'text' }),
    required('attachment', { kind: 'varchar', length: 32 }),
    optional('last_used_at', { kind: 'timestamp' }),
    required('created_at', { kind: 'timestamp' }),
    required('updated_at', { kind: 'timestamp' }),
    deletedAt(),
  ],
  indexes: [
    { name: 'uni_passkey_credentials_user_id', columns: ['user_id'], unique: true },
    { name: 'uni_passkey_credentials_credential_id', columns: ['credential_id'], unique: true },
    { name: 'idx_passkey_credentials_deleted_at', columns: ['deleted_at'] },
  ],
};

/** `model/twofa.go`'s `TwoFA`: the TOTP secret and its lockout state. */
export const twoFATable: Table = {
  model: 'TwoFA',
  table: 'two_fas',
  columns: [
    id(),
    required('user_id', { kind: 'int' }),
    required('secret', { kind: 'varchar', length: 255 }),
    required('is_enabled', { kind: 'bool' }),
    int32('failed_attempts', { default: { type: 'int', value: 0 } }),
    optional('locked_until', { kind: 'timestamp' }),
    optional('last_used_at', { kind: 'timestamp' }),
    required('created_at', { kind: 'timestamp' }),
    required('updated_at', { kind: 'timestamp' }),
    deletedAt(),
  ],
  indexes: [
    { name: 'uni_two_fas_user_id', columns: ['user_id'], unique: true },
    { name: 'idx_two_fas_deleted_at', columns: ['deleted_at'] },
  ],
};

/** `model/twofa.go`'s `TwoFABackupCode`: hashed, single-use recovery codes. */
export const twoFABackupCodeTable: Table = {
  model: 'TwoFABackupCode',
  table: 'two_fa_backup_codes',
  columns: [
    id(),
    required('user_id', { kind: 'int' }),
    required('code_hash', { kind: 'varchar', length: 255 }),
    required('is_used', { kind: 'bool' }),
    optional('used_at', { kind: 'timestamp' }),
    required('created_at', { kind: 'timestamp' }),
    deletedAt(),
  ],
  indexes: [
    { name: 'idx_two_fa_backup_codes_user_id', columns: ['user_id'] },
    { name: 'idx_two_fa_backup_codes_deleted_at', columns: ['deleted_at'] },
  ],
};

/** `model/password_crypto.go`: the login RSA pair for one key slot. */
export const loginEncryptionKeyTable: Table = {
  model: 'LoginEncryptionKey',
  table: 'login_encryption_keys',
  columns: [
    required('id', { kind: 'int' }, { primaryKey: true, autoIncrement: true }),
    required('slot', { kind: 'varchar', length: 32 }),
    required('private_key_pem', { kind: 'text' }),
  ],
  indexes: [{ name: 'uni_login_encryption_keys_slot', columns: ['slot'], unique: true }],
};

/** `model/user_access_token.go`: hashed console access tokens. */
export const userAccessTokenTable: Table = {
  model: 'UserAccessToken',
  table: 'user_access_tokens',
  columns: [
    id(),
    int32('user_id'),
    varchar('name', 64),
    varchar('token_hash', 64),
    varchar('token_hint', 8),
    varchar('scopes', 2048),
    int64('expires_at'),
    int64('last_used_at'),
    varchar('last_used_ip', 64),
    int64('created_at'),
  ],
  indexes: [
    { name: 'uni_user_access_tokens_token_hash', columns: ['token_hash'], unique: true },
    { name: 'idx_user_access_tokens_user_id', columns: ['user_id'] },
    { name: 'idx_user_access_tokens_expires_at', columns: ['expires_at'] },
  ],
};

/** `model/custom_oauth_provider.go`: an administrator-defined OAuth/OIDC app. */
export const customOAuthProviderTable: Table = {
  model: 'CustomOAuthProvider',
  table: 'custom_oauth_providers',
  columns: [
    id(),
    required('name', { kind: 'varchar', length: 64 }),
    required('slug', { kind: 'varchar', length: 64 }),
    varchar('icon', 128, { default: { type: 'string', value: '' } }),
    required('enabled', { kind: 'bool' }, { default: { type: 'bool', value: false } }),
    varchar('client_id', 256),
    varchar('client_secret', 512),
    varchar('authorization_endpoint', 512),
    varchar('token_endpoint', 512),
    varchar('user_info_endpoint', 512),
    varchar('scopes', 256, { default: { type: 'string', value: 'openid profile email' } }),
    varchar('user_id_field', 128, { default: { type: 'string', value: 'sub' } }),
    varchar('username_field', 128, { default: { type: 'string', value: 'preferred_username' } }),
    varchar('display_name_field', 128, { default: { type: 'string', value: 'name' } }),
    varchar('email_field', 128, { default: { type: 'string', value: 'email' } }),
    varchar('well_known', 512),
    int32('auth_style', { default: { type: 'int', value: 0 } }),
    text('access_policy'),
    varchar('access_denied_message', 512),
    required('created_at', { kind: 'timestamp' }),
    required('updated_at', { kind: 'timestamp' }),
  ],
  indexes: [{ name: 'uni_custom_oauth_providers_slug', columns: ['slug'], unique: true }],
};

/** `model/user_oauth_binding.go`: one binding per user per provider. */
export const userOAuthBindingTable: Table = {
  model: 'UserOAuthBinding',
  table: 'user_oauth_bindings',
  columns: [
    id(),
    required('user_id', { kind: 'int' }),
    required('provider_id', { kind: 'int' }),
    required('provider_user_id', { kind: 'varchar', length: 256 }),
    required('created_at', { kind: 'timestamp' }),
  ],
  indexes: [
    { name: 'ux_user_provider', columns: ['user_id', 'provider_id'], unique: true },
    { name: 'ux_provider_userid', columns: ['provider_id', 'provider_user_id'], unique: true },
  ],
};

/** `model/redemption.go`: a prepaid credit code. */
export const redemptionTable: Table = {
  model: 'Redemption',
  table: 'redemptions',
  columns: [
    id(),
    int32('user_id'),
    required('key', { kind: 'char', length: 32 }),
    int32('status', { default: { type: 'int', value: 1 } }),
    string('name'),
    int32('quota', { default: { type: 'int', value: 100 } }),
    int64('created_time'),
    int64('redeemed_time'),
    int32('used_user_id'),
    deletedAt(),
    int64('expired_time'),
  ],
  indexes: [
    { name: 'uni_redemptions_key', columns: ['key'], unique: true },
    { name: 'idx_redemptions_name', columns: ['name'] },
    { name: 'idx_redemptions_deleted_at', columns: ['deleted_at'] },
  ],
};

/** `model/checkin.go`: one award per user per calendar day. */
export const checkinTable: Table = {
  model: 'Checkin',
  table: 'checkins',
  columns: [
    id(),
    required('user_id', { kind: 'int' }),
    required('checkin_date', { kind: 'varchar', length: 10 }),
    required('quota_awarded', { kind: 'int' }),
    int64('created_at'),
  ],
  indexes: [{ name: 'idx_user_checkin_date', columns: ['user_id', 'checkin_date'], unique: true }],
};

/** `model/option.go`: a settings row keyed by its own name. */
export const optionTable: Table = {
  model: 'Option',
  table: 'options',
  columns: [
    // MySQL 5.7 fits at most 767 bytes of a utf8mb4 column in an index, which is
    // why GORM's untagged string primary key here is varchar(191) and not wider.
    required('key', { kind: 'varchar', length: 191 }, { primaryKey: true }),
    text('value'),
  ],
};

/** `model/setup.go`: the single row that says the site was initialised. */
export const setupTable: Table = {
  model: 'Setup',
  table: 'setups',
  columns: [
    required('id', { kind: 'int' }, { primaryKey: true, autoIncrement: true }),
    required('version', { kind: 'varchar', length: 50 }),
    required('initialized_at', { kind: 'bigint' }),
  ],
};

/** All identity tables, in the order `model/main.go` migrates them where it matters. */
export const identityTables: Table[] = [
  userTable,
  userSessionTable,
  authFlowTable,
  externalIdentityClaimTable,
  passkeyCredentialTable,
  optionTable,
  loginEncryptionKeyTable,
  redemptionTable,
  setupTable,
  twoFATable,
  twoFABackupCodeTable,
  checkinTable,
  customOAuthProviderTable,
  userOAuthBindingTable,
  userAccessTokenTable,
];
