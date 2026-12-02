import type { Channel, Prisma } from '../../generated/sqlite';

import { CHANNEL_STATUS_ENABLED } from '../common/constants';

type AbilityDatabase = Pick<Prisma.TransactionClient, 'ability'>;

export function channelModels(channel: Pick<Channel, 'models'>): string[] {
  if (channel.models === '') return [];
  return channel.models.replace(/^,+|,+$/g, '').split(',');
}

export async function updateAbilities(database: AbilityDatabase, channel: Channel): Promise<void> {
  const abilities: Prisma.AbilityCreateManyInput[] = [];
  const seen = new Set<string>();
  for (const model of channelModels(channel)) {
    for (const group of channel.group.split(',')) {
      const key = `${group}|${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      abilities.push({
        group,
        model,
        channel_id: channel.id,
        enabled: channel.status === CHANNEL_STATUS_ENABLED,
        priority: channel.priority,
        weight: channel.weight ?? 0n,
        tag: channel.tag,
      });
    }
  }
  await database.ability.deleteMany({ where: { channel_id: channel.id } });
  // `model/ability.go:324` pairs the chunked insert with
  // `clause.OnConflict{DoNothing: true}`, but the key is (group, model, channel_id)
  // and every row of this channel was just deleted, so a conflict needs a second
  // writer between the delete and the insert. Prisma's SQLite client has no
  // `skipDuplicates` option, and the rows here are already unique by `seen`, so
  // the plain insert is the same statement set without the inert clause.
  for (let offset = 0; offset < abilities.length; offset += 50) {
    await database.ability.createMany({ data: abilities.slice(offset, offset + 50) });
  }
}
