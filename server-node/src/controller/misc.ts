/**
 * The public console endpoints of `controller/misc.go` and
 * `controller/uptime_kuma.go`, plus `DashboardListModels` from
 * `controller/model.go`.
 *
 * `GET /api/status` is the console's bootstrap contract: every key Go emits is
 * emitted here, with the value from the Node settings modules where one exists
 * and Go's own default where that setting has not been ported yet.
 */

import { createHash } from 'node:crypto';

import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { marshal, unmarshal } from '../common/json';
import { SYSTEM_NAME } from '../common/system-info';
import { DatabaseService } from '../db/database';
import { AdminAuthGuard, UserAuthGuard } from '../middleware/dashboard-auth.guard';
import {
  effectivePasskeyRPID,
  getPasskeySettings,
  relyingPartyIDs,
  type PasskeySettings,
} from '../model/passkey';
import { parseGoBool } from '../setting/config/config-manager';
import { getCheckinSetting } from '../setting/operation-setting/checkin-setting';
import { getGeneralSetting, isCurrencyDisplay, getQuotaDisplayType } from '../setting/operation-setting/general-setting';
import { getLogSetting } from '../setting/operation-setting/log-setting';
import { paymentSettingOld } from '../setting/operation-setting/payment-setting-old';
import { operationSetting } from '../setting/operation-setting/operation-setting';
import { resolveSetupFlag } from './setup';

/** `common.Version` — replaced at build time in Go, the environment here. */
const VERSION = process.env['VERSION'] ?? 'v0.0.0';
/** `common.StartTime` — process start, in seconds. */
const START_TIME = Math.floor(Date.now() / 1000);
/** `common.QuotaPerUnit` — $0.002 / 1K tokens. */
const QUOTA_PER_UNIT = 500 * 1000.0;
/** `setting.StripeUnitPrice` (`setting/payment_stripe.go`). */
const STRIPE_UNIT_PRICE = 8.0;
/** The default `setting.Chats` (`setting/chat.go`). */
const DEFAULT_CHATS: Record<string, string>[] = [
  { 'Cherry Studio': 'cherrystudio://providers/api-keys?v=1&data={cherryConfig}' },
  { 'AionUI': 'aionui://provider/add?v=1&data={aionuiConfig}' },
  { '流畅阅读': 'fluentread' },
  { 'CC Switch': 'ccswitch' },
  { 'DeepChat': 'deepchat://provider/install?v=1&data={deepchatConfig}' },
  { 'AQBot': 'aqbot://providers?{aqbotConfig}' },
  {
    'Lobe Chat 官方示例':
      'https://chat-preview.lobehub.com/?settings={"keyVaults":{"openai":{"apiKey":"{key}","baseURL":"{address}/v1"}}}',
  },
  {
    'AI as Workspace':
      'https://aiaw.app/set-provider?provider={"type":"openai","settings":{"apiKey":"{key}","baseURL":"{address}/v1","compatibility":"strict"}}',
  },
  { 'AMA 问天': 'ama://set-api-key?server={address}&key={key}' },
  { 'OpenCat': 'opencat://team/join?domain={address}&token={key}' },
];

/** `controller/uptime_kuma.go`'s constants. */
const UPTIME_REQUEST_TIMEOUT_MS = 30_000;
const UPTIME_HTTP_TIMEOUT_MS = 10_000;
const UPTIME_KEY_SUFFIX = '_24';
const UPTIME_API_STATUS_PATH = '/api/status-page/';
const UPTIME_API_HEARTBEAT_PATH = '/api/status-page/heartbeat/';

/** `controller/uptime_kuma.go` `Monitor`. `group` is omitted when empty, as Go's tag does. */
export interface UptimeMonitor {
  name: string;
  uptime: number;
  status: number;
  group?: string;
}

export interface UptimeGroupResult {
  categoryName: string;
  monitors: UptimeMonitor[];
}

/**
 * `common.ETagFor` (`common/etag.go`). The seed is the SHA-256 of the digest
 * anchor's Go package path, so a validator computed here matches the Go
 * gateway's byte for byte.
 */
function etagFor(namespace: string, content: string): string {
  const seed = createHash('sha256').update('github.com/QuantumNous/new-api/common', 'utf8').digest();
  const digest = createHash('sha256')
    .update(seed)
    .update(new Uint8Array([0]))
    .update(namespace, 'utf8')
    .update(new Uint8Array([0]))
    .update(content, 'utf8')
    .digest('hex');
  return `W/"${digest}"`;
}

/** `common.ETagMatches` — weak comparison (RFC 9110 §13.1.2). */
function etagMatches(ifNoneMatch: string, etag: string): boolean {
  const header = ifNoneMatch.trim();
  if (header === '') return false;
  if (header === '*') return true;
  const expected = etag.replace(/^W\//, '');
  return header
    .split(',')
    .some((candidate) => candidate.trim().replace(/^W\//, '') === expected);
}

/** `console_setting.getJSONList` — a JSON array string, empty when it does not parse. */
function jsonList(content: string): Record<string, unknown>[] {
  if (content.trim() === '') return [];
  try {
    const parsed: unknown = unmarshal(content);
    return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
  } catch {
    return [];
  }
}

/** `console_setting.getPublishTime` — entries without a usable time sort first. */
function publishTimeMs(entry: Record<string, unknown>): number {
  const raw = entry['publish_time'];
  if (typeof raw !== 'string' || raw.trim() === '') return 0;
  const parsed = Date.parse(raw.trim());
  return Number.isNaN(parsed) ? 0 : parsed;
}

@Controller()
export class MiscController {
  constructor(private readonly database: DatabaseService) {}

  /** `TestStatus` — the admin health probe (`GET /api/status/test`). */
  @Get('api/status/test')
  @UseGuards(AdminAuthGuard)
  async testStatus(@Res() res: Response): Promise<void> {
    try {
      await this.database.ping();
    } catch {
      res.status(503).json({ success: false, message: 'Database connection failed' });
      return;
    }
    res.status(200).json({
      success: true,
      message: 'Server is running',
      // `middleware.GetStats` — the Node relay does not count connections yet.
      http_stats: { active_connections: 0 },
    });
  }

  /** `GetStatus` — the console bootstrap payload (`GET /api/status`). */
  @Get('api/status')
  async getStatus(@Req() req: Request, @Res() res: Response): Promise<void> {
    const generalSetting = getGeneralSetting();
    const logSetting = getLogSetting();
    const rows = await this.database.main.option.findMany({
      where: {
        key: {
          in: [
            'Notice',
            'About',
            'HomePageContent',
            'HeaderNavModules',
            'SidebarModulesAdmin',
            'ServerAddress',
            'legal_setting.user_agreement',
            'legal_setting.privacy_policy',
            'console_setting.api_info',
            'console_setting.api_info_enabled',
            'console_setting.uptime_kuma_enabled',
            'console_setting.announcements',
            'console_setting.announcements_enabled',
            'console_setting.faq',
            'console_setting.faq_enabled',
          ],
        },
      },
      select: { key: true, value: true },
    });
    const option = new Map(rows.map((row) => [row.key, row.value]));
    const consoleBool = (key: string): boolean => {
      const value = option.get(key);
      if (value === undefined) return true; // `defaultConsoleSetting`
      return parseGoBool(value) ?? true;
    };
    const apiInfoEnabled = consoleBool('console_setting.api_info_enabled');
    const announcementsEnabled = consoleBool('console_setting.announcements_enabled');
    const faqEnabled = consoleBool('console_setting.faq_enabled');

    const serverAddress = option.get('ServerAddress') ?? '';
    const passkeySettings: PasskeySettings = {
      enabled: false,
      rpDisplayName: SYSTEM_NAME,
      rpId: '',
      legacyRPIDs: '',
      origins: '',
      allowInsecureOrigin: false,
      userVerification: 'preferred',
      attachmentPreference: '',
      serverAddress,
    };
    // Option writes below mirror what `getPasskeySettings` reads, so an
    // administrator's Passkey configuration reaches the console.
    try {
      const loaded = await getPasskeySettings(this.database.main);
      Object.assign(passkeySettings, loaded);
    } catch {
      // The defaults above are exactly `defaultPasskeySettings`.
    }

    const data: Record<string, unknown> = {
      version: VERSION,
      start_time: START_TIME,
      email_verification: false,
      github_oauth: false,
      github_client_id: '',
      discord_oauth: false,
      discord_client_id: '',
      linuxdo_oauth: false,
      linuxdo_client_id: '',
      linuxdo_minimum_trust_level: 0,
      telegram_oauth: false,
      telegram_oauth_configured: false,
      telegram_bot_name: '',
      theme: 'default',
      system_name: SYSTEM_NAME,
      logo: '',
      footer_html: '',
      wechat_qrcode: '',
      wechat_login: false,
      server_address: serverAddress,
      turnstile_check: false,
      turnstile_site_key: '',
      docs_link: generalSetting.docsLink,
      quota_per_unit: QUOTA_PER_UNIT,
      // 兼容旧前端：保留 display_in_currency，同时提供新的 quota_display_type
      display_in_currency: isCurrencyDisplay(),
      quota_display_type: getQuotaDisplayType(),
      custom_currency_symbol: generalSetting.customCurrencySymbol,
      custom_currency_exchange_rate: generalSetting.customCurrencyExchangeRate,
      enable_batch_update: false,
      enable_drawing: true,
      enable_task: true,
      enable_data_export: true,
      data_export_default_time: 'hour',
      default_collapse_sidebar: false,
      mj_notify_enabled: false,
      chats: DEFAULT_CHATS,
      demo_site_enabled: operationSetting.demoSiteEnabled,
      self_use_mode_enabled: operationSetting.selfUseModeEnabled,
      register_enabled: true,
      password_login_enabled: true,
      password_register_enabled: true,
      default_use_auto_group: false,
      password_login_encryption_enabled: false,
      usd_exchange_rate: paymentSettingOld.usdExchangeRate,
      price: paymentSettingOld.price,
      stripe_unit_price: STRIPE_UNIT_PRICE,
      // 面板启用开关
      api_info_enabled: apiInfoEnabled,
      uptime_kuma_enabled: consoleBool('console_setting.uptime_kuma_enabled'),
      announcements_enabled: announcementsEnabled,
      faq_enabled: faqEnabled,
      // 模块管理配置
      HeaderNavModules: option.get('HeaderNavModules') ?? null,
      SidebarModulesAdmin: option.get('SidebarModulesAdmin') ?? null,
      oidc_enabled: false,
      oidc_client_id: '',
      oidc_authorization_endpoint: '',
      oidc_display_name: 'OIDC',
      passkey_login: passkeySettings.enabled,
      passkey_display_name: passkeySettings.rpDisplayName,
      passkey_rp_id: effectivePasskeyRPID(passkeySettings),
      passkey_rp_ids: relyingPartyIDs(passkeySettings),
      passkey_allow_insecure: passkeySettings.allowInsecureOrigin,
      passkey_user_verification: passkeySettings.userVerification,
      passkey_attachment: passkeySettings.attachmentPreference,
      setup: await resolveSetupFlag(this.database),
      user_agreement_enabled: (option.get('legal_setting.user_agreement') ?? '') !== '',
      privacy_policy_enabled: (option.get('legal_setting.privacy_policy') ?? '') !== '',
      checkin_enabled: getCheckinSetting().enabled,
      log_export_enabled: logSetting.userExportEnabled,
      log_max_range_days: logSetting.maxRangeDays,
      quota_remind_enabled: true,
      quota_remind_threshold: 1000,
    };

    // 根据启用状态注入可选内容
    if (apiInfoEnabled) data['api_info'] = jsonList(option.get('console_setting.api_info') ?? '');
    if (announcementsEnabled) {
      const list = jsonList(option.get('console_setting.announcements') ?? '');
      // `GetAnnouncements` — newest publish time first, stable.
      data['announcements'] = list
        .map((entry, index) => ({ entry, index }))
        .sort((left, right) => {
          const delta = publishTimeMs(right.entry) - publishTimeMs(left.entry);
          return delta !== 0 ? delta : left.index - right.index;
        })
        .map((item) => item.entry);
    }
    if (faqEnabled) data['faq'] = jsonList(option.get('console_setting.faq') ?? '');

    // Add enabled custom OAuth providers
    const providers = await this.database.main.customOAuthProvider.findMany({ where: { enabled: true } });
    if (providers.length > 0) {
      data['custom_oauth_providers'] = providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        slug: provider.slug,
        icon: provider.icon,
        client_id: provider.client_id,
        authorization_endpoint: provider.authorization_endpoint,
        scopes: provider.scopes,
      }));
    }

    res.status(200).json({ success: true, message: '', data });
  }

  /** `GetUptimeKumaStatus` (`GET /api/uptime/status`). */
  @Get('api/uptime/status')
  async getUptimeKumaStatus(@Res() res: Response): Promise<void> {
    const row = await this.database.main.option.findUnique({
      where: { key: 'console_setting.uptime_kuma_groups' },
      select: { value: true },
    });
    const groups = row === null ? [] : jsonList(row.value);
    if (groups.length === 0) {
      res.status(200).json({ success: true, message: '', data: [] });
      return;
    }
    const results = await Promise.all(groups.map((group) => fetchGroupData(group)));
    res.status(200).json({ success: true, message: '', data: results });
  }

  /** `GetNotice` (`GET /api/notice`). */
  @Get('api/notice')
  async getNotice(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.serveRevalidated(req, res, 'Notice');
  }

  /** `GetAbout` (`GET /api/about`). */
  @Get('api/about')
  async getAbout(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.serveRevalidated(req, res, 'About');
  }

  /** `GetUserAgreement` (`GET /api/user-agreement`). */
  @Get('api/user-agreement')
  async getUserAgreement(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.serveRevalidated(req, res, 'legal_setting.user_agreement');
  }

  /** `GetPrivacyPolicy` (`GET /api/privacy-policy`). */
  @Get('api/privacy-policy')
  async getPrivacyPolicy(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.serveRevalidated(req, res, 'legal_setting.privacy_policy');
  }

  /** `GetHomePageContent` (`GET /api/home_page_content`). */
  @Get('api/home_page_content')
  async getHomePageContent(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.serveRevalidated(req, res, 'HomePageContent');
  }

  /**
   * `DashboardListModels` (`GET /api/models`) — the channel-type to model-names
   * map the channel editor fills its model list from. Go builds it from every
   * adaptor's static catalog; the Node relay has not ported those catalogs yet,
   * so only the envelope and shape are served.
   */
  @Get('api/models')
  @UseGuards(UserAuthGuard)
  dashboardListModels(@Res() res: Response): void {
    res.status(200).json({ success: true, data: {} });
  }

  /**
   * `serveRevalidatedJSON` (`controller/revalidated_response.go`) — the JSON
   * envelope with a weak content ETag, answered 304 on a matching
   * If-None-Match.
   */
  private async serveRevalidated(req: Request, res: Response, optionKey: string): Promise<void> {
    const row = await this.database.main.option.findUnique({
      where: { key: optionKey },
      select: { value: true },
    });
    const content = row?.value ?? '';
    const body = marshal({ success: true, message: '', data: content });
    const etag = etagFor('public-content:v1', content);
    const header = req.headers['if-none-match'];
    const ifNoneMatch = Array.isArray(header) ? (header[0] ?? '') : header;

    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Vary', 'Accept-Encoding');
    if (etagMatches(ifNoneMatch, etag)) {
      res.status(304).end();
      return;
    }
    res.status(200).type('application/json; charset=utf-8').send(body);
  }
}

/** `fetchGroupData` — one Uptime Kuma group, empty monitors on any fetch failure. */
async function fetchGroupData(groupConfig: unknown): Promise<UptimeGroupResult> {
  const config =
    typeof groupConfig === 'object' && groupConfig !== null && !Array.isArray(groupConfig)
      ? (groupConfig as Record<string, unknown>)
      : {};
  const url = typeof config['url'] === 'string' ? config['url'] : '';
  const slug = typeof config['slug'] === 'string' ? config['slug'] : '';
  const categoryName = typeof config['categoryName'] === 'string' ? config['categoryName'] : '';
  const result: UptimeGroupResult = { categoryName, monitors: [] };
  if (url === '' || slug === '') return result;

  const baseURL = url.replace(/\/+$/, '');
  // Go bounds each request at 10 seconds and the whole group at 30.
  const overall = AbortSignal.timeout(UPTIME_REQUEST_TIMEOUT_MS);
  try {
    const [statusData, heartbeatData] = await Promise.all([
      getAndDecode(baseURL + UPTIME_API_STATUS_PATH + slug, overall),
      getAndDecode(baseURL + UPTIME_API_HEARTBEAT_PATH + slug, overall),
    ]) as [StatusPageData, HeartbeatData];
    for (const pageGroup of statusData['publicGroupList'] ?? []) {
      const monitorList = pageGroup['monitorList'] ?? [];
      if (monitorList.length === 0) continue;
      for (const monitorEntry of monitorList) {
        const monitorID = String(monitorEntry['id']);
        const monitor: UptimeMonitor = {
          name: monitorEntry['name'],
          uptime: heartbeatData['uptimeList']?.[monitorID + UPTIME_KEY_SUFFIX] ?? 0,
          status: heartbeatData['heartbeatList']?.[monitorID]?.[0]?.['status'] ?? 0,
        };
        if (pageGroup['name'] !== '') monitor.group = pageGroup['name'];
        result.monitors.push(monitor);
      }
    }
  } catch {
    // Go returns the empty result for the group when either request fails.
  }
  return result;
}

interface StatusPageData {
  publicGroupList?: Array<{ id?: number; name?: string; monitorList?: Array<{ id: number; name: string }> }>;
}

interface HeartbeatData {
  heartbeatList?: Record<string, Array<{ status: number }>>;
  uptimeList?: Record<string, number>;
}

/** `getAndDecode` — a 10-second GET that must answer 200 with the JSON document. */
async function getAndDecode(url: string, overall: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.any([AbortSignal.timeout(UPTIME_HTTP_TIMEOUT_MS), overall]),
  });
  if (response.status !== 200) throw new Error('non-200 status');
  return (await response.json()) as unknown;
}
