import { Injectable } from '@nestjs/common';
import type { Task } from '../../generated/sqlite';
import { DatabaseService } from '../db/database';
import { groupRatio as resolveGroupRatio, loadGroupSettings } from '../setting/ratio-setting/group';
import { loadPricingSettings, resolvePricing } from '../setting/ratio-setting/pricing';
import { taskModelName } from './task-billing';

export interface TaskTokenRatios {
  modelRatio: number;
  groupRatio: number;
}

@Injectable()
export class TaskTokenRatioResolver {
  constructor(private readonly database: DatabaseService) {}

  async resolve(task: Task, signal?: AbortSignal): Promise<TaskTokenRatios | null> {
    signal?.throwIfAborted();
    const ratios = await this.database.main.$transaction(async (tx) => {
      const [pricing, groups] = await Promise.all([loadPricingSettings(tx), loadGroupSettings(tx)]);
      const pricingResult = resolvePricing(taskModelName(task), 1, pricing);
      if (pricingResult.kind !== 'token') return null;
      let group = task.group;
      if (group === '') {
        const user = await tx.user.findUnique({ where: { id: task.user_id }, select: { group: true } });
        group = user?.group ?? '';
      }
      if (group === '') return null;
      return {
        modelRatio: pricingResult.legacy.modelRatio,
        groupRatio: resolveGroupRatio(group, group, groups),
      };
    });
    signal?.throwIfAborted();
    if (ratios === null || !Number.isFinite(ratios.modelRatio) || ratios.modelRatio <= 0 ||
      !Number.isFinite(ratios.groupRatio) || ratios.groupRatio < 0) return null;
    return ratios;
  }
}
