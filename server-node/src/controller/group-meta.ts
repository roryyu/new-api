/**
 * Port of `controller/group.go` (GetGroups) and `controller/prefill_group.go`
 * plus `model/prefill_group.go`.
 */

import { Body, Controller, Delete, Get, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import { apiError, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { DatabaseService } from '../db/database';
import { loadGroupSettings } from '../setting/ratio-setting/group';
import { setAuthNoStore } from '../middleware/disable-cache';
import { AdminAuthGuard } from '../middleware/dashboard-auth.guard';
import type { Db } from './model-meta';

interface PrefillGroupBody {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  items?: unknown;
  description?: unknown;
  created_time?: unknown;
  updated_time?: unknown;
}

interface PrefillGroupRecord {
  id: number;
  name: string;
  type: string;
  items: unknown;
  description: string;
  created_time: bigint | number;
  updated_time: bigint | number;
}

/** Bind a prefill group payload; unknown JSON shapes stay zero-valued. */
function bindPrefillGroup(body: unknown): PrefillGroupRecord {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('EOF');
  const object = body as PrefillGroupBody;
  return {
    id: typeof object.id === 'number' ? object.id : 0,
    name: typeof object.name === 'string' ? object.name : '',
    type: typeof object.type === 'string' ? object.type : '',
    items: object.items === undefined ? null : object.items,
    description: typeof object.description === 'string' ? object.description : '',
    created_time: typeof object.created_time === 'number' ? object.created_time : 0,
    updated_time: typeof object.updated_time === 'number' ? object.updated_time : 0,
  };
}

async function isPrefillGroupNameDuplicated(db: Db, id: number, name: string): Promise<boolean> {
  const count = await db.prefillGroup.count({ where: { name, id: { not: id } } });
  return count > 0;
}

@Controller()
@UseGuards(AdminAuthGuard)
export class GroupMetaController {
  constructor(private readonly database: DatabaseService) {}

  /** `GetGroups` — `GET /api/group/`: the configured group ratio keys. */
  @Get('api/group')
  async getGroups(@Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const settings = await loadGroupSettings(this.database.main as Db);
      const groupNames = Object.keys(settings.ratios).sort();
      res.status(200).json({ success: true, message: '', data: groupNames });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `GetAllPrefillGroups` — `GET /api/prefill_group/`. */
  @Get('api/prefill_group')
  async getAllPrefillGroups(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      const type = typeof query['type'] === 'string' ? query['type'] : '';
      const where: Record<string, unknown> = {};
      if (type !== '') where['type'] = type;
      const rows = await (this.database.main as Db).prefillGroup.findMany({
        where,
        orderBy: { updated_time: 'desc' },
      });
      apiSuccess(res, rows.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        items: row.items ?? null,
        ...(row.description !== '' ? { description: row.description } : {}),
        created_time: Number(row.created_time),
        updated_time: Number(row.updated_time),
      })));
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `AddPrefillGroup` — `POST /api/prefill_group/`. */
  @Post('api/prefill_group')
  async addPrefillGroup(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let group: PrefillGroupRecord;
    try {
      group = bindPrefillGroup(body);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (group.name === '' || group.type === '') {
      apiErrorT(res, 'Group name and type cannot be empty');
      return;
    }
    try {
      const db = this.database.main as Db;
      if (await isPrefillGroupNameDuplicated(db, 0, group.name)) {
        apiErrorT(res, 'Group name already exists');
        return;
      }
      const now = Date.now();
      const created = await db.prefillGroup.create({
        data: {
          name: group.name,
          type: group.type,
          items: group.items as never,
          description: group.description,
          created_time: now,
          updated_time: now,
        },
      });
      apiSuccess(res, {
        id: created.id,
        name: created.name,
        type: created.type,
        items: created.items ?? null,
        ...(created.description !== '' ? { description: created.description } : {}),
        created_time: Number(created.created_time),
        updated_time: Number(created.updated_time),
      });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `UpdatePrefillGroup` — `PUT /api/prefill_group/`. */
  @Put('api/prefill_group')
  async updatePrefillGroup(@Body() body: unknown, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    let group: PrefillGroupRecord;
    try {
      group = bindPrefillGroup(body);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (group.id === 0) {
      apiErrorT(res, 'Missing group ID');
      return;
    }
    try {
      const db = this.database.main as Db;
      if (await isPrefillGroupNameDuplicated(db, group.id, group.name)) {
        apiErrorT(res, 'Group name already exists');
        return;
      }
      // GORM `Save` writes every column from the payload, including the
      // timestamps the client sent; absent client timestamps stay zero.
      await db.prefillGroup.update({
        where: { id: group.id },
        data: {
          name: group.name,
          type: group.type,
          items: group.items as never,
          description: group.description,
          created_time: group.created_time,
          updated_time: group.updated_time,
        },
      });
      apiSuccess(res, {
        id: group.id,
        name: group.name,
        type: group.type,
        items: group.items === undefined ? null : group.items,
        ...(group.description !== '' ? { description: group.description } : {}),
        created_time: group.created_time,
        updated_time: group.updated_time,
      });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** `DeletePrefillGroup` — `DELETE /api/prefill_group/:id`. */
  @Delete('api/prefill_group/:id')
  async deletePrefillGroup(@Param('id') idStr: string, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const id = Number(idStr);
    if (!Number.isInteger(id) || idStr === '') {
      apiErrorT(res, 'Invalid ID');
      return;
    }
    try {
      await (this.database.main as Db).prefillGroup.delete({ where: { id } });
      apiSuccessT(res, 'Prefill group deleted successfully', null);
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
    }
  }
}
