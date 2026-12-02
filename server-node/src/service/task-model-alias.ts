import { Injectable } from '@nestjs/common';

import { unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { asciiFold } from '../plugin-runtime/contract';
import type { RoutingGeneration } from '../plugin-runtime/routing';

export interface TaskModelAlias {
  alias: string;
  declared: string;
  pluginKey: string;
}

export interface ResolvedTaskModel {
  model: string;
  declared: string;
}

interface AliasView {
  generation: number;
  expiresAt: number;
  aliases: Map<string, TaskModelAlias>;
}

interface AliasDraft {
  spellings: string[];
  byPlugin: Map<string, Set<string>>;
}

const VIEW_TTL_MS = 60_000;

@Injectable()
export class TaskModelAliasService {
  private view: AliasView | null = null;
  private rebuilding: Promise<AliasView> | null = null;

  constructor(private readonly database: DatabaseService) {}

  async resolve(generation: RoutingGeneration, name: string, models: readonly string[]): Promise<ResolvedTaskModel | null> {
    if (models.includes(name)) return { model: name, declared: name };
    const canonical = generation.canonicalModel(name);
    if (canonical !== null && models.includes(canonical)) return { model: canonical, declared: canonical };
    const target = (await this.viewFor(generation)).aliases.get(asciiFold(name));
    if (target === undefined || target.declared === '' || !models.includes(target.declared)) return null;
    return { model: target.alias, declared: target.declared };
  }

  async lookup(generation: RoutingGeneration, name: string): Promise<TaskModelAlias | null> {
    if (generation.byModel.has(name) || generation.canonicalModelByFold.has(asciiFold(name))) return null;
    return (await this.viewFor(generation)).aliases.get(asciiFold(name)) ?? null;
  }

  private async viewFor(generation: RoutingGeneration): Promise<AliasView> {
    if (this.view !== null && this.view.generation === generation.number && Date.now() < this.view.expiresAt) return this.view;
    if (this.rebuilding !== null && this.view?.generation === generation.number) return this.rebuilding;
    if (this.rebuilding !== null) await this.rebuilding;
    if (this.view !== null && this.view.generation === generation.number && Date.now() < this.view.expiresAt) return this.view;
    const rebuilding = this.build(generation);
    this.rebuilding = rebuilding;
    try {
      this.view = await rebuilding;
      return this.view;
    } finally {
      if (this.rebuilding === rebuilding) this.rebuilding = null;
    }
  }

  private async build(generation: RoutingGeneration): Promise<AliasView> {
    const view: AliasView = { generation: generation.number, expiresAt: Date.now() + VIEW_TTL_MS, aliases: new Map() };
    const channels = await this.database.main.channel.findMany({
      where: { status: 1 },
      select: { id: true, models: true, model_mapping: true },
    });
    const drafts = new Map<string, AliasDraft>();
    for (const channel of channels) {
      if (channel.model_mapping === null || channel.model_mapping === '' || channel.model_mapping === '{}') continue;
      let mapping: unknown;
      try { mapping = unmarshal(channel.model_mapping); }
      catch (error) {
        sysError(`task model alias: channel ${channel.id} model_mapping: ${errorMessage(error)}`);
        continue;
      }
      if (mapping === null || typeof mapping !== 'object' || Array.isArray(mapping)) continue;
      const modelMap = mapping as Record<string, unknown>;
      const exposed = new Set(channel.models.split(',').map((model) => model.trim()).filter((model) => model !== ''));
      for (const [alias, rawMapped] of Object.entries(modelMap)) {
        if (typeof rawMapped !== 'string' || rawMapped === '' || !exposed.has(alias)) continue;
        if (generation.byModel.has(alias) || generation.canonicalModelByFold.has(asciiFold(alias))) continue;
        const followed = followMapping(modelMap, alias);
        if (followed === null) {
          sysError(`task model alias mapping cycle dropped: channel=${channel.id} key=${alias}`);
          continue;
        }
        const declared = generation.canonicalModel(followed);
        if (declared === null) continue;
        const plugin = generation.modelPlugins.get(declared)?.[0];
        if (plugin === undefined) continue;
        const fold = asciiFold(alias);
        const draft: AliasDraft = drafts.get(fold) ?? { spellings: [], byPlugin: new Map<string, Set<string>>() };
        draft.spellings.push(alias);
        const declareds = draft.byPlugin.get(plugin.key) ?? new Set<string>();
        declareds.add(declared);
        draft.byPlugin.set(plugin.key, declareds);
        drafts.set(fold, draft);
      }
    }
    for (const [fold, draft] of drafts) {
      const alias = draft.spellings.sort()[0];
      if (draft.byPlugin.size !== 1) continue;
      const [pluginKey, declareds] = [...draft.byPlugin.entries()][0];
      view.aliases.set(fold, {
        alias,
        declared: declareds.size === 1 ? [...declareds][0] : '',
        pluginKey,
      });
    }
    return view;
  }
}

function followMapping(mapping: Record<string, unknown>, start: string): string | null {
  let current = start;
  const visited = new Set([current]);
  while (true) {
    const mapped = mapping[current];
    if (typeof mapped !== 'string' || mapped === '') return current;
    if (visited.has(mapped)) return mapped === current ? current : null;
    visited.add(mapped);
    current = mapped;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
