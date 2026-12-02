/**
 * Port of the option control plane: `controller/option.go`,
 * `controller/payment_compliance.go`, `controller/pricing.go:ResetModelRatio`,
 * `model/option.go:UpdateOption`, `model/passkey_option.go`,
 * `model/request_policy.go`, and `service/node_sync.go:GetNodeSyncStatus`'s
 * option-facing half.
 *
 * Go keeps one in-memory `common.OptionMap` that every package reads; this port
 * keeps the `options` table as the source of truth (the runtime settings and
 * pricing loaders query rows per request) and mirrors Go's write order exactly:
 * persist, bump the `options` sync topic so the other nodes reload, then apply
 * dotted keys to the registered config structs (`updateOptionMap`'s
 * `handleConfigUpdate` half).
 */

import { Injectable } from '@nestjs/common';

import { generateHMACWithKey, hmacEqual } from '../common/crypto';
import { marshal, unmarshal } from '../common/json';
import { newMessage } from '../common/message';
import { sessionSecret } from '../common/session-secret';
import { DatabaseService } from '../db/database';
import {
  effectivePasskeyRPID,
  getPasskeySettings,
  lockPasskeyDomainSettings,
  normalizePasskeyRPID,
  parsePasskeyRPIDs,
  relyingPartyIDs,
  withPasskeyDefaults,
  type PasskeySettings,
} from '../model/passkey';
import { NodeSyncService, SYNC_TOPIC_OPTIONS } from './node-sync';
import type { DatabaseEngine } from '../db/dsn';
import {
  defaultRelayModelSettings,
  type RelayModelSettings,
} from '../model/relay-model';
import {
  getModelPricingSnapshot,
  previewModelPricing,
  updateModelPricing,
  type ModelPricingChange,
  type ModelPricingPlugins,
  type ModelPricingSnapshot,
  type PricingValues,
} from '../model/model-pricing-config';
import {
  previewModelPricingConversion,
  type ModelPricingConversion,
} from '../model/model-pricing-conversion';
import {
  billingDetailsJson,
  resolveCacheWriteMode,
  resolveLegacyBillingDetails,
  type ModelPricingDescription,
} from '../model/model-pricing-description';
import { PluginRuntime } from '../plugin-runtime/runtime';
import { TaskModelAliasService } from './task-model-alias';
import { TaskPluginPricingService, type TaskPluginPricingIssue } from './task-plugin-pricing';
import {
  loadWaffoPancakeSettings,
  saveWaffoPancakeConfig,
  type WaffoPancakeSettings,
} from './payment/waffo-pancake';
import { BUILTIN_BILLING_EXPR } from '../setting/billing-setting/builtin-billing';
import { globalConfig, parseGoBool, parseGoFloat } from '../setting/config/config-manager';
import { validateChannelTestConcurrency } from '../setting/operation-setting/monitor-setting';
import { currentComplianceTermsVersion, isPaymentComplianceConfirmed } from '../setting/operation-setting/payment-setting';
import { automaticDisableKeywordsToString } from '../setting/operation-setting/operation-setting';
import { validateLogMaxRangeDays } from '../setting/operation-setting/log-setting';
import { validateQuotaOption } from '../setting/operation-setting/quota-setting';
import { validateSystemTaskRetentionDays } from '../setting/operation-setting/system-task-setting';
import { DEFAULT_MODEL_RATIOS } from '../setting/ratio-setting/default-pricing';
import { loadPricingSettings, resolveCompletionRatioInfo } from '../setting/ratio-setting/pricing';
import { TOOL_PRICE_OPTION_KEY, validateToolPricesJSON } from '../setting/tool-price-setting';

/** `controller/option.go:completionRatioMetaOptionKeys`. */
const COMPLETION_RATIO_META_OPTION_KEYS = [
  'ModelPrice',
  'ModelRatio',
  'CompletionRatio',
  'CacheRatio',
  'CreateCacheRatio',
  'ImageRatio',
  'AudioRatio',
  'AudioCompletionRatio',
];

/** `controller/option.go:GetOptions`' excluded and sensitive-key rules. */
const EXCLUDED_OPTION_KEYS = new Set([
  'theme.frontend',
  'billing_setting.billing_mode',
  'billing_setting.billing_expr',
  'ResendKeyConfigured',
]);
const SENSITIVE_OPTION_SUFFIXES = ['Token', 'Secret', 'Key', 'secret', 'api_key', 'private_key'];

const PAYMENT_COMPLIANCE_OPTION_PREFIX = 'payment_setting.compliance_';
/** `setting/request_plugin_setting.InstancesOption`. */
const REQUEST_PLUGIN_INSTANCES_OPTION_KEY = 'request_plugin_setting.instances';

/** `setting/ratio_setting.AutomaticRetryStatusCodeRanges`, as the console edits it. */
const AUTOMATIC_RETRY_STATUS_CODES_DEFAULT = '100-199,300-399,401-407,409-499,500-503,505-523,525-599';

/** `model/request_policy.go`'s known affinity fields and scalar policy keys. */
const REQUEST_POLICY_AFFINITY_FIELDS = [
  'enabled',
  'session_mode',
  'switch_on_success',
  'keep_on_channel_disabled',
  'max_entries',
  'default_ttl_seconds',
  'rules',
];
const REQUEST_POLICY_SCALAR_KEYS = new Set([
  'AutomaticEnableChannelEnabled',
  'ChannelDisableThreshold',
  'monitor_setting.auto_test_channel_enabled',
  'monitor_setting.auto_test_channel_minutes',
  'monitor_setting.channel_test_concurrency',
  'monitor_setting.channel_test_mode',
  'RetryTimes',
  'AutomaticRetryStatusCodes',
  'AutomaticDisableChannelEnabled',
  'AutomaticDisableStatusCodes',
  'AutomaticDisableKeywords',
]);

export interface OptionEntry {
  key: string;
  value: string;
}

/** `model.PasskeyDomainChange` — the preview and the saved result. */
export interface PasskeyDomainChange {
  rp_id: string;
  legacy_rp_ids: string;
  origins: string;
  previous_rp_id: string;
  effective_rp_id: string;
  removed_rp_ids: string[];
  affected_credentials: number;
  unknown_credentials: number;
  confirmation_required: boolean;
  removal_confirmation: string;
}

/** `model.PasskeyDomainRemovalError` — HTTP 409 with the change attached. */
export class PasskeyDomainRemovalError extends Error {
  constructor(readonly change: PasskeyDomainChange) {
    super('Review the affected Passkeys and confirm the domain removal.');
    this.name = 'PasskeyDomainRemovalError';
  }
}

interface StatusCodeRange {
  start: number;
  end: number;
}

/** `strconv.Atoi` — an optionally signed integer, nothing else. */
function parseAtoi(value: string): number | null {
  if (!/^[-+]?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** `operation_setting.ParseHTTPStatusCodeRanges` — parse, sort, merge. */
export function parseHTTPStatusCodeRanges(input: string): StatusCodeRange[] {
  const text = input.trim();
  if (text === '') return [];
  const ranges: StatusCodeRange[] = [];
  const invalid: string[] = [];
  for (const segment of text.replace(/，/g, ',').split(',')) {
    const token = segment.trim();
    if (token === '') continue;
    const parsed = parseHTTPStatusCodeToken(token);
    if (parsed === null) {
      invalid.push(token);
      continue;
    }
    ranges.push(parsed);
  }
  if (invalid.length > 0) {
    throw new Error(`invalid http status code rules: ${invalid.join(', ')}`);
  }
  if (ranges.length === 0) return [];
  ranges.sort((a, b) => (a.start === b.start ? a.end - b.end : a.start - b.start));
  const merged: StatusCodeRange[] = [ranges[0]];
  for (const range of ranges.slice(1)) {
    const last = merged[merged.length - 1];
    if (range.start <= last.end + 1) {
      if (range.end > last.end) last.end = range.end;
      continue;
    }
    merged.push(range);
  }
  return merged;
}

/** `operation_setting.parseHTTPStatusCodeToken`; token errors share the aggregate message. */
function parseHTTPStatusCodeToken(rawToken: string): StatusCodeRange | null {
  const token = rawToken.trim().replaceAll(' ', '');
  if (token === '') return null;
  if (token.includes('-')) {
    const parts = token.split('-');
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return null;
    const start = parseAtoi(parts[0]);
    const end = parseAtoi(parts[1]);
    if (start === null || end === null || start > end || start < 100 || end > 599) return null;
    return { start, end };
  }
  const code = parseAtoi(token);
  if (code === null || code < 100 || code > 599) return null;
  return { start: code, end: code };
}

/** `controller/option.go:isPositiveOptionValue`. */
function isPositiveOptionValue(value: string): boolean {
  const trimmed = value.trim();
  if (/^[+-]?\d+$/.test(trimmed)) return Number(trimmed) > 0;
  const parsed = parseGoFloat(trimmed);
  return parsed !== null && parsed > 0;
}

/** A JSON object value, or an empty object for anything Go's map decode would reject. */
function objectOf(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = unmarshal(raw);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function numberMapOf(raw: string | undefined): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [name, value] of Object.entries(objectOf(raw))) {
    if (typeof value === 'number' && Number.isFinite(value)) result[name] = value;
  }
  return result;
}

function stringMapOf(raw: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(objectOf(raw))) {
    if (typeof value === 'string') result[name] = value;
  }
  return result;
}

/** `ratio_setting.CheckGroupRatio`. */
function checkGroupRatio(jsonStr: string): void {
  let parsed: unknown;
  try {
    parsed = unmarshal(jsonStr);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('json: cannot unmarshal object into Go value of type map[string]float64');
  }
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`json: cannot unmarshal ${typeof value} into Go value of type float64`);
    }
    if (value < 0) throw new Error(`group ratio must be not less than 0: ${name}`);
  }
}

/** `setting.CheckModelRequestRateLimitGroup`, without Go's int64 ceiling that a
 * JS number cannot represent; values beyond a safe integer are refused instead. */
function checkModelRequestRateLimitGroup(jsonStr: string): void {
  let parsed: unknown;
  try {
    parsed = unmarshal(jsonStr);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('json: cannot unmarshal object into Go value of type map[string][2]int');
  }
  for (const [group, limits] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(limits) || limits.length !== 2) {
      throw new Error(`json: cannot unmarshal into Go value of type [2]int for group ${group}`);
    }
    const [total, success] = limits as unknown[];
    if (typeof total !== 'number' || typeof success !== 'number' || !Number.isSafeInteger(total) || !Number.isSafeInteger(success)) {
      throw new Error(`json: cannot unmarshal into Go value of type int for group ${group}`);
    }
    if (total < 0 || success < 1) {
      throw new Error(`group ${group} has negative rate limit values: [${total}, ${success}]`);
    }
  }
}

/** `model_setting.ValidateGeminiSafetySettings` — the type contract of the value. */
function validateGeminiSafetySettings(value: string): void {
  let parsed: unknown;
  try {
    parsed = unmarshal(value);
  } catch (error) {
    throw new Error(`Gemini safety settings must be a JSON string map: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Gemini safety settings must be a JSON string map');
  }
  for (const threshold of Object.values(parsed as Record<string, unknown>)) {
    if (typeof threshold !== 'string') {
      throw new Error('Gemini safety settings must be a JSON string map');
    }
  }
}

/** `model_setting.ValidateClaudeDefaultMaxTokens` — a map of model to integer. */
function validateClaudeDefaultMaxTokens(value: string): void {
  let parsed: unknown;
  try {
    parsed = unmarshal(value);
  } catch (error) {
    throw new Error(`Claude default max tokens must be a JSON map of model to integer: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Claude default max tokens must be a JSON map of model to integer');
  }
  for (const [model, maxTokens] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens)) {
      throw new Error(`Claude default max tokens must be a JSON map of model to integer: json: cannot unmarshal into Go value of type int for ${model}`);
    }
    if (maxTokens < 0) {
      throw new Error(`negative Claude default max_tokens ${maxTokens} for "${model}"`);
    }
  }
}

/** `service.ValidateTaskArtifactBaseURL`, message for message. */
function validateTaskArtifactBaseURL(raw: string): void {
  const trimmed = raw.trim();
  if (trimmed === '') throw new Error('task artifact base URL is empty');
  if (raw !== trimmed) throw new Error('task artifact base URL must not contain surrounding whitespace');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('task artifact base URL is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('task artifact base URL must use http or https');
  }
  if (parsed.hostname === '' || parsed.username !== '' || parsed.password !== '') {
    throw new Error('task artifact base URL must contain a host and no userinfo');
  }
  if (parsed.search !== '' || parsed.hash !== '' || raw.includes('#')) {
    throw new Error('task artifact base URL must not contain a query or fragment');
  }
}

/** One JSON object of finite numbers — the shape the ratio options must hold. */
function validateNumberRatioJSON(value: string): void {
  let parsed: unknown;
  try {
    parsed = unmarshal(value);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('json: cannot unmarshal object into Go value of type map[string]float64');
  }
  for (const entry of Object.values(parsed as Record<string, unknown>)) {
    if (typeof entry !== 'number' || !Number.isFinite(entry)) {
      throw new Error('json: cannot unmarshal into Go value of type float64');
    }
  }
}

@Injectable()
export class OptionAdminService {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
    private readonly pluginRuntime: PluginRuntime,
    private readonly taskAliases: TaskModelAliasService,
    private readonly taskPluginPricing: TaskPluginPricingService,
  ) {}

  /**
   * `common.OptionMap`: the persisted rows, plus every registered config's
   * current value for a key no row has written yet — Go seeds the map with the
   * settings' defaults the same way.
   */
  async optionMap(): Promise<Record<string, string>> {
    const rows = await this.database.main.option.findMany({ select: { key: true, value: true } });
    const map: Record<string, string> = {};
    for (const row of rows) map[row.key] = row.value;
    for (const [key, value] of Object.entries(globalConfig.exportAllConfigs())) {
      if (!(key in map)) map[key] = value;
    }
    return map;
  }

  /** `controller.GetOptions` — the entries, then the four assembled keys. */
  async getOptions(): Promise<OptionEntry[]> {
    const map = await this.optionMap();
    const entries: OptionEntry[] = [];
    const pricingValues: Record<string, string> = {};
    for (const [key, value] of Object.entries(map)) {
      if (EXCLUDED_OPTION_KEYS.has(key)) continue;
      if (SENSITIVE_OPTION_SUFFIXES.some((suffix) => key.endsWith(suffix))) continue;
      entries.push({ key, value });
      if (COMPLETION_RATIO_META_OPTION_KEYS.includes(key)) pricingValues[key] = value;
    }
    entries.push({
      key: 'ResendKeyConfigured',
      value: (map['ResendApiKey'] ?? '').trim() !== '' ? 'true' : 'false',
    });
    // The effective expressions the console prices with, builtins included.
    entries.push({ key: 'billing_setting.billing_mode', value: marshal(billingModeCopy(map), true) });
    entries.push({ key: 'billing_setting.billing_expr', value: marshal(billingExprCopy(map), true) });
    entries.push({ key: 'CompletionRatioMeta', value: completionRatioMetaValue(pricingValues) });
    return entries;
  }

  /** `controller.UpdateOption` after the value has become a string. Passkey
   * domain writes return the resulting change for the audit trail. */
  async updateOption(key: string, value: string): Promise<PasskeyDomainChange | null> {
    if (key === 'QuotaForInviter' || key === 'QuotaForInvitee') {
      if (isPositiveOptionValue(value) && !isPaymentComplianceConfirmed()) {
        throw newMessage('Payment, redemption, subscription, and invitation reward features are disabled. The administrator must confirm compliance terms before enabling them.');
      }
    } else {
      if (key.startsWith(PAYMENT_COMPLIANCE_OPTION_PREFIX)) {
        throw newMessage('Compliance confirmation fields cannot be changed through the general settings API');
      }
      // The request plugin API validates each instance config.
      if (key === REQUEST_PLUGIN_INSTANCES_OPTION_KEY) {
        throw newMessage('Request plugin instances cannot be changed through the general settings API');
      }
    }
    if (key === 'TaskPublicAddress' && value !== '') {
      validateTaskArtifactBaseURL(value);
    }
    switch (key) {
      case 'theme.frontend':
        if (value !== 'default') {
          throw newMessage('The Classic frontend has been removed. The theme can only be set to default');
        }
        break;
      case 'GroupRatio':
        checkGroupRatio(value);
        break;
      case 'gemini.safety_settings':
        validateGeminiSafetySettings(value);
        break;
      case 'claude.default_max_tokens':
        validateClaudeDefaultMaxTokens(value);
        break;
      case TOOL_PRICE_OPTION_KEY:
        validateToolPricesJSON(value);
        break;
      case 'ImageRatio':
        validateNumberRatioJSON(value);
        break;
      case 'AudioRatio':
      case 'AudioCompletionRatio':
      case 'CreateCacheRatio':
        validateNumberRatioJSON(value);
        break;
      case 'ModelRequestRateLimitGroup':
        checkModelRequestRateLimitGroup(value);
        break;
      case 'AutomaticDisableStatusCodes':
      case 'AutomaticRetryStatusCodes':
        parseHTTPStatusCodeRanges(value);
        break;
      case 'billing_setting.billing_expr': {
        const expressions = billingExprDraft(value);
        // `model.ValidateModelPricing` compiles each expression against the
        // pricing rules; the Node billing engine re-reads the row and validates
        // at use, so the draft's shape is what the write path checks here.
        void expressions;
        break;
      }
      case 'billing_setting.plugin_billing_expr': {
        const expressions = pluginBillingExprDraft(value);
        for (const [exprKey] of Object.entries(expressions)) {
          if (!exprKey.includes('::') || exprKey.split('::')[0] === '' || exprKey.split('::')[1]?.trim() === '') {
            throw new Error(`invalid plugin billing expression key: ${exprKey}`);
          }
        }
        break;
      }
      default:
        break;
    }
    if (this.isPasskeyDomainOption(key)) {
      return await this.updatePasskeyDomainOptions({ [key]: value }, false, '');
    }
    if (this.isRequestPolicyOption(key)) {
      await this.updateRequestPolicyOptions({ [key]: value });
      return null;
    }
    this.validateOptionValue(key, value);
    await this.persistOption(key, value);
    return null;
  }

  /** `model.validateOptionValue` — the checks every generic write passes. */
  private validateOptionValue(key: string, value: string): void {
    validateQuotaOption(key, value);
    if (key === 'EmailProvider' && value !== 'smtp' && value !== 'resend') {
      throw newMessage('Email sending method must be SMTP or Resend');
    }
    // ResendApiKey/ResendFrom: Go re-checks the whole Resend configuration while
    // it is the active provider; the Node email service holds its own runtime
    // state, so the row persists without that cross-field re-check.
    if (key === 'ResendKeyConfigured') {
      throw newMessage('Resend key configuration status is read-only');
    }
    if (key === TOOL_PRICE_OPTION_KEY) validateToolPricesJSON(value);
    if (key === 'monitor_setting.channel_test_concurrency') validateChannelTestConcurrency(value);
    if (key === 'log_setting.max_range_days') validateLogMaxRangeDays(value);
    if (key === 'system_task_setting.retention_days') validateSystemTaskRetentionDays(value);
    if (key === 'MaxTokenAutoGroups' && !/^[1-9][0-9]*$/.test(value)) {
      throw new Error('MaxTokenAutoGroups must be a positive integer');
    }
  }

  /**
   * `model.UpdateOption`'s tail: save the row, bump the sync topic so every
   * node reloads, then apply the dotted keys to the registered configs.
   */
  async persistOption(key: string, value: string): Promise<void> {
    await this.database.main.option.upsert({
      where: { key },
      create: { key, value },
      update: { value },
    });
    await this.nodeSync.bump(SYNC_TOPIC_OPTIONS);
    globalConfig.loadFromDb({ [key]: value });
  }

  /** `operation_setting.IsPaymentComplianceConfirmed` write path of `ConfirmPaymentCompliance`. */
  async confirmPaymentCompliance(userId: number, clientIp: string): Promise<{
    confirmed: boolean;
    terms_version: string;
    confirmed_at: number;
    confirmed_by: number;
  }> {
    const now = Math.floor(Date.now() / 1000);
    const updates: [string, string][] = [
      ['payment_setting.compliance_confirmed', 'true'],
      ['payment_setting.compliance_terms_version', currentComplianceTermsVersion],
      ['payment_setting.compliance_confirmed_at', String(now)],
      ['payment_setting.compliance_confirmed_by', String(userId)],
      ['payment_setting.compliance_confirmed_ip', clientIp],
    ];
    for (const [key, value] of updates) {
      await this.persistOption(key, value);
    }
    return {
      confirmed: true,
      terms_version: currentComplianceTermsVersion,
      confirmed_at: now,
      confirmed_by: userId,
    };
  }

  /** `controller.ResetModelRatio` — persist the built-in defaults as the option. */
  async resetModelRatio(): Promise<void> {
    const defaultStr = marshal({ ...DEFAULT_MODEL_RATIOS }, true);
    await this.persistOption('ModelRatio', defaultStr);
    // `ratio_setting.UpdateModelRatioByJSONString`: the Node pricing loader
    // re-reads the row per request, so no in-memory map needs the write.
  }

  private isPasskeyDomainOption(key: string): boolean {
    // ServerAddress and origins participate because either can change an implicit RP ID.
    return key === 'passkey.rp_id' || key === 'passkey.legacy_rp_ids' || key === 'passkey.origins' || key === 'ServerAddress';
  }

  private isRequestPolicyOption(key: string): boolean {
    if (key.startsWith('channel_affinity_setting.')) return true;
    return REQUEST_POLICY_SCALAR_KEYS.has(key);
  }

  /** `model.CurrentRequestPolicy().Options` — defaults overlaid with saved rows. */
  async getRequestPolicyOptions(): Promise<Record<string, string>> {
    const raw: Record<string, string> = {};
    const exported = globalConfig.exportAllConfigs();
    for (const [key, value] of Object.entries(exported)) {
      if (key.startsWith('channel_affinity_setting.') || key.startsWith('monitor_setting.')) raw[key] = value;
    }
    raw['RetryTimes'] = '0';
    raw['AutomaticRetryStatusCodes'] = AUTOMATIC_RETRY_STATUS_CODES_DEFAULT;
    raw['AutomaticDisableStatusCodes'] = '401';
    raw['AutomaticDisableKeywords'] = automaticDisableKeywordsToString();
    raw['AutomaticDisableChannelEnabled'] = 'false';
    raw['AutomaticEnableChannelEnabled'] = 'false';
    raw['ChannelDisableThreshold'] = '5';
    const rows = await this.database.main.option.findMany({ select: { key: true, value: true } });
    for (const row of rows) {
      if (this.isRequestPolicyOption(row.key)) raw[row.key] = row.value;
    }
    return raw;
  }

  /**
   * `model.UpdateRequestPolicyOptions` — merge into the full policy, validate
   * the whole result, then write. Unknown JSON rule fields stay in the original
   * option string because only the submitted keys are rewritten.
   */
  async updateRequestPolicyOptions(values: Record<string, string>): Promise<void> {
    const options = await this.getRequestPolicyOptions();
    for (const [key, value] of Object.entries(values)) {
      if (!this.isRequestPolicyOption(key)) {
        throw new Error(`not a request policy option: ${key}`);
      }
      options[key] = value;
    }
    this.buildRequestPolicy(options);
    for (const [key, value] of Object.entries(values)) {
      await this.database.main.option.upsert({
        where: { key },
        create: { key, value },
        update: { value },
      });
    }
    await this.nodeSync.bump(SYNC_TOPIC_OPTIONS);
    globalConfig.loadFromDb(values);
  }

  /** `model.BuildRequestPolicy`'s validation — every rule, in Go's order. */
  private buildRequestPolicy(raw: Record<string, string>): void {
    const affinityFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!key.startsWith('channel_affinity_setting.')) continue;
      const field = key.slice('channel_affinity_setting.'.length);
      if (!REQUEST_POLICY_AFFINITY_FIELDS.includes(field)) {
        throw new Error(`unknown affinity option: ${key}`);
      }
      // Decode through JSON so malformed scalar/array values cannot be silently ignored.
      affinityFields[field] = field === 'session_mode' ? value : unmarshal(value);
    }
    const maxEntries = affinityFields['max_entries'];
    const defaultTTLSeconds = affinityFields['default_ttl_seconds'];
    if (
      (typeof maxEntries === 'number' && maxEntries < 0) ||
      (typeof defaultTTLSeconds === 'number' && defaultTTLSeconds < 0)
    ) {
      throw new Error('invalid affinity cache limits');
    }
    const sessionMode = affinityFields['session_mode'];
    if (typeof sessionMode === 'string' && !['', 'off', 'prefer', 'strict'].includes(sessionMode)) {
      throw new Error('invalid global session mode');
    }
    const rules = affinityFields['rules'];
    if (rules !== undefined) {
      if (!Array.isArray(rules)) throw new Error('invalid affinity rules');
      for (const rule of rules) {
        const entry = (rule ?? {}) as Record<string, unknown>;
        const name = typeof entry['name'] === 'string' ? entry['name'] : '';
        const ruleSessionMode = entry['session_mode'];
        if (
          ruleSessionMode !== undefined &&
          ruleSessionMode !== null &&
          !['', 'inherit', 'off', 'prefer', 'strict'].includes(String(ruleSessionMode))
        ) {
          throw new Error(`invalid session mode for rule "${name}"`);
        }
        const patterns: string[] = [];
        for (const listKey of ['model_regex', 'path_regex']) {
          const list = entry[listKey];
          if (Array.isArray(list)) {
            for (const pattern of list) {
              if (typeof pattern === 'string') patterns.push(pattern);
            }
          }
        }
        if (typeof entry['value_regex'] === 'string' && entry['value_regex'] !== '') {
          patterns.push(entry['value_regex']);
        }
        for (const pattern of patterns) {
          try {
            new RegExp(pattern);
          } catch (error) {
            throw new Error(`rule "${name}": ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const ttl = entry['ttl_seconds'];
        if (typeof ttl === 'number' && ttl < 0) throw new Error('negative affinity TTL');
      }
    }
    const retryTimes = parseAtoi(raw['RetryTimes']);
    if (retryTimes === null || retryTimes < 0 || retryTimes === Number.MAX_SAFE_INTEGER) {
      throw new Error('retry times must be a non-negative integer with room for the initial attempt');
    }
    if (parseGoBool(raw['AutomaticDisableChannelEnabled']) === null) {
      throw new Error(`strconv.ParseBool: parsing "${raw['AutomaticDisableChannelEnabled']}": invalid syntax`);
    }
    parseHTTPStatusCodeRanges(raw['AutomaticRetryStatusCodes']);
    parseHTTPStatusCodeRanges(raw['AutomaticDisableStatusCodes']);
    // AutomaticDisableKeywords is split on newlines without validation, as in Go.
    for (const key of ['AutomaticEnableChannelEnabled', 'monitor_setting.auto_test_channel_enabled']) {
      if (parseGoBool(raw[key]) === null) throw new Error(`invalid boolean: ${key}`);
    }
    validateChannelTestConcurrency(raw['monitor_setting.channel_test_concurrency']);
    for (const key of ['ChannelDisableThreshold', 'monitor_setting.auto_test_channel_minutes']) {
      if (key === 'ChannelDisableThreshold' && raw[key] === '') continue;
      const value = parseGoFloat(raw[key]);
      if (value === null || !Number.isFinite(value) || value < 0) {
        throw new Error(`invalid numeric value: ${key}`);
      }
    }
    const mode = raw['monitor_setting.channel_test_mode'];
    if (mode !== 'scheduled_all' && mode !== 'auto_ban_only' && mode !== 'passive_recovery') {
      throw new Error('invalid channel test mode');
    }
  }

  /**
   * `model.UpdatePasskeyDomainOptions` — one transaction keeps every supplied
   * option, the preview rolls back even the initial default rows, and the
   * removal confirmation binds to the exact before/after state.
   */
  async updatePasskeyDomainOptions(
    values: Record<string, string>,
    preview: boolean,
    confirmation: string,
  ): Promise<PasskeyDomainChange> {
    const engine = this.database.mainSource.engine;
    const change = await this.database.main.$transaction(async (tx): Promise<PasskeyDomainChange> => {
      // Serialise trust changes and credential writes across nodes; acquire the
      // option rows before any user/session/credential row lock.
      let settings: PasskeySettings;
      let serverAddress: string;
      if (preview) {
        settings = await getPasskeySettings(tx);
        serverAddress = settings.serverAddress;
      } else {
        settings = await lockPasskeyDomainSettings(tx, engine);
        serverAddress = settings.serverAddress;
      }
      const previous = withPasskeyDefaults(settings);
      const before: string[] = [serverAddress, settings.rpId, settings.legacyRPIDs, settings.origins];
      const next: PasskeySettings = { ...settings };
      if (values['ServerAddress'] !== undefined) serverAddress = values['ServerAddress'];
      if (values['passkey.origins'] !== undefined) {
        const origins: string[] = [];
        for (const part of values['passkey.origins'].split(/[,\n\r]/)) {
          const origin = part.trim();
          if (origin !== '' && !origins.includes(origin)) origins.push(origin);
        }
        next.origins = origins.join(',');
      } else if (before[0] !== serverAddress && (next.origins === '' || next.origins === '[]')) {
        // Retain the previously trusted implicit website as well as the new
        // default, so retaining its RP ID does not leave its keys unusable.
        const origins: string[] = [];
        for (const origin of [previous.origins, withPasskeyDefaults({ ...next, serverAddress }).origins]) {
          if (origin !== '' && !origins.includes(origin)) origins.push(origin);
        }
        next.origins = origins.join(',');
      }
      if (values['passkey.rp_id'] !== undefined) {
        next.rpId = values['passkey.rp_id'].trim();
        if (next.rpId !== '') {
          next.rpId = normalizePasskeyRPID(next.rpId, [withPasskeyDefaults({ ...next, serverAddress }).origins]);
        }
      }
      if (values['passkey.legacy_rp_ids'] !== undefined) next.legacyRPIDs = values['passkey.legacy_rp_ids'];
      const effective = withPasskeyDefaults({ ...next, serverAddress });
      const legacy = parsePasskeyRPIDs(next.legacyRPIDs, [effective.origins]);
      const oldRPID = effectivePasskeyRPID(previous);
      const nextRPID = effectivePasskeyRPID(effective);
      let previousDomainValid = true;
      try {
        normalizePasskeyRPID(oldRPID, [previous.origins]);
      } catch {
        previousDomainValid = false;
      }
      if (previousDomainValid && oldRPID !== nextRPID && !legacy.includes(oldRPID)) {
        legacy.push(oldRPID);
      }
      next.legacyRPIDs = legacy.join(',');
      // Validate retained single-label domains against the complete proposed
      // origin set too. Do not normalize their historical hash inputs.
      parsePasskeyRPIDs(next.legacyRPIDs, [effective.origins]);
      if (next.rpId !== '') normalizePasskeyRPID(nextRPID, [effective.origins]);

      const result: PasskeyDomainChange = {
        rp_id: next.rpId,
        legacy_rp_ids: next.legacyRPIDs,
        origins: next.origins,
        previous_rp_id: oldRPID,
        effective_rp_id: nextRPID,
        removed_rp_ids: [],
        affected_credentials: 0,
        unknown_credentials: 0,
        confirmation_required: false,
        removal_confirmation: '',
      };
      const nextIDs = relyingPartyIDs(withPasskeyDefaults({ ...next, serverAddress }));
      for (const id of relyingPartyIDs(previous)) {
        if (!nextIDs.includes(id)) result.removed_rp_ids.push(id);
      }
      if (result.removed_rp_ids.length > 0) {
        // Select only candidate RP values, then count exact bytes without
        // credential IDs; MySQL may compare text case-insensitively.
        const rows = await tx.passkeyCredential.findMany({
          where: { OR: [{ rp_id: null }, { rp_id: '' }, { rp_id: { in: result.removed_rp_ids } }] },
          select: { rp_id: true },
        });
        for (const row of rows) {
          if (row.rp_id === null || row.rp_id === '') result.unknown_credentials++;
          else if (result.removed_rp_ids.includes(row.rp_id)) result.affected_credentials++;
        }
      }
      result.confirmation_required = result.affected_credentials > 0 || result.unknown_credentials > 0;
      // This is an intent/freshness binding, not an authentication credential.
      const payload = marshal({
        Before: before,
        After: [serverAddress, next.rpId, next.legacyRPIDs, next.origins],
        Removed: result.removed_rp_ids,
        Known: result.affected_credentials,
        Unknown: result.unknown_credentials,
      });
      result.removal_confirmation = generateHMACWithKey(
        Buffer.from(`passkey-domains-v1:${sessionSecret.value}`),
        payload,
      );
      if (preview) return result;
      if ((result.confirmation_required || confirmation !== '') && !hmacEqual(confirmation, result.removal_confirmation)) {
        throw new PasskeyDomainRemovalError(result);
      }
      const writes: Record<string, string> = {
        ...values,
        'passkey.rp_id': next.rpId,
        'passkey.legacy_rp_ids': next.legacyRPIDs,
        'passkey.origins': next.origins,
        ServerAddress: serverAddress,
      };
      for (const key of Object.keys(writes).sort()) {
        await tx.option.upsert({ where: { key }, create: { key, value: writes[key] }, update: { value: writes[key] } });
      }
      return result;
    });
    if (preview) return change;
    await this.nodeSync.bump(SYNC_TOPIC_OPTIONS);
    return change;
  }

  // -------------------------------------------------------------------------
  // Model pricing console (`controller/model_pricing_config.go`)
  // -------------------------------------------------------------------------

  /**
   * The plugin views Go reads from `jsplugin.DefaultRegistry.Generation()`.
   * Node keeps no in-memory pricing maps, so the stored provider overrides come
   * from the option rows and the live generation from the plugin runtime.
   */
  private async modelPricingPlugins(): Promise<{ plugins: ModelPricingPlugins; relaySettings: RelayModelSettings }> {
    const settings = await loadPricingSettings(this.database.main);
    const generation = this.pluginRuntime.currentGeneration();
    const plugins: ModelPricingPlugins = {
      get: (key) => generation?.get(key) ?? null,
      byModel: (model) => generation?.byModel.get(model) ?? null,
      pluginsByModel: (model) => generation?.modelPlugins.get(model) ?? [],
      sharedModel: (model) => (generation?.modelPlugins.get(model)?.length ?? 0) >= 2,
      taskAlias: async (model) => {
        if (generation === null) return null;
        const alias = await this.taskAliases.lookup(generation, model);
        return alias === null ? null : { pluginKey: alias.pluginKey, declared: alias.declared };
      },
      enabledModels: async () => {
        const rows = await this.database.main.ability.findMany({
          where: { enabled: true },
          select: { model: true },
          distinct: ['model'],
        });
        return rows.map((row) => row.model);
      },
      storedVariants: settings.pluginBillingExprs ?? {},
    };
    return { plugins, relaySettings: settings.relayModelSettings ?? defaultRelayModelSettings() };
  }

  /** `controller.GetModelPricingConfig`. */
  async modelPricingSnapshot(names: string[]): Promise<ModelPricingSnapshot> {
    const { plugins } = await this.modelPricingPlugins();
    return await getModelPricingSnapshot(this.database.main, names, plugins);
  }

  /** `controller.GetModelPricingIssues` — Go passes the empty plugin key. */
  async modelPricingIssues(): Promise<TaskPluginPricingIssue[]> {
    return await this.taskPluginPricing.issues('');
  }

  /**
   * `controller.UpdateModelPricingConfig`. The optimistic-version refusal, the
   * locked transaction and the committed-value reload all live in the shared
   * pricing write path, which is the same one `/api/option` single-key writes
   * use.
   */
  async updateModelPricingChanges(changes: ModelPricingChange[]): Promise<void> {
    const { plugins } = await this.modelPricingPlugins();
    await updateModelPricing(changes, {
      db: this.database.main,
      engine: this.database.mainSource.engine as DatabaseEngine,
      plugins,
      afterCommit: async (applied) => {
        await this.nodeSync.bump(SYNC_TOPIC_OPTIONS);
        globalConfig.loadFromDb(applied);
      },
    });
  }

  /** `controller.PreviewModelPricing` — an unsaved draft described, never written. */
  async modelPricingPreview(name: string, draft: PricingValues | null): Promise<ModelPricingDescription> {
    if (draft === null) throw new Error('pricing draft is required');
    const { plugins } = await this.modelPricingPlugins();
    const effective = await previewModelPricing(this.database.main, name, draft, plugins);
    const cacheWriteMode = resolveCacheWriteMode(name, draft);
    return {
      effective,
      ...(cacheWriteMode === '' ? {} : { cache_write_mode: cacheWriteMode }),
      billing_details: billingDetailsJson(resolveLegacyBillingDetails(name, effective, draft)),
    };
  }

  /** `controller.PreviewModelPricingConversion` — the ratio-to-expression preview. */
  async modelPricingConversion(name: string, draft: PricingValues | null): Promise<ModelPricingConversion> {
    const { plugins, relaySettings } = await this.modelPricingPlugins();
    return await previewModelPricingConversion(name, draft, { db: this.database.main, plugins, relaySettings });
  }

  // -------------------------------------------------------------------------
  // Waffo Pancake admin configuration (`controller/topup_waffo_pancake.go`).
  // Only the save route writes options; the others are transient probes.
  // -------------------------------------------------------------------------

  /** The persisted `setting.WaffoPancake*` values, private key included. */
  async waffoPancakeSettings(): Promise<WaffoPancakeSettings> {
    return await loadWaffoPancakeSettings(this.database.main);
  }

  /**
   * `service.SaveWaffoPancakeConfig` plus the `model.UpdateOptionsBulk` sync
   * bump. The Pancake settings are read from rows when used, so no in-memory
   * reload is due here.
   */
  async saveWaffoPancakeSettings(
    merchantId: string,
    privateKey: string,
    returnUrl: string,
    storeId: string,
    productId: string,
  ): Promise<WaffoPancakeSettings> {
    await saveWaffoPancakeConfig(this.database.main, merchantId, privateKey, returnUrl, storeId, productId);
    await this.nodeSync.bump(SYNC_TOPIC_OPTIONS);
    return await loadWaffoPancakeSettings(this.database.main);
  }
}

/**
 * `resolveWaffoPancakeAdminCreds`: typed-but-not-yet-saved credentials win, and
 * a fully blank pair falls back to the persisted ones.
 */
export function resolveWaffoPancakeAdminCreds(
  bodyMerchantId: string,
  bodyPrivateKey: string,
  settings: WaffoPancakeSettings,
): [string, string] {
  const merchantId = bodyMerchantId.trim();
  const privateKey = bodyPrivateKey.trim();
  if (merchantId === '' && privateKey === '') return [settings.merchantId, settings.privateKey];
  return [merchantId, privateKey];
}

/** `billing_setting.GetBillingModeCopy` — configured modes plus builtin tiered models. */
function billingModeCopy(map: Record<string, string>): Record<string, string> {
  const configured = stringMapOf(map['billing_setting.billing_mode']);
  const configuredLegacy = new Set([
    ...Object.keys(numberMapOf(map['ModelRatio'])),
    ...Object.keys(numberMapOf(map['ModelPrice'])),
  ]);
  const modes: Record<string, string> = { ...configured };
  for (const model of Object.keys(BUILTIN_BILLING_EXPR)) {
    if (!(model in configured) && !configuredLegacy.has(model)) modes[model] = 'tiered_expr';
  }
  return modes;
}

/** `billing_setting.GetBillingExprCopy` — configured expressions plus builtins in use. */
function billingExprCopy(map: Record<string, string>): Record<string, string> {
  const expressions = stringMapOf(map['billing_setting.billing_expr']);
  const modes = billingModeCopy(map);
  for (const [model, expression] of Object.entries(BUILTIN_BILLING_EXPR)) {
    if (model in expressions) continue;
    if (modes[model] === 'tiered_expr') expressions[model] = expression;
  }
  return expressions;
}

/** `controller.buildCompletionRatioMetaValue` — the meta the console renders. */
function completionRatioMetaValue(pricingValues: Record<string, string>): string {
  const modelNames = new Set<string>();
  for (const key of COMPLETION_RATIO_META_OPTION_KEYS) {
    for (const name of Object.keys(objectOf(pricingValues[key]))) modelNames.add(name);
  }
  const configured = numberMapOf(pricingValues['CompletionRatio']);
  const meta: Record<string, { ratio: number; locked: boolean }> = {};
  for (const modelName of modelNames) {
    meta[modelName] = resolveCompletionRatioInfo(modelName, configured[modelName]);
  }
  return marshal(meta, true);
}

/** `billing_setting.billing_expr` draft — a JSON object mapping models to expressions. */
function billingExprDraft(value: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = unmarshal(value);
  } catch (error) {
    throw newMessage('Billing expressions must be a JSON object mapping models to expressions: {{error}}', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw newMessage('Billing expressions must be a JSON object mapping models to expressions: {{error}}', {
      error: 'json: cannot unmarshal object into Go value of type map[string]string',
    });
  }
  const expressions: Record<string, string> = {};
  for (const [name, expression] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof expression !== 'string') {
      throw newMessage('Billing expressions must be a JSON object mapping models to expressions: {{error}}', {
        error: `json: cannot unmarshal into Go value of type string for ${name}`,
      });
    }
    expressions[name] = expression;
  }
  return expressions;
}

/** `billing_setting.plugin_billing_expr` draft — `plugin::model` keys. */
function pluginBillingExprDraft(value: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = unmarshal(value);
  } catch {
    throw new Error('plugin billing expressions must be a JSON object');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('plugin billing expressions must be a JSON object');
  }
  const expressions: Record<string, string> = {};
  for (const [key, expression] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof expression !== 'string') throw new Error('plugin billing expressions must be a JSON object');
    expressions[key] = expression;
  }
  return expressions;
}
