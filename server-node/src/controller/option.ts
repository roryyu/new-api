/**
 * Port of `controller/option.go`, `controller/payment_compliance.go`,
 * `controller/pricing.go:ResetModelRatio`, `controller/model_pricing_config.go`
 * and the Waffo Pancake admin configuration routes of
 * `controller/topup_waffo_pancake.go`. The request-plugin endpoints are a
 * separate subsystem, not part of this controller.
 */

import { Body, Controller, Get, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiErrorStatus, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { formatGoFloat } from '../setting/config/config-manager';
import { newMessage } from '../common/message';
import { sysLog } from '../common/sys-log';
import { logText } from '../common/log-text';
import { logError } from '../logger/logger';
import { CONTEXT_KEY_USER_ID } from '../constant/context';
import { PasskeyRPIDInvalidError } from '../model/passkey';
import {
  ModelPricingConflictError,
  type ModelPricingChange,
  type PricingValues,
} from '../model/model-pricing-config';
import { RootAuthGuard } from '../middleware/dashboard-auth.guard';
import { AuditLogService } from '../service/audit-log';
import { paymentError } from '../service/payment/epay';
import {
  createWaffoPancakePrimaryPair,
  createWaffoPancakeProductForPlan,
  listWaffoPancakeCatalog,
  waffoPancakeOrphanResult,
} from '../service/payment/waffo-pancake';
import {
  OptionAdminService,
  PasskeyDomainRemovalError,
  resolveWaffoPancakeAdminCreds,
  type PasskeyDomainChange,
} from '../service/option-admin';
import { writeSecurityOperationError } from './auth-response';

function authUserId(res: Response): number {
  const value = res.locals[CONTEXT_KEY_USER_ID];
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** `common.Interface2String` for an option value arriving as JSON. */
function optionValueToString(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return formatGoFloat(value);
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '<nil>';
  return String(value);
}

function asObject(body: unknown): Record<string, unknown> | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** `c.QueryArray("model")` — every value of a repeated query key. */
function queryArray(value: unknown): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter((entry): entry is string => typeof entry === 'string');
}

/** `err.Error()` for any thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorText(error));
}

/**
 * `ShouldBindJSON` for a body of optional string fields: a request with no body
 * yields the zero values, and any other shape is a bind failure, so `null`.
 */
function stringFields(body: unknown, fields: string[]): Record<string, string> | null {
  if (body === undefined || body === null || body === '') {
    return Object.fromEntries(fields.map((field) => [field, '']));
  }
  const parsed = asObject(body);
  if (parsed === null) return null;
  const values: Record<string, string> = {};
  for (const field of fields) {
    const value = parsed[field];
    if (value === undefined || value === null) {
      values[field] = '';
      continue;
    }
    if (typeof value !== 'string') return null;
    values[field] = value;
  }
  return values;
}

/** Go's typed decode failures carry no translatable key. */
const DECODE_FAILURE = 'json: cannot unmarshal into Go value of the expected type';

/** `[]model.ModelPricingChange`, as `UpdateModelPricingConfig` decodes it. */
function parsePricingChanges(raw: unknown): ModelPricingChange[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(DECODE_FAILURE);
  return raw.map((entry) => {
    const item = asObject(entry);
    if (item === null) throw new Error(DECODE_FAILURE);
    const pricing = item['pricing'];
    if (pricing !== undefined && pricing !== null && (typeof pricing !== 'object' || Array.isArray(pricing))) {
      throw new Error(DECODE_FAILURE);
    }
    const reset = item['reset'];
    if (reset !== undefined && reset !== null && typeof reset !== 'boolean') throw new Error(DECODE_FAILURE);
    for (const field of ['model_name', 'expected_version']) {
      const value = item[field];
      if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(DECODE_FAILURE);
    }
    return {
      model_name: typeof item['model_name'] === 'string' ? item['model_name'] : '',
      expected_version: typeof item['expected_version'] === 'string' ? item['expected_version'] : '',
      pricing: (pricing ?? {}) as PricingValues,
      reset: reset === true,
    };
  });
}

/** `{model_name, pricing}`, as the convert and preview routes decode it. */
function parsePricingRequest(body: unknown): { name: string; pricing: PricingValues | null } {
  const parsed = asObject(body);
  if (parsed === null) throw new Error(DECODE_FAILURE);
  const modelName = parsed['model_name'];
  if (modelName !== undefined && modelName !== null && typeof modelName !== 'string') throw new Error(DECODE_FAILURE);
  const pricing = parsed['pricing'];
  // An absent or null draft stays nil, exactly as Go's decoder leaves it, so the
  // model layer refuses it rather than pricing an empty configuration.
  if (pricing === undefined || pricing === null) return { name: typeof modelName === 'string' ? modelName : '', pricing: null };
  if (typeof pricing !== 'object' || Array.isArray(pricing)) throw new Error(DECODE_FAILURE);
  return { name: typeof modelName === 'string' ? modelName : '', pricing: pricing as PricingValues };
}

@Controller()
@UseGuards(RootAuthGuard)
export class OptionController {
  constructor(
    private readonly options: OptionAdminService,
    private readonly auditLogs: AuditLogService,
  ) {}

  /** GET /api/option — `controller.GetOptions`. */
  @Get(['api/option', 'api/option/'])
  async getOptions(@Res() res: Response): Promise<void> {
    res.status(200).json({ success: true, message: '', data: await this.options.getOptions() });
  }

  /** GET /api/option/request_policy — the validated policy snapshot. */
  @Get('api/option/request_policy')
  async getRequestPolicy(@Res() res: Response): Promise<void> {
    res.status(200).json({ success: true, data: { options: await this.options.getRequestPolicyOptions() } });
  }

  /** PATCH /api/option/request_policy — `controller.UpdateRequestPolicy`. */
  @Patch('api/option/request_policy')
  async updateRequestPolicy(@Body() body: unknown, @Res() res: Response): Promise<void> {
    const parsed = asObject(body);
    const rawOptions = parsed === null ? null : parsed['options'];
    if (rawOptions === null || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
      res.status(400).json({ success: false, message: 'invalid request body' });
      return;
    }
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawOptions as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        res.status(400).json({ success: false, message: 'invalid request body' });
        return;
      }
      values[key] = value;
    }
    try {
      await this.options.updateRequestPolicyOptions(values);
    } catch (error) {
      res.status(400).json({
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    res.status(200).json({ success: true, data: { options: await this.options.getRequestPolicyOptions() } });
  }

  /** PUT /api/option — `controller.UpdateOption`. */
  @Put(['api/option', 'api/option/'])
  async updateOption(@Req() req: Request, @Res() res: Response, @Body() body: unknown): Promise<void> {
    const parsed = asObject(body);
    if (parsed === null || typeof parsed['key'] !== 'string') {
      apiErrorStatus(res, 400, newMessage('Invalid parameters'));
      return;
    }
    const key = parsed['key'];
    const value = optionValueToString(parsed['value']);
    const passkeyKey =
      key === 'passkey.rp_id' || key === 'passkey.legacy_rp_ids' || key === 'passkey.origins' || key === 'ServerAddress';
    let change: PasskeyDomainChange | null = null;
    try {
      change = await this.options.updateOption(key, value);
    } catch (error) {
      if (error instanceof PasskeyDomainRemovalError) {
        apiErrorStatus(
          res,
          409,
          newMessage('Review the affected Passkeys and confirm the domain removal. If the settings or impact have changed, confirmation is required again.'),
          { code: 'PASSKEY_RP_ID_REMOVAL_CONFIRMATION_REQUIRED', data: error.change },
        );
        await this.recordPasskeyDomainAudit(req, res, error.change, false, error);
        return;
      }
      if (passkeyKey) {
        // `writePasskeyDomainSettingsError` + the domain audit trail.
        if (error instanceof PasskeyRPIDInvalidError) writeSecurityOperationError(req, res, error);
        else apiError(res, error as Error);
        await this.recordPasskeyDomainAudit(req, res, null, false, error);
        return;
      }
      apiError(res, error as Error);
      return;
    }
    if (passkeyKey) {
      await this.recordPasskeyDomainAudit(req, res, change, false, null);
      res.status(200).json({ success: true, message: '' });
      return;
    }
    // Only the key name is recorded — option values may hold secrets.
    await this.auditLogs.recordManageAudit(req, res, authUserId(res), 0, 'option.update', { key });
    res.status(200).json({ success: true, message: '' });
  }

  /** PUT /api/option/passkey/domains — `controller.UpdatePasskeyDomains`. */
  @Put('api/option/passkey/domains')
  async updatePasskeyDomains(@Req() req: Request, @Res() res: Response, @Body() body: unknown): Promise<void> {
    const parsed = asObject(body);
    const rpId = typeof parsed?.['rp_id'] === 'string' ? parsed['rp_id'] : null;
    const legacyRPIDs = typeof parsed?.['legacy_rp_ids'] === 'string' ? parsed['legacy_rp_ids'] : null;
    const origins = typeof parsed?.['origins'] === 'string' ? parsed['origins'] : null;
    if (rpId === null || legacyRPIDs === null || origins === null) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const preview = parsed?.['preview'] === true;
    const confirmation = typeof parsed?.['removal_confirmation'] === 'string' ? parsed['removal_confirmation'] : '';
    let change: PasskeyDomainChange | null = null;
    try {
      change = await this.options.updatePasskeyDomainOptions(
        { 'passkey.rp_id': rpId, 'passkey.legacy_rp_ids': legacyRPIDs, 'passkey.origins': origins },
        preview,
        confirmation,
      );
    } catch (error) {
      const removalError = error instanceof PasskeyDomainRemovalError;
      change = removalError ? error.change : null;
      await this.recordPasskeyDomainAudit(req, res, change, confirmation !== '', error);
      if (removalError) {
        apiErrorStatus(
          res,
          409,
          newMessage('Review the affected Passkeys and confirm the domain removal. If the settings or impact have changed, confirmation is required again.'),
          { code: 'PASSKEY_RP_ID_REMOVAL_CONFIRMATION_REQUIRED', data: error.change },
        );
        return;
      }
      if (error instanceof PasskeyRPIDInvalidError) {
        writeSecurityOperationError(req, res, error);
        return;
      }
      apiError(res, error as Error);
      return;
    }
    await this.recordPasskeyDomainAudit(req, res, change, confirmation !== '', null);
    apiSuccess(res, change);
  }

  /** POST /api/option/payment_compliance — `controller.ConfirmPaymentCompliance`. */
  @Post('api/option/payment_compliance')
  async confirmPaymentCompliance(@Req() req: Request, @Res() res: Response, @Body() body: unknown): Promise<void> {
    if (res.locals['use_access_token'] === true) {
      res.status(403).json({
        success: false,
        message: 'This operation requires dashboard session authentication. API access token is not allowed.',
      });
      return;
    }
    const parsed = asObject(body);
    if (parsed === null || parsed['confirmed'] !== true) {
      apiErrorT(res, 'Please confirm the compliance statement');
      return;
    }
    const userId = authUserId(res);
    const clientIp = req.ip ?? req.socket?.remoteAddress ?? '';
    const result = await this.options.confirmPaymentCompliance(userId, clientIp);
    sysLog(
      logText(
        'payment compliance confirmed user_id=%d ip=%s terms_version=%s confirmed_at=%d',
        userId,
        clientIp,
        result.terms_version,
        result.confirmed_at,
      ),
    );
    apiSuccess(res, result);
  }

  /** POST /api/option/rest_model_ratio — `controller.ResetModelRatio`. */
  @Post('api/option/rest_model_ratio')
  async resetModelRatio(@Res() res: Response): Promise<void> {
    await this.options.resetModelRatio();
    apiSuccessT(res, 'Model ratios reset', null);
  }

  // -------------------------------------------------------------------------
  // Model pricing (`controller/model_pricing_config.go`)
  // -------------------------------------------------------------------------

  /** GET /api/option/model_pricing — `controller.GetModelPricingConfig`. */
  @Get('api/option/model_pricing')
  async getModelPricingConfig(@Res() res: Response, @Query() query: Record<string, unknown>): Promise<void> {
    try {
      apiSuccess(res, await this.options.modelPricingSnapshot(queryArray(query['model'])));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** GET /api/option/model_pricing/issues — `controller.GetModelPricingIssues`. */
  @Get('api/option/model_pricing/issues')
  async getModelPricingIssues(@Res() res: Response): Promise<void> {
    try {
      apiSuccess(res, await this.options.modelPricingIssues());
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** PATCH /api/option/model_pricing — `controller.UpdateModelPricingConfig`. */
  @Patch('api/option/model_pricing')
  async updateModelPricingConfig(@Req() req: Request, @Res() res: Response, @Body() body: unknown): Promise<void> {
    let changes: ModelPricingChange[];
    try {
      changes = parsePricingChanges(asObject(body)?.['changes']);
    } catch (error) {
      res.status(400).json({ success: false, message: errorText(error) });
      return;
    }
    try {
      await this.options.updateModelPricingChanges(changes);
    } catch (error) {
      // A stale `expected_version` is a conflict, not a rejected draft.
      res.status(error instanceof ModelPricingConflictError ? 409 : 400).json({
        success: false,
        message: errorText(error),
      });
      return;
    }
    const names = changes.map((change) => change.model_name);
    await this.auditLogs.recordManageAudit(req, res, authUserId(res), 0, 'model.pricing.update', { models: names });
    apiSuccess(res, { updated_models: names });
  }

  /**
   * POST /api/option/model_pricing/convert — `controller.PreviewModelPricingConversion`.
   * A POST because the draft travels in the body; it only previews.
   */
  @Post('api/option/model_pricing/convert')
  async previewModelPricingConversion(@Res() res: Response, @Body() body: unknown): Promise<void> {
    let request: { name: string; pricing: PricingValues | null };
    try {
      request = parsePricingRequest(body);
    } catch (error) {
      res.status(400).json({ success: false, message: errorText(error) });
      return;
    }
    try {
      apiSuccess(res, await this.options.modelPricingConversion(request.name, request.pricing));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  /** POST /api/option/model_pricing/preview — `controller.PreviewModelPricing`. */
  @Post('api/option/model_pricing/preview')
  async previewModelPricing(@Res() res: Response, @Body() body: unknown): Promise<void> {
    let request: { name: string; pricing: PricingValues | null };
    try {
      request = parsePricingRequest(body);
    } catch (error) {
      res.status(400).json({ success: false, message: errorText(error) });
      return;
    }
    try {
      apiSuccess(res, await this.options.modelPricingPreview(request.name, request.pricing));
    } catch (error) {
      apiError(res, asError(error));
    }
  }

  // -------------------------------------------------------------------------
  // Waffo Pancake configuration (`controller/topup_waffo_pancake.go`). These
  // endpoints answer `{"message": ..., "data": ...}`, not the console envelope.
  // -------------------------------------------------------------------------

  /** GET /api/option/waffo-pancake/catalog — `controller.ListWaffoPancakeCatalog`. */
  @Get('api/option/waffo-pancake/catalog')
  async listWaffoPancakeCatalog(@Res() res: Response, @Query() query: Record<string, unknown>): Promise<void> {
    const settings = await this.options.waffoPancakeSettings();
    const [merchantId, privateKey] = resolveWaffoPancakeAdminCreds(
      queryArray(query['merchant_id'])[0] ?? '',
      queryArray(query['private_key'])[0] ?? '',
      settings,
    );
    if (merchantId === '' || privateKey === '') {
      paymentError(res, newMessage('Waffo Pancake credentials are not configured'));
      return;
    }
    try {
      const catalog = await listWaffoPancakeCatalog(merchantId, privateKey);
      res.status(200).json({ message: 'success', data: catalog });
    } catch (error) {
      logError(null, logText('Waffo Pancake failed to fetch store and product catalog error=%q', errorText(error)));
      paymentError(res, newMessage('Failed to fetch the catalog'));
    }
  }

  /** POST /api/option/waffo-pancake/pair — `controller.CreateWaffoPancakePair`. */
  @Post('api/option/waffo-pancake/pair')
  async createWaffoPancakePair(@Res() res: Response, @Body() body: unknown): Promise<void> {
    const fields = stringFields(body, ['merchant_id', 'private_key', 'return_url']);
    if (fields === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const settings = await this.options.waffoPancakeSettings();
    const [merchantId, privateKey] = resolveWaffoPancakeAdminCreds(fields['merchant_id'], fields['private_key'], settings);
    if (merchantId === '' || privateKey === '') {
      paymentError(res, newMessage('Waffo Pancake credentials are not configured'));
      return;
    }
    try {
      const result = await createWaffoPancakePrimaryPair(merchantId, privateKey, fields['return_url']);
      res.status(200).json({
        message: 'success',
        data: {
          store_id: result.storeId,
          store_name: result.storeName,
          product_id: result.productId,
          product_name: result.productName,
        },
      });
    } catch (error) {
      // `waffoPancakeOrphanResult` answers non-null only when the store half
      // succeeded and the product half failed, which is Go's `result.OrphanStore`.
      const orphan = waffoPancakeOrphanResult(error);
      logError(
        null,
        logText(
          'Waffo Pancake failed to create store and product orphan_store=%t store_id=%q error=%q',
          orphan !== null,
          orphan?.storeId ?? '',
          errorText(error),
        ),
      );
      const data: Record<string, unknown> = { error: errorText(error) };
      if (orphan !== null) {
        data['store_id'] = orphan.storeId;
        data['store_name'] = orphan.storeName;
        data['orphan_store'] = true;
      }
      res.status(200).json({ message: 'error', data });
    }
  }

  /** POST /api/option/waffo-pancake/save — `controller.SaveWaffoPancake`. */
  @Post('api/option/waffo-pancake/save')
  async saveWaffoPancake(@Res() res: Response, @Body() body: unknown): Promise<void> {
    const fields = stringFields(body, ['merchant_id', 'private_key', 'return_url', 'store_id', 'product_id']);
    if (fields === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    try {
      const saved = await this.options.saveWaffoPancakeSettings(
        fields['merchant_id'],
        fields['private_key'],
        fields['return_url'],
        fields['store_id'],
        fields['product_id'],
      );
      res.status(200).json({ message: 'success', data: { product_id: saved.productId, store_id: saved.storeId } });
    } catch (error) {
      logError(
        null,
        logText(
          'Waffo Pancake failed to save config store_id=%q product_id=%q error=%q',
          fields['store_id'],
          fields['product_id'],
          errorText(error),
        ),
      );
      paymentError(res, newMessage('Failed to save configuration'));
    }
  }

  /**
   * POST /api/option/waffo-pancake/subscription-product —
   * `controller.CreateWaffoPancakeSubscriptionProduct`.
   */
  @Post('api/option/waffo-pancake/subscription-product')
  async createWaffoPancakeSubscriptionProduct(@Res() res: Response, @Body() body: unknown): Promise<void> {
    const fields = stringFields(body, ['name', 'amount']);
    if (fields === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    if (fields['name'].trim() === '') {
      paymentError(res, newMessage('Plan name cannot be empty'));
      return;
    }
    if (fields['amount'].trim() === '') {
      paymentError(res, newMessage('Plan price cannot be empty'));
      return;
    }
    const settings = await this.options.waffoPancakeSettings();
    const storeId = settings.storeId.trim();
    if (settings.merchantId === '' || settings.privateKey === '' || storeId === '') {
      paymentError(res, newMessage('Waffo Pancake is not fully configured. Complete the gateway binding in payment settings first.'));
      return;
    }
    try {
      const productId = await createWaffoPancakeProductForPlan(
        settings.merchantId,
        settings.privateKey,
        storeId,
        fields['name'],
        fields['amount'],
        settings.returnUrl,
      );
      res.status(200).json({
        message: 'success',
        data: { product_id: productId, product_name: fields['name'], store_id: storeId },
      });
    } catch (error) {
      logError(
        null,
        logText(
          'Waffo Pancake failed to create plan product store_id=%q name=%q amount=%q error=%q',
          storeId,
          fields['name'],
          fields['amount'],
          errorText(error),
        ),
      );
      paymentError(res, newMessage('Failed to create the plan product'));
    }
  }

  /**
   * GET /api/option/waffo-pancake/subscription-product-options —
   * `controller.ListWaffoPancakeSubscriptionProductOptions`.
   */
  @Get('api/option/waffo-pancake/subscription-product-options')
  async listWaffoPancakeSubscriptionProductOptions(@Res() res: Response): Promise<void> {
    const settings = await this.options.waffoPancakeSettings();
    const storeId = settings.storeId.trim();
    if (settings.merchantId === '' || settings.privateKey === '' || storeId === '') {
      paymentError(res, newMessage('Waffo Pancake is not fully configured. Complete the gateway binding in payment settings first.'));
      return;
    }
    let catalog;
    try {
      catalog = await listWaffoPancakeCatalog(settings.merchantId, settings.privateKey);
    } catch (error) {
      logError(
        null,
        logText('Waffo Pancake failed to fetch subscription product list store_id=%q error=%q', storeId, errorText(error)),
      );
      paymentError(res, newMessage('Failed to fetch the product list'));
      return;
    }
    const products = catalog.stores.find((store) => store.id === storeId)?.onetimeProducts ?? [];
    res.status(200).json({ message: 'success', data: { store_id: storeId, products } });
  }

  /** `model.recordPasskeyDomainAudit` — audit without secrets. */
  private async recordPasskeyDomainAudit(
    req: Request,
    res: Response,
    change: PasskeyDomainChange | null,
    confirmed: boolean,
    error: unknown,
  ): Promise<void> {
    const success = error === null;
    const effectiveConfirmed = confirmed && success && change !== null && change.removed_rp_ids.length > 0;
    const params: Record<string, unknown> = { success, confirmed: effectiveConfirmed };
    if (change !== null) {
      params['domains'] = change.removed_rp_ids.join(', ');
      params['removed_rp_ids'] = change.removed_rp_ids;
      params['known'] = change.affected_credentials;
      params['unknown'] = change.unknown_credentials;
      params['previous_rp_id'] = change.previous_rp_id;
      params['effective_rp_id'] = change.effective_rp_id;
    }
    let action = 'option.passkey_domains';
    if (error instanceof PasskeyDomainRemovalError) action = 'option.passkey_domains_blocked';
    else if (error !== null) action = 'option.passkey_domains_failed';
    else if (effectiveConfirmed) action = 'option.passkey_domains_confirmed';
    await this.auditLogs.recordManageAudit(req, res, authUserId(res), 0, action, params);
  }
}
