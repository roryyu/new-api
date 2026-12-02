/**
 * Port of `controller/vendor_meta.go`, `model/vendor_meta.go` and
 * `model/vendor_management.go` (vendor catalog CRUD and the assign / merge /
 * delete vendor operations).
 */

import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiError, apiSuccess } from '../common/api-response';
import { marshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { getAuthIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import { AuditLogService } from '../service/audit-log';
import { NodeSyncService } from '../service/node-sync';
import {
  getPageQuery,
  metadataRecordVersion,
  metadataTransaction,
  nowSeconds,
  sha256Hex,
  validateVendorMetadataRow,
  vendorRecordVersion,
  vendorValueJson,
} from './model-meta';
import type { Db, VendorValue } from './model-meta';

interface VendorMetaRow extends VendorValue {
  version?: string;
  model_count?: number;
}

class VendorConflictError extends Error {
  constructor(message = 'vendor data changed; preview again before applying') {
    super(message);
  }
}

class VendorReferenceError extends Error {
  counts: Map<number, number>;
  constructor(counts: Map<number, number>) {
    super('vendors are still referenced by models; transfer or clear their assignments first');
    this.counts = counts;
  }
}

function atoi(text: string): number | null {
  if (!/^-?\d+$/.test(text)) return null;
  return Number(text);
}

/** The JSON shape of Go's `model.Vendor` struct, optionally version-stamped. */
function vendorJson(vendor: VendorMetaRow): Record<string, unknown> {
  const out: Record<string, unknown> = { model_count: vendor.model_count ?? 0 };
  if (vendor.version !== undefined && vendor.version !== '') out['version'] = vendor.version;
  out['id'] = vendor.id;
  out['name'] = vendor.name;
  if (vendor.description !== '') out['description'] = vendor.description;
  if (vendor.icon !== '') out['icon'] = vendor.icon;
  out['status'] = vendor.status;
  out['created_time'] = Number(vendor.created_time);
  out['updated_time'] = Number(vendor.updated_time);
  return out;
}

/** `model.GetVendorByID` — vendor plus its live model count and version. */
async function getVendorByID(db: Db, id: number): Promise<VendorMetaRow> {
  const row = await db.vendor.findFirst({ where: { id, deleted_at: null } });
  if (row === null) throw new Error('record not found');
  const modelCount = await db.model.count({ where: { vendor_id: id, deleted_at: null } });
  const vendor: VendorMetaRow = { ...row, model_count: modelCount };
  vendor.version = vendorRecordVersion(vendor);
  return vendor;
}

/** `model.SearchVendors` — keyword, association filter, id DESC page. */
async function searchVendors(
  db: Db,
  keyword: string,
  association: string,
  offset: number,
  limit: number,
): Promise<VendorMetaRow[]> {
  const where: Record<string, unknown> = { deleted_at: null };
  if (keyword !== '') {
    where['OR'] = [
      { name: { contains: keyword } },
      { description: { contains: keyword } },
    ];
  }
  if (association === 'linked') where['models'] = { some: { deleted_at: null } };
  else if (association === 'unlinked') where['models'] = { none: { deleted_at: null } };
  const rows = await db.vendor.findMany({
    where,
    orderBy: { id: 'desc' },
    skip: offset > 0 ? offset : undefined,
    take: limit >= 0 ? limit : undefined,
  });
  const vendors: VendorMetaRow[] = [];
  for (const row of rows) {
    const modelCount = await db.model.count({ where: { vendor_id: row.id, deleted_at: null } });
    const vendor: VendorMetaRow = { ...row, model_count: modelCount };
    vendor.version = vendorRecordVersion(vendor);
    vendors.push(vendor);
  }
  return vendors;
}

interface VendorBody {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  icon?: unknown;
  status?: unknown;
  version?: unknown;
}

/** Bind a vendor payload the way Go's struct decode does (absent → zero). */
function bindVendor(body: unknown): VendorMetaRow {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('EOF');
  const object = body as VendorBody;
  const vendor: VendorMetaRow = {
    id: typeof object.id === 'number' ? object.id : 0,
    name: typeof object.name === 'string' ? object.name : '',
    description: typeof object.description === 'string' ? object.description : '',
    icon: typeof object.icon === 'string' ? object.icon : '',
    status: typeof object.status === 'number' ? object.status : 0,
    created_time: 0,
    updated_time: 0,
  };
  if (typeof object.version === 'string' && object.version !== '') vendor.version = object.version;
  return vendor;
}

/** `model.InsertVendor`. */
async function insertVendor(
  database: DatabaseService,
  nodeSync: NodeSyncService,
  vendor: VendorMetaRow,
): Promise<VendorMetaRow> {
  const now = nowSeconds();
  vendor.created_time = now;
  vendor.updated_time = now;
  vendor.status = 1;
  await metadataTransaction(database, nodeSync, async (tx) => {
    await validateVendorMetadataRow(tx, vendor);
    const created = await tx.vendor.create({
      data: {
        name: vendor.name,
        description: vendor.description,
        icon: vendor.icon,
        status: vendor.status,
        created_time: now,
        updated_time: now,
      },
    });
    vendor.id = created.id;
  });
  vendor.version = vendorRecordVersion(vendor);
  return vendor;
}

/** `model.UpdateVendor` — version-gated rename / re-icon. */
async function updateVendor(
  database: DatabaseService,
  nodeSync: NodeSyncService,
  vendor: VendorMetaRow,
): Promise<VendorMetaRow> {
  const saved = await database.main.vendor.findFirst({ where: { id: vendor.id, deleted_at: null } });
  if (saved === null) throw new Error('record not found');
  const current: VendorMetaRow = { ...saved };
  if (vendorRecordVersion(current) !== vendor.version) throw new VendorConflictError();
  vendor.created_time = saved.created_time;
  vendor.status = saved.status;
  vendor.updated_time = nowSeconds();
  await metadataTransaction(database, nodeSync, async (tx) => {
    await validateVendorMetadataRow(tx, vendor);
    await tx.vendor.update({
      where: { id: vendor.id },
      data: {
        name: vendor.name,
        description: vendor.description,
        icon: vendor.icon,
        updated_time: vendor.updated_time,
      },
    });
  });
  vendor.version = vendorRecordVersion(vendor);
  return vendor;
}

// ---------------------------------------------------------------------------
// Vendor operations (`model/vendor_management.go`)
// ---------------------------------------------------------------------------

interface VendorOperation {
  action: string;
  vendor_ids: number[];
  model_ids: number[];
  target_vendor_id: number;
  expected_version: string;
}

interface VendorAssignmentModel {
  id: number;
  model_name: string;
  name_rule: number;
  vendor_id: number;
  vendor_name: string;
  updated_time: bigint | number;
}

interface VendorOperationPreview {
  action: string;
  sources: VendorMetaRow[];
  target: VendorMetaRow | null;
  models: VendorAssignmentModel[];
  version: string;
}

interface VendorOperationResult {
  updated_models: number[];
  deleted_vendors: number[];
}

function bindOperation(body: unknown): VendorOperation {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('EOF');
  const object = body as Record<string, unknown>;
  const numbers = (value: unknown): number[] =>
    Array.isArray(value) ? value.filter((item): item is number => typeof item === 'number') : [];
  return {
    action: typeof object['action'] === 'string' ? object['action'] : '',
    vendor_ids: numbers(object['vendor_ids']),
    model_ids: numbers(object['model_ids']),
    target_vendor_id: typeof object['target_vendor_id'] === 'number' ? object['target_vendor_id'] : 0,
    expected_version: typeof object['expected_version'] === 'string' ? object['expected_version'] : '',
  };
}

/** `model.buildVendorOperationPreview`. */
async function buildVendorOperationPreview(
  db: Db,
  operation: VendorOperation,
): Promise<VendorOperationPreview> {
  if (operation.action !== 'assign' && operation.action !== 'merge' && operation.action !== 'delete') {
    throw new Error('unsupported vendor operation');
  }
  let ids = [...operation.vendor_ids];
  if (operation.action === 'assign') ids = [...operation.model_ids];
  if (ids.length === 0 || ids.length > 1000) throw new Error('select between 1 and 1000 records');
  ids.sort((a, b) => a - b);
  for (let i = 0; i < ids.length; i += 1) {
    if (ids[i] <= 0 || (i > 0 && ids[i - 1] === ids[i])) {
      throw new Error('invalid or duplicate selection');
    }
  }
  const preview: VendorOperationPreview = { action: operation.action, sources: [], target: null, models: [], version: '' };
  const vendorRows = await db.vendor.findMany({ where: { deleted_at: null }, orderBy: { id: 'asc' } });
  const byID = new Map<number, VendorMetaRow>();
  for (const row of vendorRows) byID.set(row.id, row);
  if (operation.action !== 'delete') {
    if (operation.target_vendor_id < 0 || (operation.action === 'merge' && operation.target_vendor_id === 0)) {
      throw new Error('select a saved target vendor');
    }
    if (operation.target_vendor_id !== 0) {
      const target = byID.get(operation.target_vendor_id);
      if (target === undefined) {
        throw new VendorConflictError('vendor data changed; preview again before applying: target vendor does not exist');
      }
      preview.target = target;
    }
  }
  let modelRows: { id: number; model_name: string; name_rule: number; vendor_id: number; updated_time: bigint }[];
  if (operation.action === 'assign') {
    modelRows = await db.model.findMany({
      where: { id: { in: ids }, deleted_at: null },
      orderBy: { id: 'asc' },
    });
  } else {
    for (const id of ids) {
      const vendor = byID.get(id);
      if (vendor === undefined) {
        throw new VendorConflictError('vendor data changed; preview again before applying: source vendor does not exist');
      }
      if (operation.action === 'merge' && id === operation.target_vendor_id) {
        throw new Error('target vendor cannot also be a source');
      }
      preview.sources.push(vendor);
    }
    modelRows = await db.model.findMany({
      where: { vendor_id: { in: ids }, deleted_at: null },
      orderBy: { id: 'asc' },
    });
  }
  if (operation.action === 'assign' && modelRows.length !== ids.length) {
    throw new VendorConflictError('vendor data changed; preview again before applying: a selected model no longer exists');
  }
  const seen = new Set<number>();
  const modelVersions: string[] = [];
  const counts = new Map<number, number>();
  for (const item of modelRows) {
    modelVersions.push(metadataRecordVersion(
      {
        id: item.id, model_name: item.model_name, description: '', icon: '', tags: '', vendor_id: item.vendor_id,
        endpoints: '', status: 0, sync_official: 0, created_time: 0, updated_time: item.updated_time,
        name_rule: item.name_rule, has_metadata: false, configured_channel_count: 0, square_state: '',
      },
      null,
      null,
    ));
    const row: VendorAssignmentModel = {
      id: item.id,
      model_name: item.model_name,
      name_rule: item.name_rule,
      vendor_id: item.vendor_id,
      vendor_name: '',
      updated_time: item.updated_time,
    };
    const vendor = byID.get(item.vendor_id);
    if (vendor !== undefined) {
      row.vendor_name = vendor.name;
      if (operation.action === 'assign' && !seen.has(vendor.id)) {
        preview.sources.push(vendor);
        seen.add(vendor.id);
      }
    }
    preview.models.push(row);
    counts.set(item.vendor_id, (counts.get(item.vendor_id) ?? 0) + 1);
  }
  if (operation.action === 'delete' && modelRows.length > 0) {
    throw new VendorReferenceError(counts);
  }
  preview.sources.sort((a, b) => a.id - b.id);
  // Go marshals the preview before stamping `version`, so the hash input
  // carries `version: ""`.
  const encoded = marshal([
    {
      action: preview.action,
      sources: preview.sources.map((vendor) => vendorValueJson(vendor)),
      target: preview.target === null ? null : vendorValueJson(preview.target),
      models: preview.models.map((row) => ({
        id: row.id,
        model_name: row.model_name,
        name_rule: row.name_rule,
        vendor_id: row.vendor_id,
        vendor_name: row.vendor_name,
        updated_time: Number(row.updated_time),
      })),
      version: '',
    },
    modelVersions,
  ]);
  preview.version = sha256Hex(encoded);
  return preview;
}

/** `model.applyVendorOperation`. */
async function applyVendorOperation(
  database: DatabaseService,
  nodeSync: NodeSyncService,
  operation: VendorOperation,
): Promise<VendorOperationResult> {
  const result: VendorOperationResult = { updated_models: [], deleted_vendors: [] };
  const db = database.main as Db;
  await metadataTransaction(database, nodeSync, async () => {
    const preview = await buildVendorOperationPreview(db, operation);
    if (operation.expected_version !== '' && operation.expected_version !== preview.version) {
      throw new VendorConflictError();
    }
    for (const item of preview.models) {
      if (item.vendor_id !== operation.target_vendor_id) result.updated_models.push(item.id);
    }
    if (result.updated_models.length > 0) {
      await db.model.updateMany({
        where: { id: { in: result.updated_models } },
        data: { vendor_id: operation.target_vendor_id, updated_time: nowSeconds() },
      });
    }
    if (operation.action === 'merge' || operation.action === 'delete') {
      for (const vendor of preview.sources) result.deleted_vendors.push(vendor.id);
      await db.vendor.updateMany({
        where: { id: { in: result.deleted_vendors } },
        data: { deleted_at: new Date() },
      });
    }
  });
  return result;
}

/** `controller.vendorAPIError` — 409 for conflicts and reference errors. */
function vendorAPIError(res: Response, error: unknown): void {
  if (error instanceof VendorConflictError) {
    res.status(409).json({ success: false, message: error.message, code: 'VENDOR_CONFLICT' });
    return;
  }
  if (error instanceof VendorReferenceError) {
    const referenceCounts: Record<string, number> = {};
    for (const [id, count] of error.counts) referenceCounts[String(id)] = count;
    res.status(409).json({
      success: false,
      message: error.message,
      code: 'VENDOR_REFERENCED',
      reference_counts: referenceCounts,
    });
    return;
  }
  res.status(400).json({ success: false, message: error instanceof Error ? error.message : String(error) });
}

@Controller('api/vendors')
@UseGuards(AdminAuthGuard)
export class VendorMetaController {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** `GetAllVendors` — `GET /api/vendors/`, an alias of the search handler. */
  @Get()
  async getAllVendors(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    await this.searchVendorsInternal(res, query);
  }

  /** `SearchVendors` — `GET /api/vendors/search`. */
  @Get('search')
  async searchVendorsHandler(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    await this.searchVendorsInternal(res, query);
  }

  /** `PreviewVendorOperation` — `POST /api/vendors/operations/preview`. */
  @Post('operations/preview')
  async previewVendorOperation(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const operation = bindOperation(body);
      const preview = await buildVendorOperationPreview(this.database.main as Db, operation);
      apiSuccess(res, {
        action: preview.action,
        sources: preview.sources.map((vendor) => vendorJson(vendor)),
        target: preview.target === null ? null : vendorJson(preview.target),
        models: preview.models.map((row) => ({ ...row, updated_time: Number(row.updated_time) })),
        version: preview.version,
      });
    } catch (error) {
      vendorAPIError(res, error);
    }
  }

  /** `ApplyVendorOperation` — `POST /api/vendors/operations`. */
  @Post('operations')
  async applyVendorOperationHandler(@Body() body: unknown, @Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let operation: VendorOperation;
    try {
      operation = bindOperation(body);
    } catch (error) {
      vendorAPIError(res, error);
      return;
    }
    try {
      const result = await applyVendorOperation(this.database, this.nodeSync, operation);
      const identity = getAuthIdentity(res);
      if (identity) {
        await this.auditLog.recordManageAudit(req, res, identity.userId, 0, `vendor.${operation.action}`, {
          source_vendor_ids: operation.vendor_ids,
          target_vendor_id: operation.target_vendor_id,
          updated_model_ids: result.updated_models,
          deleted_vendor_ids: result.deleted_vendors,
        });
      }
      apiSuccess(res, result);
    } catch (error) {
      vendorAPIError(res, error);
    }
  }

  /** `GetVendorMeta` — `GET /api/vendors/:id`. */
  @Get(':id')
  async getVendorMeta(@Param('id') idStr: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = atoi(idStr);
    if (id === null) {
      apiError(res, new Error(`strconv.Atoi: parsing "${idStr}": invalid syntax`));
      return;
    }
    try {
      const vendor = await getVendorByID(this.database.main as Db, id);
      apiSuccess(res, vendorJson(vendor));
    } catch (error) {
      vendorAPIError(res, error);
    }
  }

  /** `CreateVendorMeta` — `POST /api/vendors/`. */
  @Post()
  async createVendorMeta(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const vendor = bindVendor(body);
      const saved = await insertVendor(this.database, this.nodeSync, vendor);
      apiSuccess(res, vendorJson(saved));
    } catch (error) {
      vendorAPIError(res, error);
    }
  }

  /** `UpdateVendorMeta` — `PUT /api/vendors/`. */
  @Put()
  async updateVendorMeta(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const vendor = bindVendor(body);
      const saved = await updateVendor(this.database, this.nodeSync, vendor);
      apiSuccess(res, vendorJson(saved));
    } catch (error) {
      vendorAPIError(res, error);
    }
  }

  /** `DeleteVendorMeta` — `DELETE /api/vendors/:id`. */
  @Delete(':id')
  async deleteVendorMeta(@Param('id') idStr: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = atoi(idStr);
    if (id === null) {
      apiError(res, new Error(`strconv.Atoi: parsing "${idStr}": invalid syntax`));
      return;
    }
    try {
      await applyVendorOperation(this.database, this.nodeSync, {
        action: 'delete',
        vendor_ids: [id],
        model_ids: [],
        target_vendor_id: 0,
        expected_version: '',
      });
      apiSuccess(res, null);
    } catch (error) {
      vendorAPIError(res, error);
    }
  }

  private async searchVendorsInternal(res: Response, query: Record<string, unknown>): Promise<void> {
    try {
      const keyword = typeof query['keyword'] === 'string' ? query['keyword'] : '';
      const association = typeof query['association'] === 'string' ? query['association'] : '';
      const pageInfo = getPageQuery(query);
      const offset = (pageInfo.page - 1) * pageInfo.page_size;
      const vendors = await searchVendors(this.database.main as Db, keyword, association, offset, pageInfo.page_size);
      apiSuccess(res, vendors.map((vendor) => vendorJson(vendor)));
    } catch (error) {
      vendorAPIError(res, error);
    }
  }
}
