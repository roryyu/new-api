import { createHash, randomBytes } from 'node:crypto';
import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import type { Channel, Prisma } from '../../generated/sqlite';

import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_TYPE_TASK_PLUGIN,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { translate } from '../i18n';
import { MsgChannelNotifyScheduledSubject } from '../i18n/keys';
import {
  enabledKeyIndexes,
  multiKeyInfo,
  multiKeyJson,
  withChannelKeyLock,
  type MultiKeyInfo,
} from '../model/channel-key';
import {
  locatePluginCredentialLine,
  normalizeLocalizedText,
  parsePluginCredential,
  pluginCredentialKeyLines,
  pluginRecord,
  serializePluginCredential,
  type PluginCredential,
} from '../plugin-runtime/contract';
import { PluginRuntime, PluginRuntimeError, type LoadedPlugin } from '../plugin-runtime/runtime';
import { paymentSettingOld } from '../setting/operation-setting/payment-setting-old';
import { ChannelHealthService } from './channel-health';
import { NodeSyncService, SYNC_TOPIC_CHANNELS } from './node-sync';
import { NotificationService } from './notification';
import { taskPluginBaseUrl, taskPluginChannelConfig } from './task-plugin-config';
import { WebSocketManagerService } from './websocket-manager';
import {
  AUTH_FLOW_PURPOSE_PLUGIN_LOGIN,
  consumeAuthFlowOnRunner,
  createAuthFlow,
  getAuthFlow,
  updateAuthFlowPayload,
  type AuthFlowMatch,
  type AuthFlowRecord,
} from '../model/auth-flow';
import {
  pluginBalanceUSD,
  sumPluginKeyBalances,
  updateChannelBalanceDetail,
  type ChannelBalanceDetail,
} from '../model/channel-balance';

const MAX_PLUGIN_LOGIN_SESSION_BYTES = 16 * 1024;
const MAX_PLUGIN_LOGIN_INPUT_BYTES = 64 * 1024;
const MAX_PLUGIN_LOGIN_CALLBACK_PARAMS = 64;
const PLUGIN_LOGIN_FLOW_TTL_MS = 15 * 60 * 1000;

export const PLUGIN_CREDENTIAL_REQUEST_MARGIN_SECONDS = 30;
export const PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS = 60_000;
export const PLUGIN_CREDENTIAL_STATUS_REASON = 'Plugin credential needs a new login';

const PLUGIN_LOGIN_CLAIM_MS = PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS + 30_000;
const PLUGIN_LOGIN_DEFAULT_INTERVAL = 5;
const PLUGIN_SCHEDULED_SLOTS = 4;
const PLUGIN_SCHEDULED_FAILURE_MS = 15 * 60 * 1000;
const PLUGIN_SCHEDULED_STALE_RETRY_MS = 60_000;
const PLUGIN_LOGIN_REQUIRED_REASON = 'Plugin credential login required';
const PLUGIN_ALL_KEYS_DISABLED_REASON = 'All keys are disabled';

export interface PluginLoginIdentity {
  userId: number;
  sessionId: string;
}

export interface PluginLoginStartInput {
  keyIndex?: number | null;
  add?: boolean;
}

export type PluginLoginInput =
  | { poll: true }
  | { callback_url: string }
  | { fields: Record<string, string> };

type PluginLoginHookInput =
  | { poll: true }
  | { callback: Record<string, string> }
  | { fields: Record<string, string> };

export interface PluginCredentialContext {
  baseUrl: string;
  config: Record<string, unknown>;
  credential?: unknown;
  apiKey?: string;
  token?: unknown;
  login?: {
    redirectUri: string;
    state: string;
    nonce: string;
    codeVerifier: string;
    codeChallenge: string;
    codeChallengeMethod: 'S256';
    session: unknown;
  };
}

export interface PluginLoginField {
  name: string;
  label: Record<string, string>;
  type: 'text' | 'password' | 'textarea';
  required: boolean;
  placeholder?: Record<string, string>;
  description?: Record<string, string>;
}

export interface PluginCredentialView {
  index: number;
  label: string;
  account_id: string;
  expires_at: number;
  needs_login: boolean;
}

export interface PluginLoginStepView {
  type: 'redirect' | 'paste' | 'device' | 'pending' | 'fields' | 'done';
  url?: string;
  hint?: Record<string, string>;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  interval?: number;
  expires_at?: number;
  fields?: PluginLoginField[];
  credential?: PluginCredentialView;
}

export interface PluginLoginResult {
  flow: string;
  channel_id: number;
  channel_name: string;
  plugin: string;
  step: PluginLoginStepView;
}

export class PluginCredentialError extends Error {
  constructor(
    message: string,
    readonly params?: Record<string, string | number | boolean>,
  ) {
    super(message);
    this.name = 'PluginCredentialError';
  }
}

export class PluginCredentialNeedsLoginError extends Error {
  constructor() { super('plugin credential needs login'); }
}

export class PluginCredentialRemovedError extends Error {
  constructor() { super('plugin credential was removed'); }
}

export class PluginCredentialRefreshFailedError extends Error {
  constructor() { super('plugin credential refresh failed'); }
}

export class PluginRefreshLockTimeoutError extends Error {
  constructor() { super('timed out waiting for another credential refresh of the channel'); }
}

export class PluginKeyUpstreamError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly type = '',
    readonly code = '',
  ) {
    super(message);
    this.name = 'PluginKeyUpstreamError';
  }
}

export class PluginKeyExchangeFailedError extends Error {
  constructor() { super('plugin key exchange failed'); this.name = 'PluginKeyExchangeFailedError'; }
}

interface RefreshResult {
  credential?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  expiresAt?: number;
  accountId?: string;
  label?: string;
  relogin?: boolean;
}

interface PluginLoginPayload {
  seq: number;
  channelId: number;
  keyIndex: number | null;
  add: boolean;
  pluginKey: string;
  pluginVersion: string;
  administratorId: number;
  sessionId: string;
  codeVerifier: string;
  nonce: string;
  session: unknown;
  step: string;
  issuer: string;
  fields: PluginLoginField[];
  interval: number;
  nextPollAt: number;
  deviceExpiresAt: number;
  claimedUntil: number;
  view: PluginLoginStepView;
}

interface PluginLoginFlow {
  token: string;
  record: AuthFlowRecord;
  payload: PluginLoginPayload;
  plugin: LoadedPlugin;
  channel: Channel;
  baseUrl: string;
  config: Record<string, unknown>;
  proxy?: string;
  lines: Array<PluginCredential | null>;
  stored: PluginCredential | null;
}

interface DecodedLoginStep {
  type: PluginLoginStepView['type'];
  sessionProvided: boolean;
  session?: unknown;
  issuer: string;
  interval: number;
  expiresIn: number;
  view: PluginLoginStepView;
  credential?: PluginLoginCredentialResult;
}

interface PluginLoginCredentialResult {
  credential: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  expiresAt: number;
  accountId: string;
  label: string;
}

interface PluginScheduledBalanceWindow {
  name: Record<string, string>;
  used: number;
  limit: number;
  unit?: string;
  resetAt?: number;
}

interface PluginScheduledBalance {
  amount?: number | null;
  currency: string;
  unlimited: boolean;
  windows: PluginScheduledBalanceWindow[];
}

interface PluginScheduledResult {
  next: number;
  credentialProvided: boolean;
  credential?: unknown;
  balance?: PluginScheduledBalance;
  keyStatus?: 'enabled' | 'auto_disabled';
  notify?: Record<string, string>;
}

interface SchedulerEntry {
  identity: bigint;
  next: number;
  lastDisabled: number;
  lastStatus: number;
  disabledPending: boolean;
  running: boolean;
  seen: boolean;
}

interface ChannelSnapshot {
  key: string;
  isMultiKey: boolean;
  pluginKey: string;
  baseUrl: string;
  config: Record<string, unknown>;
  proxy?: string;
}

interface ExchangedToken {
  token: unknown;
  expiresAt: number;
}

function waitForPluginOperation<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aborted = (): void => {
      signal.removeEventListener('abort', aborted);
      reject(signal.reason instanceof Error ? signal.reason : new Error('plugin operation aborted'));
    };
    signal.addEventListener('abort', aborted, { once: true });
    operation.then((value) => {
      signal.removeEventListener('abort', aborted);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener('abort', aborted);
      reject(error);
    });
  });
}

function errorCategory(error: unknown): string {
  if (error instanceof PluginCredentialNeedsLoginError) return 'needs_login';
  if (error instanceof PluginCredentialRemovedError) return 'credential_removed';
  if (error instanceof PluginRefreshLockTimeoutError) return 'timeout';
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return 'timeout';
  return 'error';
}

function safeJson(value: string | null): unknown {
  if (value === null) return null;
  try { return unmarshal(value); } catch { return null; }
}

function truncateRunes(value: string, limit: number): string {
  const runes = Array.from(value);
  return runes.length > limit ? runes.slice(0, limit).join('') : value;
}

function resultRecord(value: unknown, subject: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${subject} must be an object`);
  return value as Record<string, unknown>;
}

function allowMembers(object: Record<string, unknown>, subject: string, allowed: readonly string[]): void {
  if (Object.keys(object).some((name) => !allowed.includes(name))) throw new Error(`${subject} has an unknown member`);
}

function optionalString(object: Record<string, unknown>, name: string): string {
  const value = object[name];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}

function randomUrlToken(): string {
  return randomBytes(32).toString('base64url');
}

function channelPluginKey(channel: Channel): string {
  const key = pluginRecord(safeJson(channel.setting))['task_plugin_key'];
  return typeof key === 'string' ? key.trim() : '';
}

function channelPluginConfig(channel: Channel, plugin: LoadedPlugin): Record<string, unknown> {
  return taskPluginChannelConfig(plugin, pluginRecord(safeJson(channel.settings))['plugin_config']);
}

function channelProxy(channel: Channel): string | undefined {
  const proxy = pluginRecord(safeJson(channel.setting))['proxy'];
  return typeof proxy === 'string' && proxy.trim() !== '' ? proxy : undefined;
}

function channelBaseUrl(channel: Channel, plugin: LoadedPlugin): string {
  return taskPluginBaseUrl(channel, plugin);
}

function decodeStringMap(value: unknown, subject: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const object = resultRecord(value, subject);
  const result: Record<string, string> = {};
  for (const [name, entry] of Object.entries(object)) {
    if (typeof entry !== 'string') throw new Error(`${subject} must contain strings`);
    result[name] = entry;
  }
  return result;
}

function validateCredentialHeaders(value: unknown): Record<string, string> | undefined {
  const headers = decodeStringMap(value, 'headers');
  if (headers === undefined) return undefined;
  if (headers !== null && Object.keys(headers).length > 64) throw new Error('at most 64 request headers are allowed');
  const denied = new Set([
    'host', 'content-length', 'accept-encoding', 'connection', 'proxy-connection', 'keep-alive',
    'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  ]);
  for (const [rawName, headerValue] of Object.entries(headers)) {
    const name = rawName.trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) throw new Error('request header name is invalid');
    if (Buffer.byteLength(headerValue) > 8192 || /[\x00-\x08\x0a-\x1f\x7f]/.test(headerValue)) {
      throw new Error('request header value is invalid or oversized');
    }
    if (denied.has(name.toLowerCase())) throw new Error('request header is not allowed');
  }
  return headers;
}

function validateCredentialQuery(value: unknown): Record<string, string> | undefined {
  const query = decodeStringMap(value, 'query');
  if (query === undefined) return undefined;
  if (Object.keys(query).length > 64) throw new Error('query must not exceed 64 parameters');
  for (const [name, entry] of Object.entries(query)) {
    if (name.trim() === '' || Buffer.byteLength(name) > 256 || Buffer.byteLength(entry) > 8192 || /[\u0000-\u001f\u007f-\u009f]/.test(name + entry)) {
      throw new Error('query parameter is invalid');
    }
  }
  return query;
}

function credentialLine(result: PluginCredential): string {
  return serializePluginCredential({
    type: 'plugin_credential',
    plugin: result.plugin,
    data: result.data,
    headers: result.headers ?? {},
    query: result.query ?? {},
    expires_at: result.expires_at ?? 0,
    account_id: result.account_id ?? '',
    label: result.label ?? '',
    needs_login: false,
  });
}

function decodeCredentialResult(value: unknown): PluginLoginCredentialResult {
  const object = resultRecord(value, 'credential result');
  allowMembers(object, 'credential result', ['type', 'credential', 'headers', 'query', 'expiresAt', 'accountId', 'label']);
  if (!Object.hasOwn(object, 'credential') || object.credential === null || object.credential === undefined) {
    throw new Error('credential is required');
  }
  const expiresAt = object.expiresAt;
  if (expiresAt !== undefined && expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 0)) {
    throw new Error('expiresAt must be unix seconds');
  }
  const result: PluginLoginCredentialResult = {
    credential: object.credential,
    headers: validateCredentialHeaders(object.headers),
    query: validateCredentialQuery(object.query),
    expiresAt: typeof expiresAt === 'number' ? expiresAt : 0,
    accountId: '',
    label: '',
  };
  for (const field of ['accountId', 'label'] as const) {
    const text = optionalString(object, field);
    if (Buffer.byteLength(text) > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(text)) {
      throw new Error(`${field} must be a short single-line string`);
    }
    result[field] = text.trim();
  }
  return result;
}

function decodeRefreshResult(value: unknown): RefreshResult {
  const object = resultRecord(value, 'refresh result');
  if (Object.hasOwn(object, 'relogin')) {
    if (object.relogin !== true || Object.keys(object).length !== 1) throw new Error('refresh relogin must be the only member');
    return { relogin: true };
  }
  const decoded = decodeCredentialResult(object);
  return {
    credential: decoded.credential,
    headers: decoded.headers,
    query: decoded.query,
    expiresAt: decoded.expiresAt,
    accountId: decoded.accountId,
    label: decoded.label,
  };
}

function loginUrl(value: unknown, name: string, required: boolean): string {
  const text = optionalString({ [name]: value }, name);
  if (text === '') {
    if (required) throw new Error(`${name} is required`);
    return '';
  }
  let parsed: URL;
  try { parsed = new URL(text); } catch { throw new Error(`${name} must be an absolute http(s) URL`); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host === '' || parsed.username !== '' || parsed.password !== '' ||
    Buffer.byteLength(text) > 8192 || /[\s\u0000-\u001f\u007f-\u009f]/.test(text)) {
    throw new Error(`${name} must be an absolute http(s) URL`);
  }
  return text;
}

function loginSeconds(value: unknown, name: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 3600) {
    throw new Error(`${name} must be whole seconds from 1 to 3600`);
  }
  return value;
}

function decodeLoginFields(value: unknown): PluginLoginField[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) throw new Error('fields must contain 1 to 32 entries');
  const seen = new Set<string>();
  return value.map((item, index) => {
    const object = resultRecord(item, `fields[${index}]`);
    allowMembers(object, `fields[${index}]`, ['name', 'label', 'type', 'required', 'placeholder', 'description']);
    const name = optionalString(object, 'name');
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name) || Buffer.byteLength(name) > 64 || seen.has(name)) {
      throw new Error('login field name is invalid or repeated');
    }
    seen.add(name);
    const type = optionalString(object, 'type') || 'text';
    if (type !== 'text' && type !== 'password' && type !== 'textarea') throw new Error('login field type is invalid');
    const required = object.required;
    if (required !== undefined && required !== null && typeof required !== 'boolean') throw new Error('login field required must be boolean');
    const field: PluginLoginField = {
      name,
      label: normalizeLocalizedText(object.label, 'login field label', 512),
      type,
      required: required === true,
    };
    if (object.placeholder !== undefined && object.placeholder !== null) {
      field.placeholder = normalizeLocalizedText(object.placeholder, 'login field placeholder', 512);
    }
    if (object.description !== undefined && object.description !== null) {
      field.description = normalizeLocalizedText(object.description, 'login field description', 512);
    }
    return field;
  });
}

function decodeLoginStep(value: unknown): DecodedLoginStep {
  const object = resultRecord(value, 'login result');
  const type = optionalString(object, 'type');
  if (type !== 'redirect' && type !== 'paste' && type !== 'device' && type !== 'pending' && type !== 'fields' && type !== 'done') {
    throw new Error('login result type is invalid');
  }
  const sessionProvided = Object.hasOwn(object, 'session') && type !== 'done';
  const session = object.session;
  if (sessionProvided && Buffer.byteLength(marshal(session, true)) > MAX_PLUGIN_LOGIN_SESSION_BYTES) {
    throw new Error('login session exceeds 16 KiB');
  }
  const decoded: DecodedLoginStep = {
    type,
    sessionProvided,
    session,
    issuer: '',
    interval: 0,
    expiresIn: 0,
    view: { type },
  };
  switch (type) {
    case 'redirect':
    case 'paste': {
      allowMembers(object, 'login result', type === 'paste'
        ? ['type', 'url', 'issuer', 'session', 'hint']
        : ['type', 'url', 'issuer', 'session']);
      decoded.view.url = loginUrl(object.url, 'url', true);
      decoded.issuer = optionalString(object, 'issuer');
      if (type === 'paste' && object.hint !== undefined && object.hint !== null) {
        decoded.view.hint = normalizeLocalizedText(object.hint, 'login hint', 512);
      }
      break;
    }
    case 'device': {
      allowMembers(object, 'login result', ['type', 'userCode', 'verificationUri', 'verificationUriComplete', 'interval', 'expiresIn', 'session']);
      const userCode = optionalString(object, 'userCode');
      if (userCode.trim() === '' || Buffer.byteLength(userCode) > 128) throw new Error('userCode is invalid');
      decoded.view.user_code = userCode;
      decoded.view.verification_uri = loginUrl(object.verificationUri, 'verificationUri', true);
      const complete = loginUrl(object.verificationUriComplete, 'verificationUriComplete', false);
      if (complete !== '') decoded.view.verification_uri_complete = complete;
      decoded.interval = loginSeconds(object.interval, 'interval');
      decoded.expiresIn = loginSeconds(object.expiresIn, 'expiresIn');
      break;
    }
    case 'pending':
      allowMembers(object, 'login result', ['type', 'interval', 'session']);
      decoded.interval = loginSeconds(object.interval, 'interval');
      break;
    case 'fields':
      allowMembers(object, 'login result', ['type', 'fields', 'session']);
      decoded.view.fields = decodeLoginFields(object.fields);
      break;
    case 'done':
      allowMembers(object, 'login result', ['type', 'credential', 'headers', 'query', 'expiresAt', 'accountId', 'label']);
      decoded.credential = decodeCredentialResult(object);
      break;
  }
  return decoded;
}

function pastedCallbackParams(value: string): Record<string, string> {
  if (Buffer.byteLength(value) > MAX_PLUGIN_LOGIN_INPUT_BYTES) throw new PluginCredentialError('The pasted address is not a valid callback address');
  let parsed: URL;
  try { parsed = new URL(value.trim(), 'https://callback.invalid'); } catch {
    throw new PluginCredentialError('The pasted address is not a valid callback address');
  }
  if (parsed.search === '') throw new PluginCredentialError('The pasted address is not a valid callback address');
  const result: Record<string, string> = {};
  for (const [name, entry] of parsed.searchParams) {
    if (!Object.hasOwn(result, name)) result[name] = entry;
  }
  if (Object.keys(result).length > MAX_PLUGIN_LOGIN_CALLBACK_PARAMS) {
    throw new PluginCredentialError('The pasted address is not a valid callback address');
  }
  return result;
}

function callbackBytes(params: Record<string, string>): number {
  let size = 0;
  for (const [name, value] of Object.entries(params)) size += Buffer.byteLength(name) + Buffer.byteLength(value);
  return size;
}

function finiteNumber(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${subject} must be a finite number`);
  return value;
}

function decodeBalance(value: unknown): PluginScheduledBalance {
  const object = resultRecord(value, 'balance');
  allowMembers(object, 'balance', ['amount', 'currency', 'unlimited', 'windows']);
  const amount = object.amount;
  if (amount !== undefined && amount !== null) finiteNumber(amount, 'balance amount');
  const currency = optionalString(object, 'currency').trim().toUpperCase();
  if (currency !== '' && !/^[A-Z]{3}$/.test(currency)) throw new Error('balance currency is invalid');
  if (typeof amount === 'number' && currency === '') throw new Error('balance amount requires a currency');
  const unlimited = object.unlimited;
  if (unlimited !== undefined && unlimited !== null && typeof unlimited !== 'boolean') throw new Error('balance unlimited must be boolean');
  const windows: PluginScheduledBalanceWindow[] = [];
  if (object.windows !== undefined && object.windows !== null) {
    if (!Array.isArray(object.windows) || object.windows.length > 32) throw new Error('balance windows are invalid');
    for (const [index, item] of object.windows.entries()) {
      const window = resultRecord(item, `balance window ${index}`);
      allowMembers(window, 'balance window', ['name', 'used', 'limit', 'unit', 'resetAt']);
      const used = finiteNumber(window.used, 'balance window used');
      const limit = finiteNumber(window.limit, 'balance window limit');
      const unit = optionalString(window, 'unit');
      if (Buffer.byteLength(unit) > 32 || /[\u0000-\u001f\u007f-\u009f]/.test(unit)) throw new Error('balance window unit is invalid');
      const resetAt = window.resetAt;
      if (resetAt !== undefined && resetAt !== null && (typeof resetAt !== 'number' || !Number.isSafeInteger(resetAt) || resetAt < 0)) {
        throw new Error('balance window resetAt is invalid');
      }
      windows.push({
        name: normalizeLocalizedText(window.name, 'balance window name', 512),
        used,
        limit,
        ...(unit === '' ? {} : { unit }),
        ...(typeof resetAt === 'number' ? { resetAt } : {}),
      });
    }
  }
  if (typeof amount !== 'number' && unlimited !== true && windows.length === 0) throw new Error('balance has no amount, unlimited flag or windows');
  return {
    ...(typeof amount === 'number' || amount === null ? { amount: amount as number | null } : {}),
    currency,
    unlimited: unlimited === true,
    windows,
  };
}

function decodeScheduledResult(value: unknown): PluginScheduledResult {
  const object = resultRecord(value, 'scheduled result');
  allowMembers(object, 'scheduled result', ['next', 'credential', 'balance', 'keyStatus', 'notify']);
  let next = 3600;
  if (Object.hasOwn(object, 'next')) next = Math.min(86400, Math.max(60, finiteNumber(object.next, 'scheduled next')));
  if (Object.hasOwn(object, 'credential') && Buffer.byteLength(marshal(object.credential)) > 64 * 1024) {
    throw new Error('scheduled credential exceeds 64 KiB');
  }
  const result: PluginScheduledResult = {
    next,
    credentialProvided: Object.hasOwn(object, 'credential'),
    ...(Object.hasOwn(object, 'credential') ? { credential: object.credential } : {}),
  };
  if (Object.hasOwn(object, 'balance')) result.balance = decodeBalance(object.balance);
  if (Object.hasOwn(object, 'keyStatus')) {
    if (object.keyStatus !== 'enabled' && object.keyStatus !== 'auto_disabled') throw new Error('scheduled keyStatus is invalid');
    result.keyStatus = object.keyStatus;
  }
  if (Object.hasOwn(object, 'notify')) {
    result.notify = normalizeLocalizedText(object.notify, 'scheduled notify', 512);
    if (Buffer.byteLength(marshal(result.notify, true)) > 1024) throw new Error('scheduled notify exceeds 1 KiB');
  }
  return result;
}

function localizedText(text: Record<string, string>, language: string): string {
  const locale = Object.keys(text).find((candidate) => candidate.toLowerCase() === language.toLowerCase());
  if (locale !== undefined) return text[locale];
  const bare = language.split('-')[0].toLowerCase();
  const candidates = Object.keys(text).filter((candidate) => candidate.split('-')[0].toLowerCase() === bare).sort();
  if (candidates.length > 0) return text[candidates[0]];
  return text['en'] ?? '';
}

function parsedCredentialLines(channel: Channel): Array<PluginCredential | null> {
  return pluginCredentialKeyLines(channel.key, multiKeyInfo(channel.channel_info).isMultiKey).map((line) => parsePluginCredential(line));
}

function loginFlowMatch(payload: PluginLoginPayload): AuthFlowMatch {
  return {
    purpose: AUTH_FLOW_PURPOSE_PLUGIN_LOGIN,
    provider: payload.pluginKey,
    userId: payload.administratorId,
    sessionId: payload.sessionId,
  };
}

function decodeLoginPayload(value: string | null): PluginLoginPayload {
  const object = resultRecord(safeJson(value), 'plugin login payload');
  const payload = object as unknown as PluginLoginPayload;
  if (!Number.isSafeInteger(payload.seq) || payload.seq < 0 || !Number.isSafeInteger(payload.channelId) ||
    (payload.keyIndex !== null && (!Number.isSafeInteger(payload.keyIndex) || payload.keyIndex < 0)) ||
    typeof payload.add !== 'boolean' || typeof payload.pluginKey !== 'string' || typeof payload.pluginVersion !== 'string' ||
    !Number.isSafeInteger(payload.administratorId) || typeof payload.sessionId !== 'string' ||
    typeof payload.codeVerifier !== 'string' || typeof payload.nonce !== 'string' ||
    typeof payload.step !== 'string' || typeof payload.issuer !== 'string' || !Array.isArray(payload.fields) ||
    typeof payload.interval !== 'number' || !Number.isFinite(payload.interval) ||
    typeof payload.nextPollAt !== 'number' || !Number.isFinite(payload.nextPollAt) ||
    typeof payload.deviceExpiresAt !== 'number' || !Number.isFinite(payload.deviceExpiresAt) ||
    typeof payload.claimedUntil !== 'number' || !Number.isFinite(payload.claimedUntil) || payload.view === null) {
    throw new PluginCredentialError('Invalid or expired plugin login flow');
  }
  return payload;
}

function removedCredentialLines(before: string, after: string): string[] {
  if (!before.includes('plugin_credential')) return [];
  const kept = new Set(after.split('\n').map((line) => line.trim()));
  const removed: string[] = [];
  for (const raw of before.split('\n')) {
    const line = raw.trim();
    if (kept.has(line)) continue;
    try {
      if (parsePluginCredential(line) !== null) removed.push(line);
    } catch {}
  }
  return removed;
}

@Injectable()
export class PluginCredentialService implements OnModuleInit, OnModuleDestroy {
  private readonly flights = new Map<string, Promise<string>>();
  private readonly sqliteLocks = new Map<number, Promise<void>>();
  private readonly exchangeFlights = new Map<string, Promise<ExchangedToken>>();
  private readonly exchangeCache = new Map<string, ExchangedToken>();
  private readonly schedulerEntries = new Map<string, SchedulerEntry>();
  private readonly channelSnapshots = new Map<number, ChannelSnapshot>();
  private readonly replacedCredentialLines = new Map<number, Set<string>>();
  private pluginWriteTail: Promise<void> = Promise.resolve();
  private scheduledActive = 0;
  private scanTimer: NodeJS.Timeout | null = null;
  private scanning = false;
  private removeDisableListener: (() => void) | null = null;
  private readonly scheduledWaiters: Array<() => void> = [];

  constructor(
    private readonly database: DatabaseService,
    private readonly runtime: PluginRuntime,
    private readonly nodeSync: NodeSyncService,
    private readonly health: ChannelHealthService,
    @Optional() private readonly env: ServerEnv = loadEnv(),
    @Optional() private readonly notification?: NotificationService,
    @Optional() private readonly webSockets?: WebSocketManagerService,
  ) {}

  onModuleInit(): void {
    this.removeDisableListener = this.health.onChannelDisabled((channel, usingKey) => {
      this.scheduledDisabled(channel, usingKey);
    });
    if (!this.env.server.isMasterNode) return;
    this.scanTimer = setInterval(() => { void this.refreshExpiring(); }, 60_000);
    this.scanTimer.unref();
    void this.refreshExpiring();
  }

  onModuleDestroy(): void {
    this.removeDisableListener?.();
    this.removeDisableListener = null;
    if (this.scanTimer !== null) clearInterval(this.scanTimer);
    this.scanTimer = null;
  }

  async startLogin(identity: PluginLoginIdentity, channelId: number, input: PluginLoginStartInput): Promise<PluginLoginResult> {
    if (identity.userId <= 0 || identity.sessionId === '') throw new PluginCredentialError('Invalid plugin login session');
    if (input.add === true && input.keyIndex !== undefined && input.keyIndex !== null) {
      throw new PluginCredentialError('Adding an account cannot target an existing credential');
    }
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) throw new PluginCredentialError('Channel does not exist');
    const plugin = this.loginPluginOfChannel(channel);
    const baseUrl = channelBaseUrl(channel, plugin);
    const config = channelPluginConfig(channel, plugin);
    const proxy = channelProxy(channel);
    const keyIndex = input.keyIndex ?? null;
    const lines = pluginCredentialKeyLines(channel.key, multiKeyInfo(channel.channel_info).isMultiKey);
    if (keyIndex !== null) {
      if (keyIndex < 0 || keyIndex >= lines.length) throw new PluginCredentialError('Credential index out of range');
      const stored = parsePluginCredential(lines[keyIndex]);
      if (stored === null || stored.plugin !== plugin.key) throw new PluginCredentialError('Credential index out of range');
    }
    const now = Date.now();
    const payload: PluginLoginPayload = {
      seq: 0,
      channelId,
      keyIndex,
      add: input.add === true,
      pluginKey: plugin.key,
      pluginVersion: plugin.version,
      administratorId: identity.userId,
      sessionId: identity.sessionId,
      codeVerifier: randomUrlToken(),
      nonce: randomUrlToken(),
      session: null,
      step: '',
      issuer: '',
      fields: [],
      interval: 0,
      nextPollAt: 0,
      deviceExpiresAt: 0,
      claimedUntil: now + PLUGIN_LOGIN_CLAIM_MS,
      view: { type: 'pending' },
    };
    const storedPayload = marshal(payload, true);
    const created = await createAuthFlow(this.database.main, {
      purpose: AUTH_FLOW_PURPOSE_PLUGIN_LOGIN,
      provider: plugin.key,
      userId: identity.userId,
      sessionId: identity.sessionId,
      payload: storedPayload,
      expiresAt: new Date(now + PLUGIN_LOGIN_FLOW_TTL_MS),
    });
    const stored = keyIndex === null ? null : parsePluginCredential(lines[keyIndex]);
    const flow: PluginLoginFlow = {
      token: created.token,
      record: created.flow,
      payload,
      plugin,
      channel,
      baseUrl,
      config,
      proxy,
      lines: parsedCredentialLines(channel),
      stored,
    };
    return this.callLogin(flow, null);
  }

  async continueLogin(identity: PluginLoginIdentity, channelId: number, token: string, input: PluginLoginInput): Promise<PluginLoginResult> {
    const flow = await this.loadLoginFlow(identity, token);
    if (flow.payload.channelId !== channelId) throw new PluginCredentialError('Login flow is invalid or has expired');
    let pluginInput: PluginLoginHookInput | null = null;
    if ('poll' in input) {
      if (input.poll !== true || Object.keys(input).length !== 1 || (flow.payload.step !== 'device' && flow.payload.step !== 'pending')) {
        throw new PluginCredentialError('This login step does not accept this input');
      }
      const now = Date.now();
      if (flow.payload.deviceExpiresAt > 0 && now >= flow.payload.deviceExpiresAt) {
        throw new PluginCredentialError('The device code has expired');
      }
      if (now < flow.payload.nextPollAt || flow.payload.claimedUntil > now) {
        return this.loginResult(flow, { type: 'pending', interval: flow.payload.interval });
      }
      pluginInput = { poll: true };
    } else if ('callback_url' in input) {
      if (Object.keys(input).length !== 1 || flow.payload.step !== 'paste') {
        throw new PluginCredentialError('This login step does not accept this input');
      }
      pluginInput = this.loginCallbackInput(flow, pastedCallbackParams(input.callback_url));
    } else if ('fields' in input) {
      if (Object.keys(input).length !== 1 || flow.payload.step !== 'fields') {
        throw new PluginCredentialError('This login step does not accept this input');
      }
      pluginInput = this.loginFieldsInput(flow, input.fields);
    } else {
      throw new PluginCredentialError('This login step does not accept this input');
    }
    return this.claimAndCallLogin(flow, pluginInput);
  }

  async completeLoginCallback(identity: PluginLoginIdentity, pluginKey: string, params: Record<string, string>): Promise<PluginLoginResult> {
    if (Object.keys(params).length > MAX_PLUGIN_LOGIN_CALLBACK_PARAMS || params.state === '' || params.state === undefined || pluginKey === '') {
      throw new PluginCredentialError('Login flow is invalid or has expired');
    }
    const flow = await this.loadLoginFlow(identity, params.state, pluginKey);
    if (flow.payload.step !== 'redirect' && flow.payload.step !== 'paste') {
      throw new PluginCredentialError('This login step does not accept this input');
    }
    const pluginInput = this.loginCallbackInput(flow, params);
    return this.claimAndCallLogin(flow, pluginInput);
  }

  async credentialViews(channelId: number): Promise<{ items: PluginCredentialView[] }> {
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) throw new PluginCredentialError('Channel does not exist');
    const items: PluginCredentialView[] = [];
    for (const [index, line] of pluginCredentialKeyLines(channel.key, multiKeyInfo(channel.channel_info).isMultiKey).entries()) {
      const credential = parsePluginCredential(line);
      if (credential === null) {
        if (line.trim() !== '') items.push({ index, label: '', account_id: '', expires_at: 0, needs_login: false });
        continue;
      }
      items.push({
        index,
        label: credential.label ?? '',
        account_id: credential.account_id ?? '',
        expires_at: credential.expires_at ?? 0,
        needs_login: credential.needs_login === true,
      });
    }
    return { items };
  }

  async synchronizeChannels(): Promise<void> {
    if (!this.env.server.isMasterNode || this.scanning) return;
    await this.scanChannels(false);
  }

  async disableForLogin(channelId: number, line: string): Promise<void> {
    await this.health.disable(channelId, PLUGIN_CREDENTIAL_STATUS_REASON, line);
  }

  async freshLine(channel: Pick<Channel, 'id'>, keyIndex: number, line: string, plugin: LoadedPlugin, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const credential = parsePluginCredential(line);
    if (credential === null) return line;
    if (credential.needs_login === true) throw new PluginCredentialNeedsLoginError();
    if (!this.hasHook(plugin, 'refresh') || !this.expiresWithin(credential, PLUGIN_CREDENTIAL_REQUEST_MARGIN_SECONDS)) return line;
    try {
      return await this.refresh(channel.id, keyIndex, line, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PluginCredentialNeedsLoginError) throw error;
      sysError(logText('plugin credential refresh failed: plugin=%s channel_id=%d key_index=%d category=%s', plugin.key, channel.id, keyIndex, errorCategory(error)));
      if (this.expiresWithin(credential, 0)) throw new PluginCredentialRefreshFailedError();
      return line;
    }
  }

  refresh(channelId: number, keyIndex: number, line: string, signal?: AbortSignal): Promise<string> {
    const flightKey = `${channelId}:${createHash('sha256').update(line).digest('hex')}`;
    const existing = this.flights.get(flightKey);
    if (existing !== undefined) return waitForPluginOperation(existing, signal);
    const flight = this.refreshLine(channelId, keyIndex, line);
    this.flights.set(flightKey, flight);
    void flight.finally(() => {
      if (this.flights.get(flightKey) === flight) this.flights.delete(flightKey);
    }).catch(() => {});
    return waitForPluginOperation(flight, signal);
  }

  async pluginKeyToken(
    plugin: LoadedPlugin,
    channelId: number,
    line: string,
    config: Record<string, unknown>,
    baseUrl: string,
    proxy: string | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const configText = marshal(config);
    const cacheKey = `${channelId}:${plugin.key}@${plugin.version}:` +
      `${createHash('sha256').update(line).digest('hex')}:` +
      createHash('sha256').update(`${baseUrl}\0${configText}`).digest('hex');
    const cached = this.exchangeCache.get(cacheKey);
    const refreshAt = cached?.expiresAt === 0
      ? Number.POSITIVE_INFINITY
      : (cached?.expiresAt ?? 0) * 1000 - PLUGIN_CREDENTIAL_REQUEST_MARGIN_SECONDS * 1000;
    if (cached !== undefined && Date.now() < refreshAt) return cached.token;
    const existing = this.exchangeFlights.get(cacheKey);
    const flight = existing ?? this.exchangeStaticKey(plugin, channelId, line, config, baseUrl, proxy, cacheKey);
    if (existing === undefined) {
      this.exchangeFlights.set(cacheKey, flight);
      void flight.finally(() => {
        if (this.exchangeFlights.get(cacheKey) === flight) this.exchangeFlights.delete(cacheKey);
      }).catch(() => {});
    }
    const exchanged = await waitForPluginOperation(flight, signal);
    return exchanged.token;
  }

  invalidatePluginKeyToken(
    plugin: LoadedPlugin,
    channelId: number,
    line: string,
    config: Record<string, unknown>,
    baseUrl: string,
    token: unknown,
  ): void {
    const cacheKey = `${channelId}:${plugin.key}@${plugin.version}:` +
      `${createHash('sha256').update(line).digest('hex')}:` +
      createHash('sha256').update(`${baseUrl}\0${marshal(config)}`).digest('hex');
    const cached = this.exchangeCache.get(cacheKey);
    if (cached !== undefined && marshal(cached.token) === marshal(token)) this.exchangeCache.delete(cacheKey);
  }

  private async exchangeStaticKey(
    plugin: LoadedPlugin,
    channelId: number,
    line: string,
    config: Record<string, unknown>,
    baseUrl: string,
    proxy: string | undefined,
    cacheKey: string,
  ): Promise<ExchangedToken> {
    try {
      const value = await this.runtime.call(plugin, 'exchangeKey', { baseUrl, apiKey: line, config }, {
        baseUrl,
        allowedHosts: [...(plugin.meta.allowedHosts ?? [])],
        proxy,
        tlsInsecureSkipVerify: false,
        timeoutMs: PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS,
        signal: AbortSignal.timeout(PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS),
      });
      const result = resultRecord(value, 'exchangeKey result');
      allowMembers(result, 'exchangeKey result', ['token', 'expiresAt', 'error']);
      if (Object.hasOwn(result, 'error') && result.error !== null && result.error !== undefined) {
        if (Object.keys(result).length !== 1) throw new Error('exchangeKey result error must be the only member');
        const error = resultRecord(result.error, 'exchangeKey result error');
        allowMembers(error, 'exchangeKey error', ['status', 'message', 'type', 'code']);
        const message = optionalString(error, 'message');
        if (message.trim() === '') throw new Error('exchangeKey error message must be non-empty');
        const status = error.status === undefined || error.status === null
          ? 0
          : finiteNumber(error.status, 'exchangeKey error status');
        if (!Number.isInteger(status) || status !== 0 && (status < 400 || status > 599)) {
          throw new Error('exchangeKey error status must be an integer from 400 to 599');
        }
        const type = truncateRunes(optionalString(error, 'type'), 256);
        const code = truncateRunes(optionalString(error, 'code'), 256);
        throw new PluginKeyUpstreamError(truncateRunes(message, 4096), status, type, code);
      }
      if (!Object.hasOwn(result, 'token') || result.token === null || result.token === undefined) {
        throw new Error('exchangeKey result token is required');
      }
      if (Buffer.byteLength(marshal(result.token)) > 64 * 1024) throw new Error('exchangeKey result token exceeds 64 KiB');
      const expiresAt = result.expiresAt;
      if (expiresAt !== undefined && expiresAt !== null &&
        (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 0)) {
        throw new Error('exchangeKey result expiresAt must be unix seconds');
      }
      const exchanged = { token: result.token, expiresAt: typeof expiresAt === 'number' ? expiresAt : 0 };
      if (this.exchangeCache.size >= 10_000) this.exchangeCache.clear();
      this.exchangeCache.set(cacheKey, exchanged);
      return exchanged;
    } catch (error) {
      sysError(`plugin key exchange failed: plugin=${plugin.key} channel_id=${channelId} category=${errorCategory(error)}`);
      if (error instanceof PluginKeyUpstreamError) throw error;
      throw new PluginKeyExchangeFailedError();
    }
  }

  async refreshExpiring(now = Math.floor(Date.now() / 1000)): Promise<void> {
    if (!this.env.server.isMasterNode || this.scanning) return;
    await this.scanChannels(true, now);
  }

  private async scanChannels(refresh: boolean, now = Math.floor(Date.now() / 1000)): Promise<void> {
    if (!this.env.server.isMasterNode || this.scanning) return;
    this.scanning = true;
    try {
      const channels = await this.database.main.channel.findMany({
        where: { type: CHANNEL_TYPE_TASK_PLUGIN },
        orderBy: { id: 'asc' },
      });
      if (refresh) {
        const windowSeconds = Math.max(600, 3 * this.env.cache.syncFrequency);
        for (const channel of channels) {
          const plugin = this.pluginOfChannel(channel);
          if (plugin === null || !this.hasHook(plugin, 'refresh')) continue;
          for (const [index, line] of pluginCredentialKeyLines(channel.key, multiKeyInfo(channel.channel_info).isMultiKey).entries()) {
            const credential = parsePluginCredential(line);
            if (credential === null || credential.plugin !== plugin.key || credential.needs_login === true || !this.expiresWithin(credential, windowSeconds, now)) continue;
            try {
              await this.refresh(channel.id, index, line);
            } catch (error) {
              sysError(logText('plugin credential refresh failed: plugin=%s channel_id=%d key_index=%d category=%s', plugin.key, channel.id, index, errorCategory(error)));
            }
          }
        }
      }
      this.synchronizeChannelSnapshots(channels);
      this.scanScheduledChannels(channels, Date.now());
    } catch (error) {
      sysError(`plugin credential scan: query channels failed: category=${errorCategory(error)}`);
    } finally {
      this.scanning = false;
    }
  }

  private scanScheduledChannels(channels: Channel[], now: number): void {
    if (!this.env.server.isMasterNode) return;
    for (const entry of this.schedulerEntries.values()) entry.seen = false;
    for (const channel of channels) {
      const plugin = this.pluginOfChannel(channel);
      if (plugin === null || !this.hasHook(plugin, 'scheduled') || !this.scheduledChannelEligible(channel)) continue;
      for (const [index, line] of pluginCredentialKeyLines(channel.key, multiKeyInfo(channel.channel_info).isMultiKey).entries()) {
        if (!this.scheduledKeyEligible(channel, plugin, index, line)) continue;
        const entryKey = `${channel.id}:${index}`;
        const identity = this.scheduledKeyIdentity(plugin, line);
        const status = this.scheduledKeyStatus(channel, index);
        let entry = this.schedulerEntries.get(entryKey);
        if (entry === undefined || (!entry.running && entry.identity !== identity)) {
          entry = {
            identity,
            next: now + randomBytes(4).readUInt32BE(0) / 0x1_0000_0000 * 10 * 60_000,
            lastDisabled: 0,
            lastStatus: status,
            disabledPending: false,
            running: false,
            seen: true,
          };
          this.schedulerEntries.set(entryKey, entry);
        } else {
          if (entry.lastStatus !== CHANNEL_STATUS_AUTO_DISABLED && status === CHANNEL_STATUS_AUTO_DISABLED) {
            entry.disabledPending = true;
          }
          entry.lastStatus = status;
          if (status !== CHANNEL_STATUS_AUTO_DISABLED) entry.disabledPending = false;
          entry.seen = true;
        }
        if (entry.running) continue;
        let reason: 'timer' | 'disabled' = 'timer';
        if (entry.disabledPending) {
          if (entry.lastDisabled !== 0 && now - entry.lastDisabled < 60_000) continue;
          reason = 'disabled';
        } else if (now < entry.next) {
          continue;
        }
        if (this.scheduledActive >= PLUGIN_SCHEDULED_SLOTS) continue;
        this.scheduledActive += 1;
        entry.running = true;
        if (reason === 'disabled') {
          entry.disabledPending = false;
          entry.lastDisabled = now;
        }
        void this.runScheduled(channel, plugin, entryKey, entry, index, line, reason);
      }
    }
    for (const [entryKey, entry] of this.schedulerEntries) {
      if (!entry.seen && !entry.running) this.schedulerEntries.delete(entryKey);
    }
  }

  private scheduledDisabled(channel: Channel, usingKey: string): void {
    if (!this.env.server.isMasterNode) return;
    const plugin = this.pluginOfChannel(channel);
    if (plugin === null || !this.hasHook(plugin, 'scheduled') || !this.scheduledChannelEligible(channel)) return;
    const multiKey = multiKeyInfo(channel.channel_info).isMultiKey;
    const lines = pluginCredentialKeyLines(channel.key, multiKey);
    const index = multiKey ? lines.indexOf(usingKey) : 0;
    if (index < 0 || index >= lines.length || !this.scheduledKeyEligible(channel, plugin, index, lines[index])) return;
    const entryKey = `${channel.id}:${index}`;
    const identity = this.scheduledKeyIdentity(plugin, lines[index]);
    const now = Date.now();
    let entry = this.schedulerEntries.get(entryKey);
    if (entry === undefined || (!entry.running && entry.identity !== identity)) {
      entry = {
        identity,
        next: 0,
        lastDisabled: 0,
        lastStatus: 0,
        disabledPending: false,
        running: false,
        seen: true,
      };
      this.schedulerEntries.set(entryKey, entry);
    }
    if (entry.lastStatus === CHANNEL_STATUS_AUTO_DISABLED && entry.lastDisabled !== 0 && now - entry.lastDisabled < 60_000) return;
    entry.lastStatus = CHANNEL_STATUS_AUTO_DISABLED;
    entry.disabledPending = true;
    entry.seen = true;
    if (entry.running || (entry.lastDisabled !== 0 && now - entry.lastDisabled < 60_000)) return;
    entry.running = true;
    entry.lastDisabled = now;
    entry.disabledPending = false;
    const scheduledEntry = entry;
    void this.acquireScheduledSlot().then(() => this.runScheduled(channel, plugin, entryKey, scheduledEntry, index, lines[index], 'disabled'));
  }

  private scheduledChannelEligible(channel: Channel): boolean {
    return channel.status === CHANNEL_STATUS_ENABLED || channel.status === CHANNEL_STATUS_AUTO_DISABLED;
  }

  private scheduledKeyStatus(channel: Channel, index: number): number {
    const info = multiKeyInfo(channel.channel_info);
    if (!info.isMultiKey) return channel.status;
    return info.statuses[index] ?? CHANNEL_STATUS_ENABLED;
  }

  private scheduledKeyEligible(channel: Channel, plugin: LoadedPlugin, index: number, line: string): boolean {
    const status = this.scheduledKeyStatus(channel, index);
    if ((status !== CHANNEL_STATUS_ENABLED && status !== CHANNEL_STATUS_AUTO_DISABLED) || line.trim() === '') return false;
    let credential: PluginCredential | null = null;
    try { credential = parsePluginCredential(line); } catch { return false; }
    return credential === null || (credential.plugin === plugin.key && credential.needs_login !== true);
  }

  private scheduledKeyIdentity(plugin: LoadedPlugin, line: string): bigint {
    let credential: PluginCredential | null = null;
    try { credential = parsePluginCredential(line); } catch {}
    const identity = credential === null ? `key\0${line}` : `account\0${credential.account_id ?? ''}`;
    return BigInt(`0x${createHash('sha256').update(`${plugin.key}\0${identity}`).digest('hex').slice(0, 16)}`);
  }

  private acquireScheduledSlot(): Promise<void> {
    if (this.scheduledActive < PLUGIN_SCHEDULED_SLOTS) {
      this.scheduledActive += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => { this.scheduledWaiters.push(resolve); });
  }

  private releaseScheduledSlot(): void {
    const next = this.scheduledWaiters.shift();
    if (next !== undefined) next();
    else this.scheduledActive = Math.max(0, this.scheduledActive - 1);
  }

  private async runScheduled(
    channel: Channel,
    plugin: LoadedPlugin,
    entryKey: string,
    entry: SchedulerEntry,
    keyIndex: number,
    line: string,
    reason: 'timer' | 'disabled',
  ): Promise<void> {
    let delay = PLUGIN_SCHEDULED_FAILURE_MS;
    let status = 0;
    let disabledByHook = false;
    try {
      const outcome = await this.runScheduledPlugin(channel, plugin, keyIndex, line, reason);
      delay = outcome.delay;
      status = outcome.status;
      disabledByHook = outcome.disabledByHook;
    } catch (error) {
      delay = PLUGIN_SCHEDULED_FAILURE_MS;
      sysError(logText('plugin scheduled failed: plugin=%s channel_id=%d key_index=%d category=%s', plugin.key, channel.id, keyIndex, errorCategory(error)));
    } finally {
      this.releaseScheduledSlot();
      entry.running = false;
      if (this.schedulerEntries.get(entryKey) !== entry) return;
      if (delay === 0) this.schedulerEntries.delete(entryKey);
      else entry.next = Date.now() + delay;
      if (status !== 0) {
        entry.lastStatus = status;
        if (status !== CHANNEL_STATUS_AUTO_DISABLED || disabledByHook) entry.disabledPending = false;
      }
    }
  }

  private async runScheduledPlugin(
    channel: Channel,
    plugin: LoadedPlugin,
    keyIndex: number,
    line: string,
    reason: 'timer' | 'disabled',
  ): Promise<{ delay: number; status: number; disabledByHook: boolean }> {
    const signal = AbortSignal.timeout(PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS);
    let prepared: string;
    try {
      prepared = await this.freshLine(channel, keyIndex, line, plugin, signal);
    } catch (error) {
      if (error instanceof PluginCredentialNeedsLoginError || error instanceof PluginCredentialRemovedError) {
        return { delay: 0, status: 0, disabledByHook: false };
      }
      throw error;
    }
    const current = await this.database.main.channel.findUnique({ where: { id: channel.id } });
    if (current === null) return { delay: 0, status: 0, disabledByHook: false };
    if (this.runtime.currentGeneration()?.get(plugin.key, plugin.version) !== plugin ||
      this.pluginOfChannel(current) !== plugin || !this.scheduledChannelEligible(current)) {
      return { delay: 0, status: 0, disabledByHook: false };
    }
    const currentLines = pluginCredentialKeyLines(current.key, multiKeyInfo(current.channel_info).isMultiKey);
    if (keyIndex < 0 || keyIndex >= currentLines.length || currentLines[keyIndex] !== prepared) {
      return { delay: PLUGIN_SCHEDULED_STALE_RETRY_MS, status: 0, disabledByHook: false };
    }
    if (!this.scheduledKeyEligible(current, plugin, keyIndex, prepared)) {
      return { delay: 0, status: 0, disabledByHook: false };
    }
    const baseUrl = channelBaseUrl(current, plugin);
    const config = channelPluginConfig(current, plugin);
    const proxy = channelProxy(current);
    const credential = parsePluginCredential(prepared);
    const context: PluginCredentialContext & {
      reason: 'timer' | 'disabled';
      keyStatus: 'enabled' | 'auto_disabled';
      disabledReason?: string;
    } = {
      baseUrl,
      config,
      reason,
      keyStatus: this.scheduledKeyStatus(current, keyIndex) === CHANNEL_STATUS_AUTO_DISABLED ? 'auto_disabled' : 'enabled',
    };
    if (credential !== null) context.credential = credential.data ?? null;
    else {
      context.apiKey = prepared;
      if (this.hasHook(plugin, 'exchangeKey')) {
        context.token = await this.pluginKeyToken(plugin, current.id, prepared, config, baseUrl, proxy, signal);
      }
    }
    if (context.keyStatus === 'auto_disabled') {
      const info = multiKeyInfo(current.channel_info);
      const other = pluginRecord(safeJson(current.other_info));
      context.disabledReason = info.isMultiKey
        ? info.disabledReasons[keyIndex] ?? ''
        : typeof other['status_reason'] === 'string' ? other['status_reason'] : '';
    }
    const result = decodeScheduledResult(await this.runtime.call(plugin, 'scheduled', context, {
      baseUrl,
      allowedHosts: [...(plugin.meta.allowedHosts ?? [])],
      proxy,
      tlsInsecureSkipVerify: false,
      timeoutMs: PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS,
      signal,
    }));
    let nextLine = prepared;
    if (result.credentialProvided) {
      if (credential === null) throw new Error('scheduled cannot replace a static key');
      nextLine = serializePluginCredential({ ...credential, data: result.credential ?? null });
    }
    signal.throwIfAborted();
    const statusReason = result.notify === undefined ? '' : localizedText(result.notify, 'en');
    const reasonText = statusReason === '' ? 'Disabled by plugin' : statusReason;
    const applied = await this.applyScheduledResult(current.id, plugin, keyIndex, prepared, nextLine, baseUrl, config, proxy, result, reasonText);
    if (!applied.applied) return { delay: applied.delay, status: 0, disabledByHook: false };
    const status = this.scheduledKeyStatus(applied.stored, keyIndex);
    if (result.balance !== undefined) await this.storeScheduledBalance(applied.stored, keyIndex, result.balance);
    if (applied.statusChanged) {
      const notifyStatus = status === CHANNEL_STATUS_AUTO_DISABLED ? CHANNEL_STATUS_AUTO_DISABLED : CHANNEL_STATUS_ENABLED;
      try { await this.notification?.notifyChannel(applied.stored.id, applied.stored.name, notifyStatus, reasonText); } catch (error) {
        sysError(`plugin scheduled notification failed: channel_id=${applied.stored.id}, category=${errorCategory(error)}`);
      }
      if (notifyStatus === CHANNEL_STATUS_AUTO_DISABLED && applied.stored.status === CHANNEL_STATUS_AUTO_DISABLED) {
        try { await this.webSockets?.closeChannelsAndBroadcast([applied.stored.id]); } catch (error) {
          sysError(`plugin scheduled websocket close failed: channel_id=${applied.stored.id}, category=${errorCategory(error)}`);
        }
      }
    }
    if (result.notify !== undefined && Object.keys(result.notify).length > 0) {
      try {
        await this.notification?.notifyChannelWatchers(`channel_update_${applied.stored.id}_0`, (language) => ({
          subject: translate(language, MsgChannelNotifyScheduledSubject, { Name: applied.stored.name, Id: applied.stored.id }),
          content: localizedText(result.notify!, language),
        }));
      } catch (error) {
        sysError(`plugin scheduled notification failed: channel_id=${applied.stored.id}, category=${errorCategory(error)}`);
      }
    }
    return {
      delay: result.next * 1000,
      status,
      disabledByHook: applied.statusChanged && status === CHANNEL_STATUS_AUTO_DISABLED,
    };
  }

  private async applyScheduledResult(
    channelId: number,
    plugin: LoadedPlugin,
    keyIndex: number,
    prepared: string,
    nextLine: string,
    baseUrl: string,
    config: Record<string, unknown>,
    proxy: string | undefined,
    result: PluginScheduledResult,
    reason: string,
  ): Promise<{ stored: Channel; applied: boolean; delay: number; statusChanged: boolean; keyChanged: boolean; written: boolean }> {
    const outcome = await withChannelKeyLock(channelId, () => this.database.main.$transaction(async (tx) => {
      const lockClause = this.database.lockClause();
      if (lockClause !== '') await tx.$queryRawUnsafe(`SELECT id FROM channel WHERE id = ${channelId} ${lockClause}`);
      const current = await tx.channel.findUnique({ where: { id: channelId } });
      if (current === null) throw new Error('channel not found');
      if (this.runtime.currentGeneration()?.get(plugin.key, plugin.version) !== plugin ||
        this.pluginOfChannel(current) !== plugin || !this.scheduledChannelEligible(current)) {
        return { stored: current, applied: false, delay: 0, statusChanged: false, keyChanged: false, written: false };
      }
      const lines = pluginCredentialKeyLines(current.key, multiKeyInfo(current.channel_info).isMultiKey);
      if (keyIndex >= lines.length || lines[keyIndex] !== prepared || channelBaseUrl(current, plugin) !== baseUrl ||
        channelProxy(current) !== proxy || marshal(channelPluginConfig(current, plugin)) !== marshal(config)) {
        return { stored: current, applied: false, delay: PLUGIN_SCHEDULED_STALE_RETRY_MS, statusChanged: false, keyChanged: false, written: false };
      }
      if (!this.scheduledKeyEligible(current, plugin, keyIndex, prepared)) {
        return { stored: current, applied: false, delay: 0, statusChanged: false, keyChanged: false, written: false };
      }
      const data: { key?: string; status?: number; other_info?: string; channel_info?: Prisma.InputJsonValue } = {};
      const keyChanged = nextLine !== prepared;
      if (keyChanged) {
        lines[keyIndex] = nextLine;
        data.key = lines.join('\n');
      }
      let keyStatusChanged = false;
      if (result.keyStatus !== undefined) {
        const update = this.scheduledStatusUpdate(
          current,
          keyIndex,
          result.keyStatus === 'enabled' ? CHANNEL_STATUS_ENABLED : CHANNEL_STATUS_AUTO_DISABLED,
          result.keyStatus === 'enabled' ? '' : reason,
        );
        if (update !== null) {
          keyStatusChanged = true;
          data.status = update.status;
          data.other_info = marshal(update.otherInfo);
          data.channel_info = multiKeyJson(update.info);
        }
      }
      if (Object.keys(data).length === 0) {
        return { stored: current, applied: true, delay: result.next * 1000, statusChanged: false, keyChanged: false, written: false };
      }
      const updated = await tx.channel.updateMany({ where: { id: channelId }, data });
      if (updated.count !== 1) throw new Error('channel changed during the scheduled update');
      if (data.status !== undefined && data.status !== current.status) {
        await tx.ability.updateMany({ where: { channel_id: channelId }, data: { enabled: data.status === CHANNEL_STATUS_ENABLED } });
      }
      const stored = await tx.channel.findUnique({ where: { id: channelId } });
      if (stored === null) throw new Error('channel not found');
      return {
        stored,
        applied: true,
        delay: result.next * 1000,
        statusChanged: keyStatusChanged,
        keyChanged,
        written: true,
      };
    }, { timeout: 15_000, maxWait: 10_000 }));
    if (outcome.applied && outcome.keyChanged) this.rememberReplacedLine(channelId, prepared);
    if (outcome.applied && outcome.written) await this.bumpChannelSync();
    return outcome;
  }

  private scheduledStatusUpdate(
    channel: Channel,
    keyIndex: number,
    status: number,
    reason: string,
  ): { status: number; otherInfo: Record<string, unknown>; info: MultiKeyInfo } | null {
    if (!this.scheduledChannelEligible(channel)) return null;
    const oldInfo = multiKeyInfo(channel.channel_info);
    const lines = pluginCredentialKeyLines(channel.key, oldInfo.isMultiKey);
    if (keyIndex < 0 || keyIndex >= lines.length) return null;
    const current = this.scheduledKeyStatus(channel, keyIndex);
    if (status === CHANNEL_STATUS_ENABLED && current !== CHANNEL_STATUS_AUTO_DISABLED) return null;
    if (status === CHANNEL_STATUS_AUTO_DISABLED && (current !== CHANNEL_STATUS_ENABLED || channel.auto_ban !== 1)) return null;
    const otherInfo = pluginRecord(safeJson(channel.other_info));
    const now = Math.floor(Date.now() / 1000);
    if (!oldInfo.isMultiKey) {
      if (keyIndex !== 0) return null;
      otherInfo['status_reason'] = reason;
      otherInfo['status_time'] = now;
      return { status, otherInfo, info: oldInfo };
    }
    const info: MultiKeyInfo = {
      ...oldInfo,
      statuses: { ...oldInfo.statuses },
      disabledReasons: { ...oldInfo.disabledReasons },
      disabledTimes: { ...oldInfo.disabledTimes },
      raw: { ...oldInfo.raw },
      statusesNull: false,
    };
    if (status === CHANNEL_STATUS_ENABLED) {
      delete info.statuses[keyIndex];
      delete info.disabledReasons[keyIndex];
      delete info.disabledTimes[keyIndex];
    } else {
      info.statuses[keyIndex] = status;
      info.disabledReasons[keyIndex] = reason;
      info.disabledTimes[keyIndex] = BigInt(now);
    }
    let overall = channel.status;
    if (enabledKeyIndexes(lines, info.statuses).length === 0) {
      overall = CHANNEL_STATUS_AUTO_DISABLED;
      otherInfo['status_reason'] = PLUGIN_ALL_KEYS_DISABLED_REASON;
      otherInfo['status_time'] = now;
    } else if (status === CHANNEL_STATUS_ENABLED) {
      overall = CHANNEL_STATUS_ENABLED;
    }
    return { status: overall, otherInfo, info };
  }

  private async storeScheduledBalance(channel: Channel, keyIndex: number, balance: PluginScheduledBalance): Promise<void> {
    const rows = await this.database.main.option.findMany({
      where: { key: 'USDExchangeRate' },
      select: { value: true },
    });
    const configured = rows[0] === undefined ? NaN : Number(rows[0].value);
    const conversion = {
      usdExchangeRate: Number.isFinite(configured) && configured > 0 ? configured : paymentSettingOld.usdExchangeRate,
    };
    const multiKey = multiKeyInfo(channel.channel_info).isMultiKey;
    const keyCount = pluginCredentialKeyLines(channel.key, multiKey).length;
    await updateChannelBalanceDetail(this.database, channel.id, (stored) => {
      const detail: ChannelBalanceDetail = { ...balance };
      if (!multiKey) {
        const usd = pluginBalanceUSD(detail, conversion);
        return { detail, ...(usd === undefined ? {} : { balance: usd }) };
      }
      const keys: Record<string, ChannelBalanceDetail> = {};
      for (const [index, previous] of Object.entries(stored?.keys ?? {})) {
        if (/^(0|[1-9]\d*)$/.test(index) && Number(index) < keyCount) keys[index] = previous;
      }
      if (keyIndex >= 0 && keyIndex < keyCount) keys[String(keyIndex)] = detail;
      const aggregate = { ...sumPluginKeyBalances(keys), keys };
      const usd = pluginBalanceUSD(aggregate, conversion);
      return { detail: aggregate, ...(usd === undefined ? {} : { balance: usd }) };
    });
  }

  private synchronizeChannelSnapshots(channels: Channel[]): void {
    const currentIds = new Set(channels.map((channel) => channel.id));
    for (const [channelId, snapshot] of this.channelSnapshots) {
      if (currentIds.has(channelId)) continue;
      this.revokeCredentialLines(snapshot.pluginKey, snapshot.baseUrl, snapshot.proxy, channelId, snapshot.config, pluginCredentialKeyLines(snapshot.key, snapshot.isMultiKey));
      this.channelSnapshots.delete(channelId);
      this.replacedCredentialLines.delete(channelId);
    }
    for (const channel of channels) {
      const previous = this.channelSnapshots.get(channel.id);
      const pluginKey = channelPluginKey(channel);
      let snapshot: ChannelSnapshot | null = null;
      if (pluginKey !== '') {
        const plugin = this.runtime.get(pluginKey);
        if (plugin !== null) {
          try {
            snapshot = {
              key: channel.key,
              isMultiKey: multiKeyInfo(channel.channel_info).isMultiKey,
              pluginKey,
              baseUrl: channelBaseUrl(channel, plugin),
              config: channelPluginConfig(channel, plugin),
              proxy: channelProxy(channel),
            };
          } catch {
            snapshot = null;
          }
        }
      }
      if (previous !== undefined && snapshot !== null) {
        const removed = removedCredentialLines(previous.key, channel.key);
        const suppressed = this.replacedCredentialLines.get(channel.id);
        const revoke: string[] = [];
        for (const line of removed) {
          const digest = createHash('sha256').update(line).digest('hex');
          if (suppressed?.delete(digest) === true) continue;
          revoke.push(line);
        }
        if (previous.pluginKey !== pluginKey) revoke.push(...pluginCredentialKeyLines(previous.key, previous.isMultiKey));
        this.revokeCredentialLines(previous.pluginKey, previous.baseUrl, previous.proxy, channel.id, previous.config, revoke);
        if (suppressed?.size === 0) this.replacedCredentialLines.delete(channel.id);
      }
      if (snapshot === null) this.channelSnapshots.delete(channel.id);
      else this.channelSnapshots.set(channel.id, snapshot);
    }
  }

  revokeRemovedChannelCredentials(channel: Channel, before: string, after: string): void {
    if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) return;
    const pluginKey = channelPluginKey(channel);
    const plugin = this.runtime.get(pluginKey);
    if (plugin === null) return;
    try {
      this.revokeCredentialLines(
        pluginKey,
        channelBaseUrl(channel, plugin),
        channelProxy(channel),
        channel.id,
        channelPluginConfig(channel, plugin),
        removedCredentialLines(before, after),
      );
    } catch {
      sysError(`plugin credential revoke failed: plugin=${pluginKey} channel_id=${channel.id} category=error`);
    }
  }

  revokeDeletedChannelCredentials(channels: Channel[]): void {
    for (const channel of channels) {
      if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) continue;
      const pluginKey = channelPluginKey(channel);
      const plugin = this.runtime.get(pluginKey);
      if (plugin === null) continue;
      try {
        this.revokeCredentialLines(
          pluginKey,
          channelBaseUrl(channel, plugin),
          channelProxy(channel),
          channel.id,
          channelPluginConfig(channel, plugin),
          pluginCredentialKeyLines(channel.key, multiKeyInfo(channel.channel_info).isMultiKey),
        );
      } catch {
        sysError(`plugin credential revoke failed: plugin=${pluginKey} channel_id=${channel.id} category=error`);
      }
    }
  }

  private revokeReceivedCredential(flow: PluginLoginFlow, credential: PluginCredential): void {
    if (!this.hasHook(flow.plugin, 'revoke')) return;
    void this.performRevoke(
      flow.plugin, flow.baseUrl, flow.proxy, flow.channel.id, flow.config, [credential.data ?? null],
    ).catch((error) => {
      sysError(`plugin credential revoke failed: plugin=${flow.plugin.key} channel_id=${flow.channel.id} category=${errorCategory(error)}`);
    });
  }

  private revokeCredentialLines(
    pluginKey: string,
    baseUrl: string,
    proxy: string | undefined,
    channelId: number,
    config: Record<string, unknown>,
    lines: string[],
  ): void {
    const plugin = this.runtime.get(pluginKey);
    if (plugin === null || !this.hasHook(plugin, 'revoke')) return;
    const credentials: unknown[] = [];
    for (const line of lines) {
      try {
        const credential = parsePluginCredential(line);
        if (credential?.plugin === pluginKey) credentials.push(credential.data ?? null);
      } catch {
        sysError(`plugin credential revoke failed: plugin=${pluginKey} channel_id=${channelId} category=invalid_credential`);
      }
    }
    if (credentials.length === 0) return;
    void this.performRevoke(plugin, baseUrl, proxy, channelId, config, credentials).catch((error) => {
      sysError(`plugin credential revoke failed: plugin=${pluginKey} channel_id=${channelId} category=${errorCategory(error)}`);
    });
  }

  private async performRevoke(
    plugin: LoadedPlugin,
    baseUrl: string,
    proxy: string | undefined,
    channelId: number,
    config: Record<string, unknown>,
    credentials: unknown[],
  ): Promise<void> {
    for (const credential of credentials) {
      try {
        await this.runtime.call(plugin, 'revoke', {
          baseUrl,
          credential,
          apiKey: '',
          config,
        }, {
          baseUrl,
          allowedHosts: [...(plugin.meta.allowedHosts ?? [])],
          proxy,
          tlsInsecureSkipVerify: false,
          timeoutMs: PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS,
          signal: AbortSignal.timeout(PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS),
        });
      } catch (error) {
        sysError(`plugin credential revoke failed: plugin=${plugin.key} channel_id=${channelId} category=${errorCategory(error)}`);
      }
    }
  }

  private rememberReplacedLine(channelId: number, line: string): void {
    if (line === '') return;
    let replaced = this.replacedCredentialLines.get(channelId);
    if (replaced === undefined) {
      replaced = new Set<string>();
      this.replacedCredentialLines.set(channelId, replaced);
    }
    replaced.add(createHash('sha256').update(line).digest('hex'));
  }

  private async refreshLine(channelId: number, keyIndex: number, used: string): Promise<string> {
    const usedCredential = parsePluginCredential(used);
    if (usedCredential === null) throw new Error('channel key is not a plugin credential');
    let current = '';
    let storedKey: string | null = null;
    let replacedLine: string | null = null;
    let storedElsewhere = false;
    let needsLogin = false;
    await this.withRefreshLock(channelId, async () => {
      const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
      if (channel === null) throw new Error('channel not found');
      const plugin = this.pluginOfChannel(channel);
      if (plugin === null || plugin.key !== usedCredential.plugin) throw new Error('channel is not bound to the credential plugin');
      if (!this.hasHook(plugin, 'refresh')) throw new Error('plugin does not export refresh');
      const multiKey = multiKeyInfo(channel.channel_info).isMultiKey;
      const lines = pluginCredentialKeyLines(channel.key, multiKey);
      const index = locatePluginCredentialLine(lines, keyIndex, used, usedCredential);
      if (index < 0) throw new PluginCredentialRemovedError();
      if (lines[index] !== used) {
        current = lines[index];
        storedElsewhere = true;
        return;
      }
      const baseUrl = channelBaseUrl(channel, plugin);
      const config = channelPluginConfig(channel, plugin);
      const proxy = channelProxy(channel);
      const result = decodeRefreshResult(await this.runtime.call(plugin, 'refresh', {
        baseUrl,
        credential: usedCredential.data ?? null,
        apiKey: '',
        config,
      }, {
        baseUrl,
        allowedHosts: [...(plugin.meta.allowedHosts ?? [])],
        proxy,
        tlsInsecureSkipVerify: false,
        timeoutMs: PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS,
        signal: AbortSignal.timeout(PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS),
      }));
      let next: PluginCredential;
      if (result.relogin === true) {
        next = { ...usedCredential, needs_login: true };
      } else {
        if ((result.accountId ?? '') !== '' && (usedCredential.account_id ?? '') !== '' && result.accountId !== usedCredential.account_id) {
          throw new Error('plugin refresh returned another account');
        }
        next = {
          ...usedCredential,
          data: result.credential,
          headers: result.headers ?? {},
          query: result.query ?? {},
          expires_at: result.expiresAt ?? 0,
          needs_login: false,
          ...((result.accountId ?? '') === '' ? {} : { account_id: result.accountId }),
          ...((result.label ?? '') === '' ? {} : { label: result.label }),
        };
      }
      const refreshed = serializePluginCredential(next);
      await withChannelKeyLock(channelId, async () => {
        await this.database.main.$transaction(async (tx) => {
          if (this.database.lockClause() !== '') await tx.$queryRawUnsafe(`SELECT id FROM channel WHERE id = ${channelId} ${this.database.lockClause()}`);
          const stored = await tx.channel.findUnique({ where: { id: channelId }, select: { key: true, channel_info: true } });
          if (stored === null) throw new PluginCredentialRemovedError();
          const storedLines = pluginCredentialKeyLines(stored.key, multiKeyInfo(stored.channel_info).isMultiKey);
          const storedIndex = locatePluginCredentialLine(storedLines, keyIndex, used, usedCredential);
          if (storedIndex < 0) throw new PluginCredentialRemovedError();
          if (storedLines[storedIndex] !== used) {
            current = storedLines[storedIndex];
            storedElsewhere = true;
            return;
          }
          replacedLine = storedLines[storedIndex];
          storedLines[storedIndex] = refreshed;
          const updated = await tx.channel.updateMany({
            where: { id: channelId, key: stored.key },
            data: { key: storedLines.join('\n') },
          });
          if (updated.count !== 1) throw new Error('channel key changed during the credential update');
          current = refreshed;
          storedKey = storedLines.join('\n');
          needsLogin = result.relogin === true;
        });
      });
    });
    if (replacedLine !== null) this.rememberReplacedLine(channelId, replacedLine);
    if (storedElsewhere || storedKey !== null) {
      try { await this.nodeSync.bump(SYNC_TOPIC_CHANNELS); } catch (error) {
        sysError(`failed to synchronize plugin credential: channel_id=${channelId}, category=${errorCategory(error)}`);
      }
    }
    if (needsLogin) {
      await this.health.disable(channelId, PLUGIN_CREDENTIAL_STATUS_REASON, current);
      throw new PluginCredentialNeedsLoginError();
    }
    const storedCredential = parsePluginCredential(current);
    if (storedCredential?.needs_login === true) throw new PluginCredentialNeedsLoginError();
    return current;
  }

  private loginPluginOfChannel(channel: Channel): LoadedPlugin {
    const plugin = this.pluginOfChannel(channel);
    if (plugin === null || !this.hasHook(plugin, 'login')) {
      throw new PluginCredentialError('This channel does not support plugin login');
    }
    if (this.runtime.currentGeneration()?.get(plugin.key, plugin.version) !== plugin) {
      throw new PluginCredentialError('Plugin login flow is no longer valid');
    }
    return plugin;
  }

  private async loadLoginFlow(
    identity: PluginLoginIdentity,
    token: string,
    pluginKey = '',
  ): Promise<PluginLoginFlow> {
    if (token === '' || identity.userId <= 0 || identity.sessionId === '') {
      throw new PluginCredentialError('Invalid plugin login flow');
    }
    let record;
    try {
      record = await getAuthFlow(this.database.main, token, {
        purpose: AUTH_FLOW_PURPOSE_PLUGIN_LOGIN,
        provider: pluginKey === '' ? undefined : pluginKey,
        userId: identity.userId,
        sessionId: identity.sessionId,
      });
    } catch {
      throw new PluginCredentialError('Invalid or expired plugin login flow');
    }
    const payload = decodeLoginPayload(record.payload);
    if (
      payload.pluginKey !== record.provider ||
      payload.administratorId !== record.userId ||
      payload.sessionId !== record.sessionId
    ) {
      throw new PluginCredentialError('Invalid or expired plugin login flow');
    }
    const channel = await this.database.main.channel.findUnique({ where: { id: payload.channelId } });
    if (channel === null || channelPluginKey(channel) !== payload.pluginKey) {
      throw new PluginCredentialError('Invalid or expired plugin login flow');
    }
    const plugin = this.loginPluginOfChannel(channel);
    if (plugin.version !== payload.pluginVersion) {
      throw new PluginCredentialError('Invalid or expired plugin login flow');
    }
    const baseUrl = channelBaseUrl(channel, plugin);
    const config = channelPluginConfig(channel, plugin);
    const proxy = channelProxy(channel);
    const lines = parsedCredentialLines(channel);
    const credential = payload.keyIndex === null ? null : lines[payload.keyIndex] ?? null;
    const stored = credential?.plugin === plugin.key ? credential : null;
    return { token, record, payload, channel, plugin, baseUrl, config, proxy, lines, stored };
  }

  private loginResult(flow: PluginLoginFlow, step: PluginLoginStepView): PluginLoginResult {
    return {
      flow: flow.token,
      channel_id: flow.channel.id,
      channel_name: flow.channel.name,
      plugin: flow.plugin.key,
      step,
    };
  }

  private logCredentialFailure(category: string, flow: PluginLoginFlow): void {
    sysError(`plugin login failed: plugin=${flow.plugin.key} channel_id=${flow.channel.id} step=${flow.payload.step || 'start'} category=${category}`);
  }

  private loginCallbackInput(
    flow: PluginLoginFlow,
    params: Record<string, string>,
  ): PluginLoginHookInput {
    if (Object.hasOwn(params, 'state') && params.state !== flow.token) {
      this.logCredentialFailure('state_mismatch', flow);
      throw new PluginCredentialError('The callback does not belong to this login');
    }
    if (flow.payload.issuer !== '' && params.iss !== flow.payload.issuer) {
      this.logCredentialFailure('issuer_mismatch', flow);
      throw new PluginCredentialError('The callback issuer does not match');
    }
    if (Object.hasOwn(params, 'error')) {
      const code = /^[A-Za-z0-9_.-]{1,64}$/.test(params.error) ? params.error : 'unknown_error';
      this.logCredentialFailure('vendor_error', flow);
      throw new PluginCredentialError('The login was refused: {{error}}', { error: code });
    }
    if (callbackBytes(params) > MAX_PLUGIN_LOGIN_INPUT_BYTES) {
      throw new PluginCredentialError('The pasted address is not a valid callback address');
    }
    return { callback: { ...params } };
  }

  private loginFieldsInput(flow: PluginLoginFlow, fields: Record<string, string>): PluginLoginHookInput {
    if (Object.keys(fields).length > 32 || callbackBytes(fields) > MAX_PLUGIN_LOGIN_INPUT_BYTES) {
      throw new PluginCredentialError('This login step does not accept this input');
    }
    for (const [name, value] of Object.entries(fields)) {
      if (!flow.payload.fields.some((field) => field.name === name)) {
        throw new PluginCredentialError('Login field {{field}} is invalid', { field: name });
      }
      if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 8192 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new PluginCredentialError('This login step does not accept this input');
      }
    }
    for (const field of flow.payload.fields) {
      if (field.required && (fields[field.name] ?? '').trim() === '') {
        throw new PluginCredentialError('Login field {{field}} is required', { field: field.name });
      }
    }
    return { fields: { ...fields } };
  }

  private async releaseLoginPayload(
    flow: PluginLoginFlow,
    payload: PluginLoginPayload,
  ): Promise<void> {
    const released = { ...payload, seq: payload.seq + 1, claimedUntil: 0 };
    const updated = await updateAuthFlowPayload(
      this.database.main,
      flow.token,
      loginFlowMatch(payload),
      marshal(payload, true),
      marshal(released, true),
    );
    if (!updated) throw new PluginCredentialError('Invalid or expired plugin login flow');
  }

  private async claimAndCallLogin(
    flow: PluginLoginFlow,
    input: PluginLoginHookInput,
  ): Promise<PluginLoginResult> {
    const now = Date.now();
    if (flow.payload.claimedUntil > now) {
      throw new PluginCredentialError('Plugin login is already being processed');
    }
    const claimed: PluginLoginPayload = {
      ...flow.payload,
      seq: flow.payload.seq + 1,
      claimedUntil: now + PLUGIN_LOGIN_CLAIM_MS,
    };
    const updated = await updateAuthFlowPayload(
      this.database.main,
      flow.token,
      loginFlowMatch(flow.payload),
      marshal(flow.payload, true),
      marshal(claimed, true),
    );
    if (!updated) throw new PluginCredentialError('Plugin login is already being processed');
    flow = { ...flow, payload: claimed };
    try {
      return await this.callLogin(flow, input);
    } catch (error) {
      if (error instanceof PluginCredentialError) throw error;
      throw new PluginCredentialError('Plugin login failed');
    }
  }

  private async callLogin(flow: PluginLoginFlow, input: PluginLoginHookInput | null): Promise<PluginLoginResult> {
    const context: PluginCredentialContext = {
      baseUrl: flow.baseUrl,
      config: flow.config,
      login: {
        redirectUri: `${this.env.server.frontendBaseUrl.replace(/\/+$/, '')}/oauth/plugin/${flow.plugin.key}/callback`,
        state: flow.token,
        nonce: flow.payload.nonce,
        codeChallenge: createHash('sha256').update(flow.payload.codeVerifier, 'utf8').digest('base64url'),
        codeChallengeMethod: 'S256',
        codeVerifier: flow.payload.codeVerifier,
        session: flow.payload.session,
      },
    };
    if (flow.stored?.data !== undefined && flow.stored.data !== null) context.credential = flow.stored.data;
    let raw: unknown;
    try {
      raw = await this.runtime.callPath(
        flow.plugin,
        ['login'],
        [context, input],
        {
          baseUrl: flow.baseUrl,
          allowedHosts: [...(flow.plugin.meta.allowedHosts ?? [])],
          proxy: flow.proxy,
          tlsInsecureSkipVerify: false,
          timeoutMs: PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS,
          hookArgs: ['ctx', 'input'],
        },
      );
    } catch (error) {
      await this.releaseLoginPayload(flow, flow.payload).catch(() => {});
      this.logCredentialFailure('hook_error', flow);
      const message = error instanceof PluginRuntimeError && error.kind === 'throw' && error.message !== ''
        ? error.message
        : 'the plugin returned an invalid step';
      throw new PluginCredentialError('Plugin login failed: {{error}}', {
        error: message.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 512),
      });
    }
    let step: DecodedLoginStep;
    try {
      step = decodeLoginStep(raw);
    } catch {
      await this.releaseLoginPayload(flow, flow.payload).catch(() => {});
      this.logCredentialFailure('invalid_result', flow);
      throw new PluginCredentialError('Plugin login returned an invalid result');
    }
    if (step.type === 'done') {
      return this.finishLogin(flow, step.credential!);
    }
    const now = Date.now();
    const next: PluginLoginPayload = {
      ...flow.payload,
      seq: flow.payload.seq + 1,
      step: step.type,
      issuer: step.type === 'redirect' || step.type === 'paste' ? step.issuer : '',
      fields: step.type === 'fields' ? step.view.fields ?? [] : [],
      interval: step.interval,
      nextPollAt: now + step.interval * 1000,
      deviceExpiresAt: step.type === 'device'
        ? Math.min(now + PLUGIN_LOGIN_FLOW_TTL_MS, flow.record.expiresAt.getTime(), now + step.expiresIn * 1000)
        : 0,
      session: step.sessionProvided ? step.session : flow.payload.session,
      view: step.view,
      claimedUntil: 0,
    };
    const updated = await updateAuthFlowPayload(
      this.database.main,
      flow.token,
      loginFlowMatch(flow.payload),
      marshal(flow.payload, true),
      marshal(next, true),
    );
    if (!updated) throw new PluginCredentialError('Invalid or expired plugin login flow');
    return this.loginResult({ ...flow, payload: next }, step.view);
  }

  private async finishLogin(
    flow: PluginLoginFlow,
    result: PluginLoginCredentialResult,
  ): Promise<PluginLoginResult> {
    const credential: PluginCredential = {
      type: 'plugin_credential',
      plugin: flow.plugin.key,
      data: result.credential,
      headers: result.headers ?? {},
      query: result.query ?? {},
      expires_at: result.expiresAt,
      account_id: result.accountId,
      label: result.label,
      needs_login: false,
    };
    const revoke = async (): Promise<void> => {
      if (result.accountId !== '') {
        try {
          if (await this.pluginAccountLoggedIn(flow.plugin.key, result.accountId)) return;
        } catch {
          return;
        }
      }
      this.revokeReceivedCredential(flow, credential);
    };
    try {
      await consumeAuthFlowOnRunner(this.database.main, flow.token, loginFlowMatch(flow.payload));
    } catch {
      await revoke();
      throw new PluginCredentialError('Invalid or expired plugin login flow');
    }
    try {
      const stored = await this.storeLoginCredential(flow, credential);
      return {
        flow: flow.token,
        channel_id: flow.channel.id,
        channel_name: stored.channelName,
        plugin: flow.plugin.key,
        step: { type: 'done', credential: stored.view },
      };
    } catch (error) {
      await revoke();
      if (error instanceof PluginCredentialError) throw error;
      this.logCredentialFailure('store_failed', flow);
      throw new PluginCredentialError('Could not store the plugin credential');
    }
  }

  private async pluginAccountLoggedIn(pluginKey: string, accountId: string): Promise<boolean> {
    if (accountId === '') return false;
    const channels = await this.database.main.channel.findMany({ where: { type: CHANNEL_TYPE_TASK_PLUGIN } });
    return channels.some((channel) => pluginCredentialKeyLines(channel.key, multiKeyInfo(channel.channel_info).isMultiKey).some((line) => {
      const credential = parsePluginCredential(line);
      return credential?.plugin === pluginKey && credential.account_id === accountId;
    }));
  }

  private async storeLoginCredential(
    flow: PluginLoginFlow,
    credential: PluginCredential,
  ): Promise<{ channelName: string; view: PluginCredentialView }> {
    if (flow.payload.add && flow.payload.keyIndex !== null) {
      throw new PluginCredentialError('Invalid plugin login target');
    }
    const accountId = credential.account_id ?? '';
    if (flow.stored !== null && (flow.stored.account_id ?? '') !== '' && accountId !== '' &&
      flow.stored.account_id !== accountId) {
      throw new PluginCredentialError('A different account is already stored on this credential line');
    }
    const line = credentialLine(credential);
    if (Buffer.byteLength(line, 'utf8') > 64 * 1024) {
      throw new PluginCredentialError('Plugin credential is too large');
    }
    return this.withPluginCredentialWriteLock(async () => {
      const result = await withChannelKeyLock(flow.channel.id, () => this.database.main.$transaction(async (tx) => {
        const lockClause = this.database.lockClause();
        if (lockClause !== '') {
          await tx.$queryRawUnsafe(`SELECT id FROM channel WHERE type = ${CHANNEL_TYPE_TASK_PLUGIN} ORDER BY id ${lockClause}`);
        }
        const channels = await tx.channel.findMany({
          where: { type: CHANNEL_TYPE_TASK_PLUGIN },
          orderBy: { id: 'asc' },
        });
        const target = channels.find((channel) => channel.id === flow.channel.id);
        if (target === undefined) throw new PluginCredentialError('The channel changed during plugin login');
        if (target.type !== CHANNEL_TYPE_TASK_PLUGIN || channelPluginKey(target) !== flow.plugin.key) {
          throw new PluginCredentialError("This channel's plugin does not support login");
        }
        if (target.key.trim().startsWith('[')) {
          throw new PluginCredentialError("This channel's key format cannot hold plugin credentials");
        }
        const oldInfo = multiKeyInfo(target.channel_info);
        const lines = [...pluginCredentialKeyLines(target.key, oldInfo.isMultiKey)];
        let index = lines.length;
        let convertToMultiKey = false;
        if (flow.payload.keyIndex !== null) {
          index = flow.payload.keyIndex;
          if (index < 0 || index >= lines.length) throw new PluginCredentialError('Credential index out of range');
          const stored = parsePluginCredential(lines[index]);
          if (stored?.plugin === flow.plugin.key && (stored.account_id ?? '') !== '' && accountId !== '' &&
            stored.account_id !== accountId) {
            throw new PluginCredentialError('Logged in to a different account than the credential being replaced');
          }
        } else if (!oldInfo.isMultiKey && flow.payload.add && lines.length === 1) {
          lines[0] = lines[0].trim();
          if (lines[0].includes('\n')) throw new PluginCredentialError("This channel's key cannot hold another account");
          convertToMultiKey = true;
        } else if (!flow.payload.add) {
          index = 0;
        }
        if (accountId !== '') {
          for (const candidate of channels) {
            if (channelPluginKey(candidate) !== flow.plugin.key) continue;
            for (const [lineIndex, candidateLine] of pluginCredentialKeyLines(candidate.key, multiKeyInfo(candidate.channel_info).isMultiKey).entries()) {
              if (candidate.id === target.id && lineIndex === index) continue;
              const stored = parsePluginCredential(candidateLine);
              if (stored?.plugin === flow.plugin.key && stored.account_id === accountId) {
                throw new PluginCredentialError('This account is already logged in on another credential of this plugin');
              }
            }
          }
        }
        if (index === lines.length) lines.push(line);
        else lines[index] = line;
        const now = Math.floor(Date.now() / 1000);
        const info: MultiKeyInfo = convertToMultiKey ? {
          ...oldInfo,
          isMultiKey: true,
          mode: oldInfo.mode || 'random',
          pollingIndex: 0,
          statuses: {},
          statusesNull: false,
          disabledReasons: {},
          disabledTimes: {},
          raw: { ...oldInfo.raw },
        } : {
          ...oldInfo,
          statuses: { ...oldInfo.statuses },
          disabledReasons: { ...oldInfo.disabledReasons },
          disabledTimes: { ...oldInfo.disabledTimes },
          raw: { ...oldInfo.raw },
        };
        if (convertToMultiKey) {
          const stored = parsePluginCredential(lines[0]);
          if (stored?.needs_login === true) {
            info.statuses[0] = CHANNEL_STATUS_AUTO_DISABLED;
            info.disabledReasons[0] = PLUGIN_LOGIN_REQUIRED_REASON;
            info.disabledTimes[0] = BigInt(now);
          }
        }
        const hostReasons = [PLUGIN_LOGIN_REQUIRED_REASON, PLUGIN_CREDENTIAL_STATUS_REASON];
        let keyStillDisabled = false;
        if (info.isMultiKey) {
          info.raw['multi_key_size'] = lines.length;
          if (info.statuses[index] === CHANNEL_STATUS_AUTO_DISABLED && hostReasons.includes(info.disabledReasons[index] ?? '')) {
            delete info.statuses[index];
            delete info.disabledReasons[index];
            delete info.disabledTimes[index];
          }
          keyStillDisabled = info.statuses[index] !== undefined;
          hostReasons.push(PLUGIN_ALL_KEYS_DISABLED_REASON);
        }
        const other = pluginRecord(safeJson(target.other_info));
        const reason = typeof other['status_reason'] === 'string' ? other['status_reason'] : '';
        let status = target.status;
        if (!keyStillDisabled && status === CHANNEL_STATUS_AUTO_DISABLED && hostReasons.includes(reason)) {
          status = CHANNEL_STATUS_ENABLED;
          delete other['status_reason'];
          other['status_time'] = now;
        }
        const changed = await tx.channel.updateMany({
          where: { id: target.id },
          data: {
            key: lines.join('\n'),
            status,
            other_info: marshal(other),
            channel_info: multiKeyJson(info),
          },
        });
        if (changed.count !== 1) throw new PluginCredentialError('The channel changed during plugin login');
        if (status !== target.status) {
          await tx.ability.updateMany({
            where: { channel_id: target.id },
            data: { enabled: status === CHANNEL_STATUS_ENABLED },
          });
        }
        return {
          channelName: target.name,
          oldLine: pluginCredentialKeyLines(target.key, oldInfo.isMultiKey)[index] ?? '',
          index,
        };
      }, { timeout: 15_000, maxWait: 10_000 }));
      if (result.oldLine !== '') this.rememberReplacedLine(flow.channel.id, result.oldLine);
      this.bumpChannelSync();
      return {
        channelName: result.channelName,
        view: {
          index: result.index,
          label: credential.label ?? '',
          account_id: accountId,
          expires_at: credential.expires_at ?? 0,
          needs_login: false,
        },
      };
    });
  }

  private async bumpChannelSync(): Promise<void> {
    try { await this.nodeSync.bump(SYNC_TOPIC_CHANNELS); } catch (error) {
      sysError(`failed to synchronize plugin credential: category=${errorCategory(error)}`);
    }
  }

  private async withPluginCredentialWriteLock<T>(action: () => Promise<T>): Promise<T> {
    if (this.database.mainSource.engine !== 'sqlite') return action();
    const run = this.pluginWriteTail.then(action, action);
    this.pluginWriteTail = run.then(() => {}, () => {});
    return run;
  }

  private pluginOfChannel(channel: Channel): LoadedPlugin | null {
    if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) return null;
    const pluginKey = channelPluginKey(channel);
    return pluginKey === '' ? null : this.runtime.get(pluginKey);
  }

  private hasHook(plugin: LoadedPlugin, hook: string): boolean {
    return plugin.exportTypes[hook] === 'function';
  }

  private expiresWithin(credential: PluginCredential, marginSeconds: number, now = Math.floor(Date.now() / 1000)): boolean {
    return typeof credential.expires_at === 'number' && credential.expires_at > 0 && credential.expires_at < now + marginSeconds;
  }

  private async withRefreshLock(channelId: number, action: () => Promise<void>): Promise<void> {
    if (this.database.mainSource.engine === 'sqlite') {
      while (this.sqliteLocks.has(channelId)) {
        const waiting = this.sqliteLocks.get(channelId)!;
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([waiting, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new PluginRefreshLockTimeoutError()), PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS);
          })]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      let release!: () => void;
      const lock = new Promise<void>((resolve) => { release = resolve; });
      this.sqliteLocks.set(channelId, lock);
      try { await action(); } finally { this.sqliteLocks.delete(channelId); release(); }
      return;
    }
    await this.database.main.$transaction(async (tx) => {
      if (this.database.mainSource.engine === 'postgres') {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${0x6e617069}, ${channelId})`;
      } else {
        const name = `new-api:plugin-refresh:${channelId}`;
        const rows = await tx.$queryRaw<Array<{ acquired: bigint | number | null }>>`SELECT GET_LOCK(${name}, 60) AS acquired`;
        if (rows[0]?.acquired !== 1 && rows[0]?.acquired !== 1n) throw new PluginRefreshLockTimeoutError();
        try { await action(); } finally { await tx.$executeRaw`SELECT RELEASE_LOCK(${name})`; }
        return;
      }
      await action();
    }, { timeout: 65_000, maxWait: 10_000 });
  }
}
