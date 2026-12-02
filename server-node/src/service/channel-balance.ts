import { Injectable } from '@nestjs/common';

import type { Channel } from '../../generated/sqlite';
import {
  CHANNEL_STATUS_ENABLED,
  CHANNEL_TYPE_ADVANCED_CUSTOM,
  CHANNEL_TYPE_AIGC2D,
  CHANNEL_TYPE_AIPROXY,
  CHANNEL_TYPE_API2GPT,
  CHANNEL_TYPE_AZURE,
  CHANNEL_TYPE_CUSTOM,
  CHANNEL_TYPE_DEEPSEEK,
  CHANNEL_TYPE_MOONSHOT,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_OPENAI,
  CHANNEL_TYPE_OPENROUTER,
  CHANNEL_TYPE_SILICONFLOW,
  CHANNEL_TYPE_SUB2API,
  CHANNEL_TYPE_TASK_PLUGIN,
} from '../common/constants';
import { unmarshal } from '../common/json';
import { messageText, newMessage, type Message } from '../common/message';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { pathEscape, queryEscape } from '../http/url-log';
import {
  pluginBalanceUSD,
  sumPluginKeyBalances,
  updateChannelBalanceDetail,
  type ChannelBalanceDetail,
  type ChannelBalanceResult,
} from '../model/channel-balance';
import { channelKeys, enabledKeyIndexes, multiKeyInfo } from '../model/channel-key';
import { applyHeaderOverrides } from '../relay/upstream/header-overrides';
import {
  applyAdvancedCustomRouteAuth,
  resolveRawTarget,
} from '../relay/upstream/advanced-custom-route';
import { parseChannelOtherSettings } from '../relaykit/dto/channel-settings';
import { paymentSettingOld } from '../setting/operation-setting/payment-setting-old';
import { ChannelHealthService } from './channel-health';
import { channelRequestError, readChannelJson, sendChannelHttp } from './channel-http';
import { ProviderPluginManagementService } from './provider-plugin-management';

const BALANCE_QUERY_TIMEOUT_MS = 30_000;
const BALANCE_UPDATE_CONCURRENCY = 4;
const MAX_ADVANCED_CUSTOM_BALANCE_RESPONSE_BYTES = 256 << 10;
const MAX_BALANCE_ERROR_RUNES = 512;

export interface ChannelBalanceQueryResult {
  balance?: number;
  rawResponse?: string;
  detail: ChannelBalanceDetail | null;
}

export interface ChannelBalanceSummary {
  queried: number;
}

export class ChannelBalanceUpdateError extends Error {
  constructor(readonly summary: ChannelBalanceSummary, cause: unknown) {
    super(errorText(cause), { cause });
    this.name = 'ChannelBalanceUpdateError';
  }
}

export interface ConversionSettings {
  price: number;
  usdExchangeRate: number;
}

@Injectable()
export class ChannelBalanceService {
  constructor(
    private readonly database: DatabaseService,
    private readonly channelHealth: ChannelHealthService,
    private readonly providerPlugins: ProviderPluginManagementService,
  ) {}

  async query(channelId: number): Promise<ChannelBalanceQueryResult> {
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) throw new Error('channel not found');
    if (channel.type === CHANNEL_TYPE_TASK_PLUGIN) return this.queryPlugin(channel, false);
    const info = multiKeyInfo(channel.channel_info);
    if (info.isMultiKey) throw new Error('Multi-key channels do not support balance queries');
    return this.queryBuiltin(channel);
  }

  async updateAll(
    signal: AbortSignal,
    report: (processed: number, total: number) => Promise<void>,
  ): Promise<ChannelBalanceSummary> {
    const channels = await this.database.main.channel.findMany({
      where: { status: CHANNEL_STATUS_ENABLED },
      orderBy: { id: 'asc' },
    });
    await report(0, channels.length);
    let next = 0;
    let queried = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        signal.throwIfAborted();
        const index = next;
        if (index >= channels.length) return;
        next += 1;
        const channel = channels[index];
        try {
          await this.queryScheduled(channel);
        } catch (error) {
          sysError(`balance update failed: channel_id=${channel.id}, error=${errorText(error)}`);
        }
        queried += 1;
        await report(queried, channels.length);
        await sleepPollingInterval(signal);
      }
    };
    try {
      await Promise.allSettled(Array.from({ length: BALANCE_UPDATE_CONCURRENCY }, worker));
      signal.throwIfAborted();
      return { queried };
    } catch (error) {
      throw new ChannelBalanceUpdateError({ queried }, error);
    }
  }

  private async queryScheduled(channel: Channel): Promise<void> {
    if (channel.type === CHANNEL_TYPE_TASK_PLUGIN) {
      const plugin = this.providerPlugins.binding(channel);
      if (!this.providerPlugins.reportsBalance(plugin)) return;
      await this.queryPlugin(channel, true);
      return;
    }
    if (multiKeyInfo(channel.channel_info).isMultiKey) return;
    let timer: NodeJS.Timeout | null = null;
    try {
      const result = await Promise.race([
        this.queryBuiltin(channel),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('balance query timed out after 30s')), BALANCE_QUERY_TIMEOUT_MS);
        }),
      ]);
      if (result.rawResponse === undefined && result.balance !== undefined && emptyBalance(result.balance)) {
        await this.channelHealth.disable(channel.id, 'Insufficient balance');
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async queryPlugin(channel: Channel, scheduled: boolean, signal?: AbortSignal): Promise<ChannelBalanceQueryResult> {
    const plugin = this.providerPlugins.binding(channel);
    if (!this.providerPlugins.reportsBalance(plugin)) throw newMessage('The plugin of this channel does not report a balance');
    const info = multiKeyInfo(channel.channel_info);
    const lines = info.isMultiKey ? channelKeys(channel.key) : [channel.key.trim()];
    const indexes = scheduled && info.isMultiKey ? enabledKeyIndexes(lines, info.statuses) : lines.map((_line, index) => index);
    if (indexes.length === 0) return { detail: null };
    const queried: number[] = [];
    const queriedLines: Record<number, string> = {};
    const results: Record<number, ChannelBalanceDetail> = {};
    for (const index of indexes) {
      signal?.throwIfAborted();
      queried.push(index);
      const controller = new AbortController();
      let timer: NodeJS.Timeout | null = null;
      try {
        const requestSignal = AbortSignal.any(signal === undefined ? [controller.signal] : [signal, controller.signal]);
        const queriedResult = await Promise.race([
          this.providerPlugins.queryBalance(channel, plugin, index, lines[index], requestSignal),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error('balance query timed out after 30s');
              controller.abort(error);
              reject(error);
            }, BALANCE_QUERY_TIMEOUT_MS);
          }),
        ]);
        results[index] = queriedResult.result;
        queriedLines[index] = queriedResult.line;
      } catch (error) {
        results[index] = {
          ...emptyPluginBalance(),
          error: balanceErrorText(error, lines[index]),
        };
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    const conversion = await this.conversionSettings();
    const stored = await this.storePluginBalances(channel, info.isMultiKey, lines.length, queried, results, conversion);
    if (scheduled) {
      for (const index of queried) {
        const result = results[index];
        if (result.error !== undefined || result.unlimited || result.amount === null || result.amount === undefined ||
          !Number.isFinite(result.amount) || result.amount > 0) continue;
        await this.channelHealth.disable(channel.id, 'Insufficient balance', info.isMultiKey ? queriedLines[index] : '');
      }
    }
    const failed = queried.filter((index) => results[index].error !== undefined);
    if (failed.length === queried.length) throw new Error(results[failed[0]].error ?? 'plugin balance query failed');
    const usd = stored === null ? undefined : pluginBalanceUSD(stored, conversion);
    return { balance: usd ?? channel.balance, detail: stored };
  }

  private async storePluginBalances(
    channel: Channel,
    multiKey: boolean,
    keyCount: number,
    queried: number[],
    results: Record<number, ChannelBalanceDetail>,
    conversion: ConversionSettings,
  ): Promise<ChannelBalanceDetail | null> {
    try {
      return await updateChannelBalanceDetail(this.database, channel.id, (stored) => {
        let detail: ChannelBalanceDetail;
        let succeeded = false;
        if (!multiKey) {
          const result = results[0];
          if (result === undefined) return { detail: null };
          if (result.error !== undefined) detail = { ...(stored ?? emptyPluginBalance()), error: result.error };
          else {
            detail = result;
            succeeded = true;
          }
        } else {
          const keys: Record<string, ChannelBalanceDetail> = {};
          for (const [index, previous] of Object.entries(stored?.keys ?? {})) {
            if (!/^[+-]?\d+$/.test(index)) continue;
            const position = Number(index);
            if (Number.isSafeInteger(position) && position >= 0 && position < keyCount) keys[index] = previous;
          }
          let firstError: string | undefined;
          for (const index of queried) {
            const result = results[index];
            if (result.error === undefined) {
              succeeded = true;
              keys[String(index)] = result;
            } else {
              firstError ??= result.error;
              keys[String(index)] = { ...(keys[String(index)] ?? emptyPluginBalance()), error: result.error };
            }
          }
          detail = {
            ...sumPluginKeyBalances(keys),
            keys,
            ...(succeeded ? {} : { error: firstError ?? 'plugin balance query failed' }),
          };
        }
        const usd = succeeded ? pluginBalanceUSD(detail, conversion) : undefined;
        return { detail, ...(usd === undefined ? {} : { balance: usd }) };
      });
    } catch (updateError) {
      sysError(`failed to store balance detail: channel_id=${channel.id}, error=${updateError instanceof Error ? updateError.message : String(updateError)}`);
      return null;
    }
  }

  private async queryBuiltin(channel: Channel): Promise<ChannelBalanceQueryResult> {
    try {
      const result = channel.type === CHANNEL_TYPE_ADVANCED_CUSTOM
        ? await this.queryAdvancedCustom(channel)
        : { balance: await this.queryStandard(channel) };
      if (result.rawResponse !== undefined) return { rawResponse: result.rawResponse, detail: null };
      const balance = result.balance as number;
      const detail = await this.storeBuiltinDetail(channel, balance, null);
      return { balance, detail };
    } catch (error) {
      const failure = sanitizeBalanceError(error, channel.key);
      const detail = await this.storeBuiltinDetail(channel, 0, errorText(failure));
      throw failure;
    }
  }

  private async storeBuiltinDetail(
    channel: Channel,
    balance: number,
    error: string | null,
  ): Promise<ChannelBalanceDetail | null> {
    try {
      return await updateChannelBalanceDetail(this.database, channel.id, (stored) => {
        if (error === null) {
          return {
            detail: { amount: balance, currency: 'USD', unlimited: false, windows: [] },
            balance,
          };
        }
        if (stored === null) return { detail: null };
        return { detail: { ...stored, error } };
      });
    } catch (updateError) {
      sysError(`failed to store balance detail: channel_id=${channel.id}, error=${updateError instanceof Error ? updateError.message : String(updateError)}`);
      return null;
    }
  }

  private async queryStandard(channel: Channel): Promise<number> {
    const conversion = await this.conversionSettings();
    switch (channel.type) {
      case CHANNEL_TYPE_OPENAI:
      case CHANNEL_TYPE_CUSTOM:
        return this.queryOpenAiCompatible(channel);
      case CHANNEL_TYPE_AZURE:
        throw newMessage('Not implemented yet');
      case CHANNEL_TYPE_AIPROXY:
        return this.queryAiProxy(channel);
      case CHANNEL_TYPE_API2GPT:
        return this.queryApi2Gpt(channel);
      case CHANNEL_TYPE_AIGC2D:
        return this.queryAigc2D(channel);
      case CHANNEL_TYPE_SILICONFLOW:
        return this.querySiliconFlow(channel);
      case CHANNEL_TYPE_DEEPSEEK:
        return this.queryDeepSeek(channel, conversion.usdExchangeRate);
      case CHANNEL_TYPE_OPENROUTER:
        return this.queryOpenRouter(channel);
      case CHANNEL_TYPE_MOONSHOT:
        return this.queryMoonshot(channel, conversion.price);
      case CHANNEL_TYPE_SUB2API:
        return this.querySub2Api(channel);
      case CHANNEL_TYPE_NEWAPI:
        return this.queryNewApi(channel);
      default:
        throw newMessage('Not implemented yet');
    }
  }

  private async queryOpenAiCompatible(channel: Channel): Promise<number> {
    const stored = channel.base_url?.trim() ?? '';
    const base = channel.type === CHANNEL_TYPE_OPENAI && stored === '' ? 'https://api.openai.com' : stored;
    const headers = authHeaders(channel.key);
    const subscription = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: `${base}/v1/dashboard/billing/subscription`,
      headers,
      timeoutMs: 0,
    }), 'subscription');
    const now = new Date();
    let startDate = `${datePart(now.getFullYear())}-${datePart(now.getMonth() + 1)}-01`;
    const endDate = `${datePart(now.getFullYear())}-${datePart(now.getMonth() + 1)}-${datePart(now.getDate())}`;
    if (!boolField(subscription, 'has_payment_method')) {
      const start = new Date(now);
      start.setDate(start.getDate() - 100);
      startDate = `${datePart(start.getFullYear())}-${datePart(start.getMonth() + 1)}-${datePart(start.getDate())}`;
    }
    const target = new URL(`${base}/v1/dashboard/billing/usage`);
    target.searchParams.set('start_date', startDate);
    target.searchParams.set('end_date', endDate);
    const usage = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: target.toString(),
      headers,
      timeoutMs: 0,
    }), 'usage');
    return finiteNumber(numberField(subscription, 'hard_limit_usd') - numberField(usage, 'total_usage') / 100, 'balance');
  }

  private async queryAiProxy(channel: Channel): Promise<number> {
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: 'https://aiproxy.io/api/report/getUserOverview',
      headers: { 'Api-Key': channel.key },
      timeoutMs: 0,
    }), 'response');
    if (!boolField(response, 'success')) {
      throw new Error(`code: ${integerField(response, 'error_code')}, message: ${stringField(response, 'message')}`);
    }
    return numberField(jsonObject(response['data'], 'data'), 'totalPoints');
  }

  private async queryApi2Gpt(channel: Channel): Promise<number> {
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: 'https://api.api2gpt.com/dashboard/billing/credit_grants',
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    return numberField(response, 'total_remaining');
  }

  private async queryAigc2D(channel: Channel): Promise<number> {
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: 'https://api.aigc2d.com/dashboard/billing/credit_grants',
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    return numberField(response, 'total_available');
  }

  private async querySiliconFlow(channel: Channel): Promise<number> {
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: 'https://api.siliconflow.cn/v1/user/info',
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    if (integerField(response, 'code') !== 20000) {
      throw new Error(`code: ${integerField(response, 'code')}, message: ${stringField(response, 'message')}`);
    }
    const data = jsonObject(response['data'], 'data');
    return parseBalanceFloat(stringField(data, 'totalBalance'), 'balance');
  }

  private async queryDeepSeek(channel: Channel, usdExchangeRate: number): Promise<number> {
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: 'https://api.deepseek.com/user/balance',
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    if (!Array.isArray(response['balance_infos'])) throw new Error('invalid balance_infos');
    let usd: string | undefined;
    let cny: string | undefined;
    for (const item of response['balance_infos']) {
      const info = jsonObject(item, 'balance info');
      if (usd === undefined && stringField(info, 'currency') === 'USD') usd = stringField(info, 'total_balance');
      if (cny === undefined && stringField(info, 'currency') === 'CNY') cny = stringField(info, 'total_balance');
    }
    if (usd !== undefined) {
      const balance = parseBalanceFloat(usd, 'USD balance');
      if (!Number.isFinite(balance)) throw new Error('USD balance must be finite');
      if (balance < 0) throw new Error('USD balance must be non-negative');
      if (balance > 0) return balance;
    }
    if (cny === undefined) {
      if (usd !== undefined) return 0;
      throw new Error('currency USD or CNY not found');
    }
    if (!Number.isFinite(usdExchangeRate)) throw new Error('USD exchange rate must be finite');
    if (usdExchangeRate <= 0) throw new Error('USD exchange rate must be greater than zero');
    const balanceCny = parseBalanceFloat(cny, 'CNY balance');
    if (!Number.isFinite(balanceCny)) throw new Error('CNY balance must be finite');
    if (balanceCny < 0) throw new Error('CNY balance must be non-negative');
    const balanceUsd = balanceCny / usdExchangeRate;
    if (!Number.isFinite(balanceUsd)) throw new Error('converted USD balance must be finite');
    if (balanceUsd < 0) throw new Error('converted USD balance must be non-negative');
    return balanceUsd;
  }

  private async queryOpenRouter(channel: Channel): Promise<number> {
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: 'https://openrouter.ai/api/v1/credits',
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    const data = jsonObject(response['data'], 'data');
    return finiteNumber(numberField(data, 'total_credits') - numberField(data, 'total_usage'), 'balance');
  }

  private async queryMoonshot(channel: Channel, price: number): Promise<number> {
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: 'https://api.moonshot.cn/v1/users/me/balance',
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    if (!boolField(response, 'status') || integerField(response, 'code') !== 0) {
      throw new Error(`failed to update moonshot balance, status: ${boolField(response, 'status')}, code: ${integerField(response, 'code')}, scode: ${stringField(response, 'scode')}`);
    }
    if (!Number.isFinite(price) || price === 0) throw new Error('invalid Moonshot price');
    const data = jsonObject(response['data'], 'data');
    return numberField(data, 'available_balance') / price;
  }

  private async querySub2Api(channel: Channel): Promise<number> {
    const base = channel.base_url?.trim() ?? '';
    if (base === '') throw new Error('Sub2API channel is missing base_url');
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: `${base.replace(/\/+$/, '')}/v1/usage`,
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    const isValid = optionalBoolField(response, 'isValid');
    if (isValid === false) throw new Error('Sub2API key is invalid (isValid=false)');
    const remaining = optionalNumberField(response, 'remaining') ?? optionalNumberField(response, 'balance');
    if (remaining === null) {
      throw new Error('Sub2API /v1/usage response is missing remaining and balance fields (the key may belong to a subscription group without an available balance)');
    }
    const subscription = response['subscription'];
    if (subscription !== undefined && subscription !== null) {
      const value = jsonObject(subscription, 'subscription');
      if (value['daily_limit_usd'] == null && value['weekly_limit_usd'] == null && value['monthly_limit_usd'] == null) {
        throw new Error('Sub2API /v1/usage reports an unlimited subscription without a finite balance');
      }
    }
    return remaining;
  }

  private async queryNewApi(channel: Channel): Promise<number> {
    const base = (channel.base_url ?? '').replace(/\/+$/, '');
    if (base === '') throw new Error('New API channel is missing base_url');
    const response = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: `${base}/api/usage/token/`,
      headers: authHeaders(channel.key),
      timeoutMs: 0,
    }), 'response');
    if (!boolField(response, 'code')) throw new Error(`New API usage query failed: ${stringField(response, 'message')}`);
    const data = jsonObject(response['data'], 'data');
    let remaining = boolField(data, 'unlimited_quota') ? Infinity : numberField(data, 'total_available');
    if (data['user_quota'] !== undefined && data['user_quota'] !== null) {
      remaining = Math.min(remaining, numberField(jsonObject(data['user_quota'], 'user_quota'), 'total_available'));
    }
    if (remaining === Infinity) {
      throw new Error('The upstream key has unlimited quota. Turn on "Allow querying user quota" for this key on the upstream to see the real balance.');
    }
    const status = jsonObject(await readChannelJson(channel, {
      method: 'GET',
      url: `${base}/api/status`,
      timeoutMs: 0,
    }), 'status');
    const quotaPerUnit = numberField(jsonObject(status['data'], 'data'), 'quota_per_unit');
    if (quotaPerUnit <= 0) throw new Error('New API /api/status response is missing quota_per_unit');
    return finiteNumber(remaining / quotaPerUnit, 'balance');
  }

  private async queryAdvancedCustom(channel: Channel): Promise<{ balance: number; rawResponse?: string }> {
    const key = channel.key.trim();
    let settings: ReturnType<typeof parseChannelOtherSettings>;
    try {
      settings = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}'));
    } catch (error) {
      throw error instanceof Error ? error : new Error('Invalid advanced custom settings');
    }
    const config = settings.advanced_custom;
    if (config === undefined) throw new Error('advanced_custom is required');
    config.validate();
    const route = config.balanceRoute();
    if (route === null) throw new Error('advanced custom channel does not configure a /v1/dashboard/billing/credit_grants route');
    let url = resolveRawTarget(channel.base_url, route.upstream_path);
    const headers = new Headers();
    if (route.auth === undefined) headers.set('Authorization', `Bearer ${key}`);
    else {
      const auth = applyAdvancedCustomRouteAuth(channel, route, url, headers);
      url = auth.url;
    }
    applyHeaderOverrides(headers, { key, header_override: channel.header_override });
    const requestHeaders = Object.fromEntries(headers.entries());
    const response = await sendChannelHttp(channel, {
      method: 'GET',
      url,
      headers: requestHeaders,
      timeoutMs: 0,
      maxBytes: MAX_ADVANCED_CUSTOM_BALANCE_RESPONSE_BYTES,
      authorizeRedirect: (next, previous) => next.origin === previous.origin,
    }).catch((error: unknown) => {
      throw channelRequestError(error, key, url, requestHeaders);
    });
    if (response.status !== 200) {
      throw channelRequestError(new Error(`status code: ${response.status}`), key, url, requestHeaders);
    }
    if (response.body.length > MAX_ADVANCED_CUSTOM_BALANCE_RESPONSE_BYTES) {
      throw new Error(`balance response exceeds ${MAX_ADVANCED_CUSTOM_BALANCE_RESPONSE_BYTES} bytes`);
    }
    const text = response.body.toString('utf8');
    let parsed: unknown;
    try {
      parsed = unmarshal(text);
    } catch (error) {
      throw new Error(`invalid balance JSON response: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = parsed as Record<string, unknown>;
      const amount = value['total_available'];
      if (value['object'] === 'credit_summary' && typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
        return { balance: amount };
      }
    }
    return { balance: 0, rawResponse: indentJson(text) };
  }

  private async conversionSettings(): Promise<ConversionSettings> {
    const rows = await this.database.main.option.findMany({
      where: { key: { in: ['Price', 'USDExchangeRate'] } },
      select: { key: true, value: true },
    });
    let price = paymentSettingOld.price;
    let usdExchangeRate = paymentSettingOld.usdExchangeRate;
    for (const row of rows) {
      if (row.key === 'Price') price = parseLegacyFloat(row.value);
      else usdExchangeRate = parseLegacyFloat(row.value);
    }
    return { price, usdExchangeRate };
  }
}

function emptyPluginBalance(): ChannelBalanceResult {
  return { amount: null, currency: '', unlimited: false, windows: [] };
}

function authHeaders(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}` };
}

function jsonObject(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid ${field} response`);
  return value as Record<string, unknown>;
}

function numberField(value: Record<string, unknown>, field: string): number {
  const item = value[field];
  if (item === undefined || item === null) return 0;
  if (typeof item !== 'number' || !Number.isFinite(item)) throw new Error(`invalid ${field}`);
  return item;
}

function optionalNumberField(value: Record<string, unknown>, field: string): number | null {
  const item = value[field];
  if (item === undefined || item === null) return null;
  if (typeof item !== 'number' || !Number.isFinite(item)) throw new Error(`invalid ${field}`);
  return item;
}

function integerField(value: Record<string, unknown>, field: string): number {
  const item = value[field];
  if (item === undefined || item === null) return 0;
  if (typeof item !== 'number' || !Number.isSafeInteger(item)) throw new Error(`invalid ${field}`);
  return item;
}

function boolField(value: Record<string, unknown>, field: string): boolean {
  const item = value[field];
  if (item === undefined || item === null) return false;
  if (typeof item !== 'boolean') throw new Error(`invalid ${field}`);
  return item;
}

function optionalBoolField(value: Record<string, unknown>, field: string): boolean | null {
  const item = value[field];
  if (item === undefined || item === null) return null;
  if (typeof item !== 'boolean') throw new Error(`invalid ${field}`);
  return item;
}

function stringField(value: Record<string, unknown>, field: string): string {
  const item = value[field];
  if (item === undefined || item === null) return '';
  if (typeof item !== 'string') throw new Error(`invalid ${field}`);
  return item;
}

function finiteNumber(value: number, field: string): number {
  if (!Number.isFinite(value)) throw new Error(`${field} must be finite`);
  return value;
}

function parseBalanceFloat(value: string, field: string): number {
  if (/^[+-]?nan$/i.test(value)) return NaN;
  if (/^[+-]?(?:inf(?:inity)?)$/i.test(value)) return value.startsWith('-') ? -Infinity : Infinity;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) throw new Error(`invalid ${field}`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`invalid ${field}`);
  return parsed;
}

function parseLegacyFloat(value: string): number {
  if (/^[+-]?(?:inf(?:inity)?|nan)$/i.test(value)) {
    const lower = value.toLowerCase();
    if (lower.includes('nan')) return NaN;
    return lower.startsWith('-') ? -Infinity : Infinity;
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return 0;
  return Number(value);
}

function datePart(value: number): string {
  return String(value).padStart(2, '0');
}

function emptyBalance(balance: number): boolean {
  return Number.isFinite(balance) && balance <= 0;
}

function indentJson(text: string): string {
  let formatted = '';
  let indent = 0;
  let inString = false;
  let escaped = false;
  for (const character of text) {
    if (inString) {
      formatted += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      formatted += character;
    } else if (character === '{' || character === '[') {
      formatted += character;
      indent += 1;
      formatted += '\n';
      formatted += '  '.repeat(indent);
    } else if (character === '}' || character === ']') {
      indent -= 1;
      formatted = formatted.replace(/\s+$/, '');
      formatted += `\n${'  '.repeat(indent)}${character}`;
    } else if (character === ',') {
      formatted += `,\n${'  '.repeat(indent)}`;
    } else if (character === ':') {
      formatted += ': ';
    } else if (character === ' ' || character === '\n' || character === '\r' || character === '\t') {
      continue;
    } else {
      formatted += character;
    }
  }
  return formatted;
}

function credentialSecrets(key: string): string[] {
  const trimmed = key.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('plugin_credential')) return [];
  try {
    const value = unmarshal(trimmed);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
    const credential = value as Record<string, unknown>;
    if (credential['type'] !== 'plugin_credential' || typeof credential['plugin'] !== 'string' || credential['plugin'] === '') return [];
    const secrets: string[] = [];
    for (const field of ['headers', 'query']) {
      const values = credential[field];
      if (values === null || typeof values !== 'object' || Array.isArray(values)) continue;
      for (const item of Object.values(values as Record<string, unknown>)) {
        if (typeof item === 'string') secrets.push(item);
      }
    }
    return secrets;
  } catch {
    return [];
  }
}

function isMessage(value: unknown): value is Message {
  return value !== null && typeof value === 'object' && !(value instanceof Error) &&
    typeof (value as Message).key === 'string';
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isMessage(error)) return messageText(error);
  return String(error);
}

function sanitizeBalanceError(error: unknown, key: string): Error | Message {
  if (isMessage(error)) return error;
  return new Error(balanceErrorText(error, key));
}

function balanceErrorText(error: unknown, key: string): string {
  let message = errorText(error);
  const secrets = [key.trim(), ...credentialSecrets(key)];
  for (const secret of secrets) {
    if (secret.trim() === '') continue;
    const escaped = queryEscape(secret);
    for (const spelling of new Set([secret, escaped, escaped.replaceAll('+', '%20'), pathEscape(secret)])) {
      message = message.replaceAll(spelling, '[REDACTED]');
    }
  }
  const runes = [...message];
  return runes.length > MAX_BALANCE_ERROR_RUNES ? `${runes.slice(0, MAX_BALANCE_ERROR_RUNES).join('')}...` : message;
}

function sleepPollingInterval(signal: AbortSignal): Promise<void> {
  const text = process.env['POLLING_INTERVAL'] ?? '';
  if (!/^[+-]?\d+$/.test(text)) return Promise.resolve();
  const seconds = Number(text);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, Math.min(seconds * 1000, 2_147_483_647));
    const aborted = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      reject(signal.reason);
    };
    signal.addEventListener('abort', aborted, { once: true });
  });
}
