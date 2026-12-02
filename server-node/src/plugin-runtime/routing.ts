import { asciiFold } from './contract';
import type { LoadedPlugin } from './runtime';

export type NativeRouteType = 'submit' | 'query' | 'dynamic';
export type ProtocolName = 'openai_responses' | 'openai_video' | 'openai_image';
export type ProtocolOperation = 'create' | 'retrieve' | 'content' | 'generate' | 'edit';
export type ResponsesMode = 'stream' | 'sync' | 'background';

export interface NativeRoute {
  method: string;
  path: string;
  type: NativeRouteType;
  action?: string;
  decode?: string;
  render: string;
  taskIdParam?: string;
  retainResult?: boolean;
  models?: string[];
}

export interface ProtocolClaim {
  name: ProtocolName;
  supports: ResponsesMode[];
  models: string[];
}

export interface RouteBinding {
  plugin: LoadedPlugin;
  route: NativeRoute;
  pinned: boolean;
  ownPrefix: boolean;
}

export interface ProtocolBinding {
  plugin: LoadedPlugin;
  protocol: ProtocolName;
  operation: ProtocolOperation;
  method: string;
  path: string;
  supports: ResponsesMode[];
  models: string[];
}

export interface SkippedRoute {
  pluginKey: string;
  route: NativeRoute;
  reason: 'host_route' | 'key_namespace';
}

export interface RouteGroup {
  method: string;
  shape: string;
  ginPath: string;
  bindings: RouteBinding[];
}

export interface RouteMatch {
  bindings: RouteBinding[];
  params: Map<RouteBinding, Record<string, string>>;
}

const PROTOCOL_OPERATIONS: Record<ProtocolName, Array<[ProtocolOperation, string, string]>> = {
  openai_responses: [['create', 'POST', '/v1/responses']],
  openai_video: [['create', 'POST', '/v1/videos']],
  openai_image: [['generate', 'POST', '/v1/images/generations'], ['edit', 'POST', '/v1/images/edits']],
};

const HOST_SEGMENTS = new Set([
  'api', 'assets', 'setup', 'v1', 'v1beta', 'console', 'login', 'forbidden', 'sign-in', 'sign-up',
  'forgot-password', 'oauth', 'otp', 'register', 'reset', 'privacy-policy', 'user-agreement', 'about',
  'pricing', 'rankings', 'user', '401', '403', '404', '500', '503', 'chat2link', 'system-settings',
  'channels', 'chat', 'dashboard', 'errors', 'keys', 'models', 'playground', 'profile',
  'mj', 'pg', 'redemption-codes', 'request-processing', 'security', 'subscriptions',
  'system-info', 'task-plugins', 'usage-logs', 'users', 'wallet',
]);

const HOST_ROUTES: Array<{ method: string; path: string; handoff?: boolean }> = [
  { method: 'GET', path: '/v1/models' },
  { method: 'GET', path: '/v1/models/:model' },
  { method: 'GET', path: '/v1beta/models' },
  { method: 'GET', path: '/v1beta/openai/models' },
  { method: 'POST', path: '/pg/chat/completions' },
  { method: 'GET', path: '/v1/responses' },
  { method: 'GET', path: '/v1/realtime' },
  { method: 'POST', path: '/v1/messages' },
  { method: 'POST', path: '/v1/completions' },
  { method: 'POST', path: '/v1/chat/completions' },
  { method: 'POST', path: '/v1/responses' },
  { method: 'POST', path: '/v1/responses/compact' },
  { method: 'GET', path: '/v1/responses/:response_id' },
  { method: 'POST', path: '/v1/alpha/search' },
  { method: 'POST', path: '/v1/tools/search' },
  { method: 'POST', path: '/v1/tools/fetch' },
  { method: 'POST', path: '/v1/edits' },
  { method: 'POST', path: '/v1/embeddings' },
  { method: 'POST', path: '/v1/audio/transcriptions' },
  { method: 'POST', path: '/v1/audio/translations' },
  { method: 'POST', path: '/v1/audio/speech' },
  { method: 'POST', path: '/v1/rerank' },
  { method: 'POST', path: '/v1/engines/:model/embeddings' },
  { method: 'POST', path: '/v1/models/*path' },
  { method: 'POST', path: '/v1/moderations' },
  { method: 'POST', path: '/v1/images/generations' },
  { method: 'POST', path: '/v1/images/edits' },
  { method: 'POST', path: '/v1/images/variations' },
  { method: 'GET', path: '/v1/files' },
  { method: 'POST', path: '/v1/files' },
  { method: 'GET', path: '/v1/files/:id/content' },
  { method: 'DELETE', path: '/v1/files/:id' },
  { method: 'POST', path: '/v1/fine-tunes' },
  { method: 'GET', path: '/v1/fine-tunes' },
  { method: 'GET', path: '/v1/fine-tunes/:id' },
  { method: 'POST', path: '/v1/fine-tunes/:id/cancel' },
  { method: 'GET', path: '/v1/fine-tunes/:id/events' },
  { method: 'DELETE', path: '/v1/models/:model' },
  { method: 'POST', path: '/v1/videos' },
  { method: 'GET', path: '/v1/videos/:task_id', handoff: true },
  { method: 'GET', path: '/v1/videos/:task_id/content' },
  { method: 'HEAD', path: '/v1/videos/:task_id/content' },
  { method: 'POST', path: '/v1/videos/:video_id/remix' },
  { method: 'POST', path: '/v1beta/models/*path', handoff: true },
  { method: 'POST', path: '/v1/tasks/:key' },
  { method: 'GET', path: '/v1/tasks/:key' },
  { method: 'GET', path: '/v1/tasks/:key/artifacts' },
  { method: 'GET', path: '/v1/tasks/:key/artifacts/:artifact_key/content' },
  { method: 'HEAD', path: '/v1/tasks/:key/artifacts/:artifact_key/content' },
  { method: 'GET', path: '/mj/image/:id' },
  { method: 'POST', path: '/mj/submit/action' },
  { method: 'POST', path: '/mj/submit/shorten' },
  { method: 'POST', path: '/mj/submit/modal' },
  { method: 'POST', path: '/mj/submit/imagine' },
  { method: 'POST', path: '/mj/submit/change' },
  { method: 'POST', path: '/mj/submit/simple-change' },
  { method: 'POST', path: '/mj/submit/describe' },
  { method: 'POST', path: '/mj/submit/blend' },
  { method: 'POST', path: '/mj/submit/edits' },
  { method: 'POST', path: '/mj/submit/video' },
  { method: 'GET', path: '/mj/task/:id/fetch' },
  { method: 'GET', path: '/mj/task/:id/image-seed' },
  { method: 'POST', path: '/mj/task/list-by-condition' },
  { method: 'POST', path: '/mj/insight-face/swap' },
  { method: 'POST', path: '/mj/submit/upload-discord-images' },
  { method: 'GET', path: '/:mode/mj/image/:id' },
  { method: 'POST', path: '/:mode/mj/submit/action' },
  { method: 'POST', path: '/:mode/mj/submit/shorten' },
  { method: 'POST', path: '/:mode/mj/submit/modal' },
  { method: 'POST', path: '/:mode/mj/submit/imagine' },
  { method: 'POST', path: '/:mode/mj/submit/change' },
  { method: 'POST', path: '/:mode/mj/submit/simple-change' },
  { method: 'POST', path: '/:mode/mj/submit/describe' },
  { method: 'POST', path: '/:mode/mj/submit/blend' },
  { method: 'POST', path: '/:mode/mj/submit/edits' },
  { method: 'POST', path: '/:mode/mj/submit/video' },
  { method: 'GET', path: '/:mode/mj/task/:id/fetch' },
  { method: 'GET', path: '/:mode/mj/task/:id/image-seed' },
  { method: 'POST', path: '/:mode/mj/task/list-by-condition' },
  { method: 'POST', path: '/:mode/mj/insight-face/swap' },
  { method: 'POST', path: '/:mode/mj/submit/upload-discord-images' },
];

export function pluginRouteBindings(plugin: LoadedPlugin): RouteBinding[] {
  const bindings: RouteBinding[] = [];
  const routes = (plugin.meta.routes ?? []) as NativeRoute[];
  const explicit = new Set(routes.map((route) => routeIdentity(route)));
  for (const route of routes) {
    const first = route.path.slice(1).split('/')[0];
    const ownPrefix = first !== '' && plugin.key.startsWith(first);
    bindings.push({ plugin, route, pinned: false, ownPrefix });
    if (ownPrefix) continue;
    const pinnedRoute = { ...route, path: `/${plugin.key}${route.path}` };
    if (explicit.has(routeIdentity(pinnedRoute))) continue;
    bindings.push({ plugin, route: pinnedRoute, pinned: true, ownPrefix: true });
  }
  return bindings;
}

function routeIdentity(route: Pick<NativeRoute, 'method' | 'path'>): string {
  const shape = routeShape(route.path);
  return `${route.method} ${shape}`;
}

export function routeShape(routePath: string): string {
  const segments = patternSegments(routePath);
  return `/${segments.map((segment) => segment.startsWith(':') ? ':' : segment.startsWith('*') ? '*' : segment).join('/')}`;
}

export function protocolBindings(plugin: LoadedPlugin): ProtocolBinding[] {
  const result: ProtocolBinding[] = [];
  for (const raw of plugin.meta.protocols ?? []) {
    const claim = raw as ProtocolClaim;
    for (const [operation, method, path] of PROTOCOL_OPERATIONS[claim.name]) {
      for (const model of claim.models) result.push({
        plugin,
        protocol: claim.name,
        operation,
        method,
        path,
        supports: claim.name === 'openai_responses' ? claim.supports : [],
        models: [model],
      });
    }
  }
  return result;
}

function patternSegments(routePath: string): string[] {
  return routePath === '/' ? [] : routePath.slice(1).split('/');
}

function matchPattern(routePath: string, path: string): Record<string, string> | null {
  const expected = patternSegments(routePath);
  const actual = patternSegments(path);
  const catchAll = expected.at(-1)?.startsWith('*') === true;
  const prefix = catchAll ? expected.slice(0, -1) : expected;
  if (!catchAll && prefix.length !== actual.length) return null;
  if (catchAll && prefix.length > actual.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < prefix.length; index += 1) {
    const segment = prefix[index];
    const value = actual[index] ?? '';
    if (segment.startsWith(':')) params[segment.slice(1)] = value;
    else if (segment !== value) return null;
  }
  if (catchAll) params[expected.at(-1)!.slice(1)] = actual.slice(prefix.length).join('/');
  return params;
}

function routePrecedence(left: NativeRoute, right: NativeRoute): number {
  const a = patternSegments(left.path);
  const b = patternSegments(right.path);
  const length = Math.max(a.length, b.length);
  const rank = (segment: string): number => segment.startsWith('*') ? 0 : segment.startsWith(':') ? 1 : 2;
  for (let index = 0; index < length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const difference = rank(x) - rank(y);
    if (difference !== 0) return difference;
  }
  return 0;
}

function routeSegmentsIntersect(leftPath: string, rightPath: string, leftTaskId = '', rightTaskId = ''): boolean {
  const left = patternSegments(leftPath);
  const right = patternSegments(rightPath);
  for (let index = 0; ; index += 1) {
    const leftDone = index >= left.length;
    const rightDone = index >= right.length;
    if (leftDone || rightDone) return leftDone && rightDone;
    const x = left[index];
    const y = right[index];
    if (x.startsWith('*') || y.startsWith('*')) return true;
    if (!x.startsWith(':') && !y.startsWith(':') && x !== y) return false;
    if (x.startsWith(':') && y === '' || y.startsWith(':') && x === '') return false;
    if (leftTaskId !== '' && x === `:${leftTaskId}` && !y.startsWith(':') && !y.startsWith('*')) return false;
    if (rightTaskId !== '' && y === `:${rightTaskId}` && !x.startsWith(':') && !x.startsWith('*')) return false;
  }
  return true;
}

function routeAnsweredByHost(route: NativeRoute): boolean {
  const taskId = route.type === 'query' ? route.taskIdParam ?? 'task_id' : '';
  for (const host of HOST_ROUTES) {
    if (route.method !== host.method) continue;
    if (!host.handoff && routeSegmentsIntersect(route.path, host.path, taskId)) return true;
    const catchAllIndex = host.path.lastIndexOf('/*');
    if (catchAllIndex >= 0 && catchAllIndex + 2 < host.path.length) {
      const prefix = host.path.slice(0, catchAllIndex);
      if (routeSegmentsIntersect(route.path, prefix, taskId) || routeSegmentsIntersect(route.path, `${prefix}/`, taskId)) return true;
      continue;
    }
    if (host.path === '/') continue;
    const alternate = host.path.endsWith('/') ? host.path.slice(0, -1) : `${host.path}/`;
    if (routeSegmentsIntersect(route.path, alternate, taskId)) return true;
  }
  return false;
}

export function routePathIntersects(left: string, right: string): boolean {
  return routeSegmentsIntersect(left, right);
}

function registrationConflicts(left: NativeRoute, right: NativeRoute): boolean {
  if (left.method !== right.method) return false;
  const a = patternSegments(left.path);
  const b = patternSegments(right.path);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === undefined || y === undefined) return false;
    if (x === y) continue;
    if (!x.startsWith(':') && !y.startsWith(':') && !x.startsWith('*') && !y.startsWith('*')) return false;
    if (x.startsWith(':') && x.slice(1) === y.slice(1)) continue;
    if (y.startsWith(':') && y.slice(1) === x.slice(1)) continue;
    return x.startsWith('*') && y.startsWith(':') || y.startsWith('*') && x.startsWith(':');
  }
  return false;
}

function ownPrefixes(plugins: Iterable<LoadedPlugin>, factoryKeys: ReadonlySet<string>): Map<string, string> {
  const result = new Map<string, string>();
  for (const plugin of plugins) {
    if (!factoryKeys.has(plugin.key)) continue;
    for (const binding of pluginRouteBindings(plugin)) {
      if (binding.pinned || !binding.ownPrefix) continue;
      const first = binding.route.path.slice(1).split('/')[0];
      result.set(first, plugin.key);
    }
  }
  return result;
}

function skippedIdentity(entry: { pluginKey: string; route: NativeRoute }): string {
  return `${entry.pluginKey} ${entry.route.method} ${entry.route.path}`;
}

export class RoutingGeneration {
  readonly byKey: Map<string, LoadedPlugin>;
  readonly byModel: Map<string, LoadedPlugin>;
  readonly canonicalModelByFold: Map<string, string>;
  readonly byChannelType: Map<number, LoadedPlugin[]>;
  readonly modelPlugins: Map<string, LoadedPlugin[]>;
  readonly routeIndex: RouteBinding[];
  readonly protocolIndex: ProtocolBinding[];
  readonly plugins: LoadedPlugin[];
  readonly routes: RouteBinding[];
  readonly runtimeRoutes: RouteBinding[];
  readonly runtimeGroups: RouteGroup[];
  readonly skipped: SkippedRoute[];
  readonly errors: Map<string, string>;
  readonly factoryKeys: ReadonlySet<string>;
  readonly retainCurrent: ReadonlySet<string>;
  readonly publishedAt: number;

  constructor(
    readonly number: number,
    plugins: LoadedPlugin[],
    skipped: SkippedRoute[],
    errors: Map<string, string>,
    factoryKeys: ReadonlySet<string>,
    retainCurrent: ReadonlySet<string>,
    publishedAt = Math.floor(Date.now() / 1000),
  ) {
    this.publishedAt = publishedAt;
    this.plugins = [...plugins].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    this.byKey = new Map();
    this.factoryKeys = new Set(factoryKeys);
    this.retainCurrent = new Set(retainCurrent);
    this.skipped = [...skipped];
    Object.freeze(this.plugins);
    Object.freeze(this.skipped);
    this.errors = new Map(errors);
    this.byModel = new Map();
    this.canonicalModelByFold = new Map();
    this.modelPlugins = new Map();
    this.byChannelType = new Map();
    this.routeIndex = [];
    this.protocolIndex = [];
    this.routes = [];
    const skippedRoutes = new Set(this.skipped.map(skippedIdentity));
    const protocolOwners = new Map<string, ProtocolBinding>();
    for (const plugin of this.plugins) {
      if (this.byKey.has(plugin.key)) throw new Error(`plugin ${plugin.key} appears more than once`);
      this.byKey.set(plugin.key, plugin);
      const taskModels = plugin.exports.includes('buildSubmitRequest') ? plugin.meta.models ?? [] : [];
      for (const model of taskModels) {
        const entries = this.modelPlugins.get(model) ?? [];
        entries.push(plugin);
        this.modelPlugins.set(model, entries);
        if (!this.byModel.has(model)) this.byModel.set(model, plugin);
        const fold = asciiFold(model);
        const existing = this.canonicalModelByFold.get(fold);
        if (existing !== undefined && existing !== model) {
          throw new Error(`plugin ${plugin.key} model ${JSON.stringify(model)} conflicts with plugin ${this.byModel.get(existing)?.key ?? plugin.key} model ${JSON.stringify(existing)}`);
        }
        this.canonicalModelByFold.set(fold, model);
      }
      for (const type of plugin.meta.channelTypes ?? []) {
        const entries = this.byChannelType.get(type) ?? [];
        entries.push(plugin);
        this.byChannelType.set(type, entries);
      }
      const ownShapes = new Set<string>();
      for (const binding of pluginRouteBindings(plugin)) {
        const identity = routeIdentity(binding.route);
        if (ownShapes.has(identity)) throw new Error(`route ${binding.route.method} ${binding.route.path} is declared more than once`);
        ownShapes.add(identity);
        this.routes.push(binding);
        this.routeIndex.push(binding);
      }
      for (const binding of protocolBindings(plugin)) {
        for (const model of binding.models) {
          const identity = `${binding.method} ${binding.path} ${model}`;
          const existing = protocolOwners.get(identity);
          if (existing !== undefined && existing.protocol !== binding.protocol) {
            throw new Error(`plugin ${plugin.key} protocol ${binding.protocol} ${binding.method} ${binding.path} model ${JSON.stringify(model)} conflicts with plugin ${existing.plugin.key}`);
          }
          protocolOwners.set(identity, binding);
          this.protocolIndex.push(binding);
        }
      }
    }
    const positions = new Map<string, number>();
    this.runtimeGroups = [];
    this.runtimeRoutes = [];
    for (const binding of this.routeIndex) {
      if (skippedRoutes.has(skippedIdentity({ pluginKey: binding.plugin.key, route: binding.route }))) continue;
      this.runtimeRoutes.push(binding);
      const identity = routeIdentity(binding.route);
      let position = positions.get(identity);
      if (position === undefined) {
        const segments = patternSegments(binding.route.path).map((segment, index) =>
          segment.startsWith(':') ? `:s${index}` : segment.startsWith('*') ? `*s${index}` : segment);
        position = this.runtimeGroups.length;
        positions.set(identity, position);
        this.runtimeGroups.push({ method: binding.route.method, shape: routeShape(binding.route.path), ginPath: `/${segments.join('/')}`, bindings: [] });
      }
      this.runtimeGroups[position].bindings.push(binding);
    }
    Object.freeze(this.routeIndex);
    Object.freeze(this.protocolIndex);
    Object.freeze(this.routes);
    Object.freeze(this.runtimeRoutes);
    Object.freeze(this.runtimeGroups);
  }

  get(key: string, version?: string): LoadedPlugin | null {
    if (version !== undefined) return this.plugins.find((plugin) => plugin.key === key && plugin.version === version) ?? null;
    return this.byKey.get(key) ?? null;
  }

  canonicalModel(model: string): string | null {
    if (model === '') return null;
    if (this.byModel.has(model)) return model;
    return this.canonicalModelByFold.get(asciiFold(model)) ?? null;
  }

  channelTypePlugins(type: number): LoadedPlugin[] {
    return [...(this.byChannelType.get(type) ?? [])];
  }

  lookupDeclaredRoutes(method: string, path: string): RouteBinding[] {
    const normalized = method.trim().toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(normalized)) return [];
    const identity = `${normalized} ${routeShape(path)}`;
    return this.routeIndex.filter((binding) => routeIdentity(binding.route) === identity);
  }

  match(method: string, path: string): RouteMatch | null {
    const normalized = method.trim().toUpperCase();
    let selected: RouteGroup | null = null;
    for (const group of this.runtimeGroups) {
      if (group.method !== normalized || matchPattern(group.bindings[0].route.path, path) === null) continue;
      if (selected === null || routePrecedence(group.bindings[0].route, selected.bindings[0].route) > 0) selected = group;
    }
    if (selected === null) return null;
    const bindings = [...selected.bindings].sort((a, b) => a.plugin.key < b.plugin.key ? -1 : a.plugin.key > b.plugin.key ? 1 : 0);
    const params = new Map<RouteBinding, Record<string, string>>();
    for (const binding of bindings) params.set(binding, matchPattern(binding.route.path, path)!);
    return { bindings, params };
  }

  pathMatches(method: string, path: string): boolean {
    const normalized = method.trim().toUpperCase();
    return this.runtimeRoutes.some((binding) => binding.route.method === normalized && matchPattern(binding.route.path, path) !== null);
  }

  methodNotAllowed(path: string): boolean {
    return this.runtimeRoutes.some((binding) => matchPattern(binding.route.path, path) !== null);
  }

  endpointCandidates(method: string, path: string, model: string, modes?: readonly ResponsesMode[]): ProtocolBinding[] {
    const canonical = this.canonicalModel(model);
    if (canonical === null) return [];
    const normalized = method.trim().toUpperCase();
    return this.protocolIndex.filter((binding) => binding.method === normalized && binding.models.includes(canonical) && matchPattern(binding.path, path) !== null)
      .filter((binding) => binding.protocol !== 'openai_responses' || modes === undefined || modes.every((mode) => binding.supports.includes(mode)))
      .sort((left, right) => left.plugin.key < right.plugin.key ? -1 : left.plugin.key > right.plugin.key ? 1 : 0);
  }

  nativeTaskQueryCandidates(taskSubmissionPath: string, requestPath: string, taskId: string): RouteBinding[] {
    return this.runtimeRoutes.filter((binding) => binding.route.type === 'query' && binding.route.method === 'GET')
      .filter((binding) => {
        const params = matchPattern(binding.route.path, requestPath);
        if (params === null) return false;
        const parameter = binding.route.taskIdParam ?? 'task_id';
        if (params[parameter] !== undefined && params[parameter] !== taskId) return false;
        if (params[parameter] === undefined && !routePathIntersects(binding.route.path, taskSubmissionPath)) return false;
        return true;
      });
  }
}

export interface RoutingBuildOptions {
  current?: RoutingGeneration;
  factoryKeys: ReadonlySet<string>;
  retainCurrent: ReadonlySet<string>;
}

function pluginOrder(plugins: Iterable<LoadedPlugin>, current: ReadonlyMap<string, LoadedPlugin>): string[] {
  const unchanged: string[] = [];
  const changed: string[] = [];
  const added: string[] = [];
  for (const plugin of plugins) {
    if (!current.has(plugin.key)) added.push(plugin.key);
    else if (current.get(plugin.key) === plugin) unchanged.push(plugin.key);
    else changed.push(plugin.key);
  }
  return [...unchanged.sort(), ...changed.sort(), ...added.sort()];
}

function validatePublicRoutes(plugin: LoadedPlugin, candidate: RoutingGeneration, factoryPrefixes: Map<string, string>): SkippedRoute[] | Error {
  if (HOST_SEGMENTS.has(plugin.key)) return new Error(`plugin key ${JSON.stringify(plugin.key)} is a host path segment`);
  const builtInOwner = factoryPrefixes.get(plugin.key);
  if (builtInOwner !== undefined && builtInOwner !== plugin.key) return new Error(`plugin key ${JSON.stringify(plugin.key)} is a prefix owned by built-in plugin ${builtInOwner}`);
  const skipped: SkippedRoute[] = [];
  for (const binding of pluginRouteBindings(plugin)) {
    if (binding.pinned) continue;
    const first = binding.route.path.slice(1).split('/')[0];
    const reason = routeAnsweredByHost(binding.route) ? 'host_route'
      : !binding.ownPrefix && (candidate.byKey.has(first) || factoryPrefixes.has(first)) ? 'key_namespace' : undefined;
    if (reason !== undefined) skipped.push({ pluginKey: plugin.key, route: binding.route, reason });
  }
  return skipped;
}

export function buildRoutingGeneration(plugins: LoadedPlugin[], options: RoutingBuildOptions): RoutingGeneration {
  const number = (options.current?.number ?? 0) + 1;
  const candidate = new Map(plugins.map((plugin) => [plugin.key, plugin]));
  const current = new Map((options.current?.plugins ?? []).map((plugin) => [plugin.key, plugin]));
  const accepted = new Map<string, LoadedPlugin>();
  const errors = new Map<string, string>();
  const rejected: string[] = [];
  let generation = new RoutingGeneration(number, [], [], errors, options.factoryKeys, options.retainCurrent);
  for (const key of pluginOrder(candidate.values(), current)) {
    const plugin = candidate.get(key)!;
    accepted.set(key, plugin);
    try {
      generation = new RoutingGeneration(number, [...accepted.values()], [], errors, options.factoryKeys, options.retainCurrent);
    } catch (error) {
      accepted.delete(key);
      rejected.push(key);
      errors.set(key, `plugin ${key} rejected from routing generation: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const key of rejected) {
    const plugin = candidate.get(key)!;
    const incumbent = current.get(key);
    if (incumbent === undefined || incumbent === plugin || !options.retainCurrent.has(key)) continue;
    accepted.set(key, incumbent);
    try {
      generation = new RoutingGeneration(number, [...accepted.values()], [], errors, options.factoryKeys, options.retainCurrent);
    } catch {
      accepted.delete(key);
    }
  }

  const factoryPrefixes = ownPrefixes(generation.plugins, options.factoryKeys);
  const blocked = new Map<LoadedPlugin, string>();
  for (;;) {
    const publicAccepted = new Map<string, LoadedPlugin>();
    const skipped: SkippedRoute[] = [];
    const publicRejected: string[] = [];
    for (const key of pluginOrder(generation.plugins, current)) {
      const plugin = generation.get(key)!;
      const blockedError = blocked.get(plugin);
      if (blockedError !== undefined) {
        errors.set(key, blockedError);
        publicRejected.push(key);
        continue;
      }
      const validated = validatePublicRoutes(plugin, generation, factoryPrefixes);
      if (validated instanceof Error) {
        errors.set(key, `plugin ${key} rejected from public routes: ${validated.message}`);
        publicRejected.push(key);
        continue;
      }
      publicAccepted.set(key, plugin);
      skipped.push(...validated);
    }
    for (const key of publicRejected) {
      const plugin = generation.get(key)!;
      const incumbent = current.get(key);
      if (incumbent === undefined || incumbent === plugin || !options.retainCurrent.has(key)) continue;
      const blockedError = blocked.get(incumbent);
      if (blockedError !== undefined) {
        errors.set(key, blockedError);
        continue;
      }
      const validated = validatePublicRoutes(incumbent, generation, factoryPrefixes);
      if (validated instanceof Error) continue;
      publicAccepted.set(key, incumbent);
      skipped.push(...validated);
    }
    const filtered = new RoutingGeneration(number, [...publicAccepted.values()], skipped, errors, options.factoryKeys, options.retainCurrent, generation.publishedAt);
    let offender: LoadedPlugin | undefined;
    for (let index = 0; index < filtered.runtimeGroups.length && offender === undefined; index += 1) {
      const group = filtered.runtimeGroups[index];
      for (let other = 0; other < index; other += 1) {
        if (registrationConflicts(group.bindings[0].route, filtered.runtimeGroups[other].bindings[0].route)) {
          offender = group.bindings[0].plugin;
          break;
        }
      }
    }
    if (offender === undefined) return filtered;
    blocked.set(offender, `plugin ${offender.key} rejected while rebuilding public routes: route registration conflict`);
  }
}
