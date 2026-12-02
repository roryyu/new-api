import type { Prisma } from '../../../generated/sqlite';

/**
 * `setting/ratio_setting` option switches read live from the `options` table:
 * `ExposeRatioEnabled` gates `controller.GetRatioConfig` and
 * `DisplayTokenStatEnabled` switches the OpenAI billing compatibility rows
 * between token stats and user wallet stats.
 */

export async function isExposeRatioEnabled(executor: Prisma.TransactionClient): Promise<boolean> {
  const row = await executor.option.findFirst({
    where: { key: 'ExposeRatioEnabled' },
    select: { value: true },
  });
  return row?.value === 'true';
}

/** `common.DisplayTokenStatEnabled`, defaulting to enabled when unset. */
export async function displayTokenStatEnabled(executor: Prisma.TransactionClient): Promise<boolean> {
  const row = await executor.option.findFirst({
    where: { key: 'DisplayTokenStatEnabled' },
    select: { value: true },
  });
  if (row === null) return true;
  return row.value === 'true';
}
