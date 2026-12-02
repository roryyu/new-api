import { isIP } from 'node:net';

import { MAX_QUOTA } from '../common/quota-math';
import { MAX_IMAGE_N } from '../relaykit/dto/openai-image';

export const PLUGIN_CAPABILITIES = ['json-clone@1', 'submit-sse-delta@1', 'json-order@1', 'duration-auto@1'] as const;
export const MAX_PLUGIN_CREDENTIAL_BYTES = 64 * 1024;

const RESERVED_SEGMENTS = new Set([
  'api', 'assets', 'setup', 'console', 'login', 'forbidden', 'sign-in', 'sign-up',
  'forgot-password', 'oauth', 'otp', 'register', 'reset', 'privacy-policy', 'user-agreement', 'about',
  'pricing', 'rankings', 'user', '401', '403', '404', '500', '503', 'chat2link', 'system-settings',
  'channels', 'chat', 'dashboard', 'errors', 'keys', 'models', 'playground', 'profile',
  'redemption-codes', 'request-processing', 'security', 'subscriptions', 'system-info', 'task-plugins',
  'usage-logs', 'users', 'wallet',
]);
const TRANSFORM_HOOKS = ['ingress', 'request', 'outbound', 'egress', 'reply', 'report'];
const META_FIELDS = new Set([
  'requiredCapabilities', 'submitResponseTypes', 'sortPriority', 'website', 'apiVersion', 'key', 'name',
  'icon', 'description', 'version', 'author', 'baseUrl', 'channelTypes', 'channelType',
  'compatibleChannelTypes', 'models', 'fetchMode', 'allowedHosts', 'upstreams', 'routes', 'protocols',
  'usageSchema', 'usageExamples', 'usageProfiles', 'auth', 'endpoints', 'submitPaths', 'actions', 'relay',
  'configSchema', 'optional', 'scope', 'samples', 'channelConfig', 'keyHint',
]);
const TASK_ONLY_FIELDS = [
  'routes', 'protocols', 'fetchMode', 'submitResponseTypes', 'usageSchema', 'usageExamples',
  'usageProfiles', 'auth', 'channelTypes', 'upstreams',
];

export function pluginRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

export function pluginStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`plugin meta ${field} must be an array of strings`);
  }
  return [...value];
}

function fail(field: string, message: string): never {
  throw new Error(`plugin meta ${field} ${message}`);
}

export function asciiFold(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

const ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const HOOK_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const ROUTE_FIELDS = new Set(['method', 'path', 'type', 'action', 'decode', 'render', 'taskIdParam', 'retainResult', 'models']);

export function normalizeNativeRoutePath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value === '/') fail('routes.path', 'must start with / and must not be /');
  if (/[?#%]|\/\//.test(value)) fail('routes.path', 'must not contain ?, #, %, or //');
  const segments = value.slice(1).split('/');
  const named = new Set<string>();
  for (const [index, segment] of segments.entries()) {
    if (segment === '' && index === segments.length - 1) continue;
    if (segment === '.' || segment === '..') fail('routes.path', 'must not contain . or .. segments');
    if (segment.startsWith(':')) {
      const name = segment.slice(1);
      if (!HOOK_NAME.test(name) || named.has(name)) fail('routes.path', 'named parameters must have unique valid names');
      named.add(name);
    } else if (segment.startsWith('*')) {
      const name = segment.slice(1);
      if (name === '' || !HOOK_NAME.test(name) || index !== segments.length - 1 || named.has(name)) {
        fail('routes.path', 'a named catch-all must be unique and last');
      }
      named.add(name);
    } else if (!/^[A-Za-z0-9._~-]+$/.test(segment)) fail('routes.path', 'contains an invalid static segment');
  }
  const first = segments[0] ?? '';
  if (RESERVED_SEGMENTS.has(first) || first === 'v1' && segments[1] === 'tasks') {
    fail('routes.path', `enters the reserved /${first} namespace`);
  }
  return value;
}

function declaredModelMap(models: unknown): Map<string, string> {
  return new Map<string, string>((models as string[]).map((model) => [asciiFold(model), model]));
}

function routeModels(value: unknown, declared: Map<string, string>, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== 'string')) fail(field, 'must be a non-empty array of strings');
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    const canonical = declared.get(asciiFold(entry));
    const folded = asciiFold(entry);
    if (canonical === undefined || seen.has(folded)) fail(field, 'must contain unique declared models');
    seen.add(folded);
    result.push(canonical);
  }
  return result;
}

function normalizeNativeRoutes(value: unknown, meta: Record<string, any>): Record<string, any>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('routes', 'must be an array');
  const declared = declaredModelMap(meta.models);
  const routeShapes = new Set<string>();
  return value.map((raw, index) => {
    const route = pluginRecord(raw);
    const field = `routes[${index}]`;
    if (Object.keys(route).some((key) => !ROUTE_FIELDS.has(key))) fail(field, 'contains an unknown member');
    if (typeof route.method !== 'string' || !ROUTE_METHODS.has(route.method)) fail(`${field}.method`, 'must be canonical uppercase GET, POST, PUT, PATCH, or DELETE');
    const normalized: Record<string, any> = { ...route, path: normalizeNativeRoutePath(route.path) };
    const shape = normalized.path.slice(1).split('/').map((segment: string) =>
      segment.startsWith(':') ? ':' : segment.startsWith('*') ? '*' : segment).join('/');
    const identity = `${route.method} ${shape}`;
    if (routeShapes.has(identity)) fail(field, `duplicates route ${route.method} ${normalized.path}`);
    routeShapes.add(identity);
    if (!['submit', 'query', 'dynamic'].includes(route.type)) fail(`${field}.type`, 'must be submit, query, or dynamic');
    if (typeof route.render !== 'string' || !HOOK_NAME.test(route.render)) fail(`${field}.render`, 'must be a hook name');
    if (route.action !== undefined && (typeof route.action !== 'string' || route.action.trim() !== route.action)) fail(`${field}.action`, 'must not have surrounding whitespace');
    if (route.taskIdParam !== undefined && (typeof route.taskIdParam !== 'string' || !HOOK_NAME.test(route.taskIdParam))) fail(`${field}.taskIdParam`, 'must be a parameter name');
    if (route.retainResult !== undefined && typeof route.retainResult !== 'boolean') fail(`${field}.retainResult`, 'must be boolean');
    if (route.type === 'query') {
      if (route.decode !== undefined || route.action !== undefined || route.retainResult !== undefined || route.models !== undefined) fail(field, 'query routes cannot declare decode, action, retainResult, or models');
    } else {
      if (typeof route.decode !== 'string' || !HOOK_NAME.test(route.decode)) fail(`${field}.decode`, 'is required and must be a hook name');
      if (route.taskIdParam !== undefined) fail(`${field}.taskIdParam`, 'is only allowed on query routes');
      normalized.models = routeModels(route.models, declared, `${field}.models`);
    }
    if (normalized.models !== undefined && route.type === 'query') delete normalized.models;
    return normalized;
  });
}

function normalizeProtocols(value: unknown, meta: Record<string, any>): Record<string, any>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('protocols', 'must be an array');
  const declared = declaredModelMap(meta.models);
  const result: Record<string, any>[] = [];
  const identities = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const claim = typeof raw === 'string' ? { name: raw } : pluginRecord(raw);
    if (!['openai_responses', 'openai_video', 'openai_image'].includes(claim.name)) fail(`protocols[${index}]`, 'has an unsupported protocol');
    if (Object.keys(claim).some((key) => !['name', 'supports', 'models'].includes(key))) fail(`protocols[${index}]`, 'contains an unknown member');
    if (claim.name === 'openai_responses') {
      if (!Array.isArray(claim.supports) || claim.supports.length === 0 || claim.supports.some((mode) => !['stream', 'sync', 'background'].includes(mode)) || new Set(claim.supports).size !== claim.supports.length) {
        fail(`protocols[${index}].supports`, 'must contain unique stream, sync, or background modes');
      }
    } else if (claim.supports !== undefined) fail(`protocols[${index}]`, 'only openai_responses declares supports');
    const models = routeModels(claim.models, declared, `protocols[${index}].models`) ?? meta.models;
    const identity = `${claim.name}:${models.map(asciiFold).sort().join(',')}`;
    if (identities.has(identity)) fail(`protocols[${index}]`, 'duplicates another protocol claim');
    identities.add(identity);
    result.push({ ...claim, models });
  }
  return result;
}

function requireNestedHook(exportTypes: Record<string, string>, path: string): void {
  if (exportTypes[path] !== 'function') fail('exports', `is missing required function ${path}`);
}

function validateProtocolExports(protocols: Record<string, any>[], exportTypes: Record<string, string>): void {
  for (const claim of protocols) {
    const prefix = `protocols.${claim.name}`;
    requireNestedHook(exportTypes, `${prefix}.decodeRequest`);
    if (claim.name === 'openai_responses') {
      if (claim.supports.includes('stream')) requireNestedHook(exportTypes, `${prefix}.renderEvents`);
      if (claim.supports.includes('sync') || claim.supports.includes('background')) requireNestedHook(exportTypes, `${prefix}.renderFinal`);
      const eventUsed = claim.supports.includes('stream');
      const finalUsed = claim.supports.includes('sync') || claim.supports.includes('background');
      if (exportTypes[`${prefix}.renderEvents`] !== undefined && !eventUsed) fail('exports', 'openai_responses.renderEvents is not used by a declared mode');
      if (exportTypes[`${prefix}.renderFinal`] !== undefined && !finalUsed) fail('exports', 'openai_responses.renderFinal is not used by a declared mode');
    } else requireNestedHook(exportTypes, `${prefix}.render`);
  }
}

function runeCount(value: string): number {
  return [...value].length;
}

function canonicalLocale(locale: string): string {
  const [language, ...parts] = locale.split('-');
  return [language.toLowerCase(), ...parts.map((part) => part.length === 4
    ? part[0].toUpperCase() + part.slice(1).toLowerCase()
    : part.length === 2 ? part.toUpperCase() : part.toLowerCase())].join('-');
}

export function normalizeLocalizedText(value: unknown, field: string, maxRunes: number): Record<string, string> {
  let source: unknown = value;
  if (typeof source === 'string') source = { en: source };
  if (source === undefined || source === null) return {};
  const object = pluginRecord(source);
  if (Object.keys(object).length === 0 || Object.keys(object).length > 16) fail(field, 'must contain between 1 and 16 locales');
  const result: Record<string, string> = {};
  for (const [rawLocale, rawText] of Object.entries(object)) {
    if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(rawLocale)) fail(field, 'has an invalid locale');
    const locale = canonicalLocale(rawLocale);
    if (Object.hasOwn(result, locale)) fail(field, 'has duplicate locales after canonicalization');
    if (typeof rawText !== 'string') fail(field, 'values must be strings');
    const text = rawText.trim();
    if (text === '' || /[\u0000-\u001f\u007f-\u009f]/.test(text)) fail(field, 'values must be non-empty and contain no control characters');
    if (runeCount(text) > maxRunes) fail(field, `values must not exceed ${maxRunes} characters`);
    result[locale] = text;
  }
  if (!Object.hasOwn(result, 'en')) fail(field, 'must include English');
  return result;
}

function normalizeWebsite(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') fail('website', 'must be a string');
  const value = raw.trim();
  if (value === '') return '';
  if (/[\s\u0000-\u001f\u007f-\u009f\\]/.test(value)) fail('website', 'must not contain whitespace, control characters, or backslashes');
  let target: URL;
  try { target = new URL(value); } catch { return fail('website', 'must be an absolute HTTPS URL'); }
  if (target.protocol !== 'https:' || target.hostname === '' || target.username !== '' || target.password !== '') {
    fail('website', 'must be an absolute HTTPS URL without credentials');
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!/^[0-9a-f:.]+$/i.test(hostname) || hostname.includes(':')) {
    if (hostname.length > 253 || hostname.split('.').some((label) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) {
      fail('website', 'must have a valid ASCII hostname');
    }
  }
  return value;
}

export function normalizeBaseUrl(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') fail('baseUrl', 'must be a string');
  const value = raw.trim();
  if (value === '') return '';
  if (/[\s\u0000-\u001f\u007f-\u009f?#]/.test(value)) fail('baseUrl', 'must not contain whitespace, control characters, query, or fragment');
  let target: URL;
  try { target = new URL(value); } catch { return fail('baseUrl', 'must be an absolute HTTP(S) URL'); }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.hostname === '' || target.username !== '' || target.password !== '') {
    fail('baseUrl', 'must be absolute HTTP(S) without credentials, query, or fragment');
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (/[^\x00-\x7f]/.test(hostname)) fail('baseUrl', 'host must be ASCII; use punycode');
  const authority = /^[a-z]+:\/\/([^/]+)/i.exec(value)?.[1] ?? '';
  const port = target.port || (/:\d+$/.test(authority) ? authority.match(/:\d+$/)?.[0] ?? '' : '');
  const host = hostname.includes(':') ? `[${hostname}]` : hostname;
  const normalized = `${target.protocol}//${host}${port}${target.pathname.replace(/\/+$/, '')}`;
  if (normalized.length > 191) fail('baseUrl', 'must not exceed 191 characters');
  return normalized;
}

export function normalizeAllowedHost(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '' || /[\s\u0000-\u001f\u007f-\u009f\\/?#@]/.test(raw)) fail('allowedHosts', 'entries must be host or host:port');
  let host = raw;
  let port = '';
  if (raw.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::([^:]+))?$/.exec(raw);
    if (match === null) return fail('allowedHosts', 'entries must be host or host:port');
    host = match[1];
    port = match[2] ?? '';
  } else if (raw.includes(':')) {
    if (isIP(raw) === 6) {
      host = raw;
    } else {
      const split = raw.lastIndexOf(':');
      host = raw.slice(0, split);
      port = raw.slice(split + 1);
    }
  }
  if (host === '' || /[^\x00-\x7f]/.test(host)) fail('allowedHosts', 'hostnames must be ASCII; use punycode');
  if (host.includes(':')) {
    if (isIP(host) !== 6) return fail('allowedHosts', 'IPv6 literals must be valid and bracketed');
    host = `[${host.toLowerCase()}]`;
  } else {
    host = host.toLowerCase();
  }
  if (port !== '') {
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) fail('allowedHosts', 'ports must be between 1 and 65535');
    host += `:${port}`;
  }
  return host;
}

function usageLocalizedText(value: unknown, field: string): Record<string, string> {
  if (value === null || value === undefined) fail(field, 'must be a string or locale object');
  return normalizeLocalizedText(value, field, 256);
}

function validateUsageSchema(value: unknown, field: string): Record<string, any> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) fail(field, 'must be an object');
  const schema: Record<string, any> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (name.trim() === '' || name !== name.trim()) fail(field, 'field names must be non-empty canonical names');
    if (!isPlainObject(raw)) fail(`${field}.${name}`, 'must be an object');
    const item = raw;
    if (Object.keys(item).some((key) => !['type', 'unit', 'unitLabel', 'enum', 'description', 'enumLabels'].includes(key))) {
      fail(`${field}.${name}`, 'contains an unknown member');
    }
    for (const key of ['type', 'unit']) {
      if (Object.hasOwn(item, key) && typeof item[key] !== 'string') fail(`${field}.${name}.${key}`, 'must be a string');
    }
    const type = Object.hasOwn(item, 'type') ? item.type as string : '';
    const unit = Object.hasOwn(item, 'unit') ? item.unit as string : '';
    const normalized: Record<string, any> = {};
    if (type !== '') normalized.type = type;
    if (unit !== '') normalized.unit = unit;
    if (Object.hasOwn(item, 'unitLabel')) normalized.unitLabel = usageLocalizedText(item.unitLabel, `${field}.${name}.unitLabel`);
    if (Object.hasOwn(item, 'description')) normalized.description = usageLocalizedText(item.description, `${field}.${name}.description`);
    if (Object.hasOwn(item, 'enum')) {
      if (!Array.isArray(item.enum) || item.enum.some((entry) => typeof entry !== 'string')) fail(`${field}.${name}.enum`, 'must be an array of strings');
      if (item.enum.length === 0) fail(`${field}.${name}.enum`, 'must contain at least one value');
      if (new Set(item.enum).size !== item.enum.length) fail(`${field}.${name}.enum`, 'values must be unique');
      if (type !== '' || unit !== '') fail(`${field}.${name}`, 'enum cannot be combined with type or unit');
      normalized.enum = [...item.enum];
    }
    if (Object.hasOwn(item, 'enumLabels')) {
      if (!Object.hasOwn(item, 'enum')) fail(`${field}.${name}.enumLabels`, 'requires enum');
      if (!isPlainObject(item.enumLabels)) fail(`${field}.${name}.enumLabels`, 'must be an object');
      const labels: Record<string, Record<string, string>> = {};
      for (const [entry, label] of Object.entries(item.enumLabels)) {
        if (!normalized.enum.includes(entry)) fail(`${field}.${name}.enumLabels`, 'contains an undeclared value');
        Object.defineProperty(labels, entry, {
          value: usageLocalizedText(label, `${field}.${name}.enumLabels.${entry}`),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      if (Object.keys(labels).length > 0) normalized.enumLabels = labels;
    }
    if (Object.hasOwn(item, 'unitLabel') && (type !== 'number' || unit !== 'count' || Object.hasOwn(item, 'enum'))) {
      fail(`${field}.${name}.unitLabel`, 'requires a number field with count unit');
    }
    if (!Object.hasOwn(item, 'enum')) {
      if (type === 'boolean') {
        if (unit !== '') fail(`${field}.${name}`, 'boolean cannot be combined with unit');
      } else {
        if (type !== 'number') fail(`${field}.${name}.type`, 'must be number or boolean');
        if (!['second', 'count', 'token', 'credit'].includes(unit)) fail(`${field}.${name}.unit`, 'must be second, count, token, or credit');
      }
    }
    Object.defineProperty(schema, name, { value: normalized, enumerable: true, configurable: true, writable: true });
  }
  return schema;
}

function normalizeUsageExamples(schema: Record<string, any>, value: unknown, field: string): Record<string, any>[] {
  if (value === undefined) value = [];
  if (!Array.isArray(value)) fail(field, 'must be an array');
  if (value.length > 16) fail(field, 'must not exceed 16 entries');
  const hasTokenUnit = Object.values(schema).some((item) => item.type === 'number' && item.unit === 'token');
  if (value.length === 0) {
    if (hasTokenUnit) fail(field, 'is required when the schema declares a token unit');
    return [];
  }
  if (Object.keys(schema).length === 0) fail(field, 'requires a non-empty usage schema');
  return value.map((raw, index) => {
    const exampleField = `${field}[${index}]`;
    if (!isPlainObject(raw)) fail(exampleField, 'must be an object');
    if (Object.keys(raw).some((key) => key !== 'label' && key !== 'facts')) fail(exampleField, 'contains an unknown member');
    if (typeof raw.label !== 'string') fail(`${exampleField}.label`, 'must be a string');
    const label = raw.label.trim();
    if (label === '') fail(`${exampleField}.label`, 'is required');
    if (runeCount(label) > 48) fail(`${exampleField}.label`, 'must not exceed 48 characters');
    if (!isPlainObject(raw.facts)) fail(`${exampleField}.facts`, 'must be an object');
    const facts = raw.facts;
    for (const key of Object.keys(schema)) {
      if (!Object.hasOwn(facts, key)) fail(`${exampleField}.facts`, `is missing ${key}`);
    }
    for (const [key, fact] of Object.entries(facts)) {
      if (!Object.hasOwn(schema, key)) fail(`${exampleField}.facts`, `contains undeclared field ${key}`);
      const item = schema[key];
      if (Object.hasOwn(item, 'enum')) {
        if (typeof fact !== 'string' || !item.enum.includes(fact)) fail(`${exampleField}.facts.${key}`, 'is not an allowed enum value');
      } else if (item.type === 'boolean') {
        if (typeof fact !== 'boolean') fail(`${exampleField}.facts.${key}`, 'must be a boolean');
      } else {
        if (typeof fact !== 'number' || !Number.isFinite(fact) || fact < 0) fail(`${exampleField}.facts.${key}`, 'must be a finite non-negative number');
        const limit = item.unit === 'count' ? MAX_IMAGE_N : item.unit === 'token' || item.unit === 'credit' ? MAX_QUOTA : 3600;
        if (fact > limit) fail(`${exampleField}.facts.${key}`, 'exceeds the host limit');
      }
    }
    return { label, facts: { ...facts } };
  });
}

function normalizeTransformScope(value: unknown): Record<string, any> {
  if (!isPlainObject(value)) fail('scope', 'must be an object');
  if (Object.keys(value).some((key) => key !== 'models' && key !== 'channelTypes')) fail('scope', 'contains an unknown member');
  const models = Object.hasOwn(value, 'models') ? pluginStringArray(value.models, 'scope.models') : [];
  if (models.length > 100) fail('scope.models', 'must not exceed 100 entries');
  const seenModels = new Set<string>();
  for (const model of models) {
    if (model === '' || model !== model.trim() || runeCount(model) > 128) fail('scope.models', 'must contain canonical names of 1 to 128 characters');
    if (seenModels.has(model)) fail('scope.models', 'contains a duplicate model');
    seenModels.add(model);
  }
  const channelTypes = Object.hasOwn(value, 'channelTypes') ? value.channelTypes : [];
  if (!Array.isArray(channelTypes) || channelTypes.some((type) =>
    typeof type !== 'number' || !Number.isInteger(type) || type <= 0 || type >= 9_223_372_036_854_775_808)) {
    fail('scope.channelTypes', 'must contain positive integers');
  }
  if (channelTypes.length > 64) fail('scope.channelTypes', 'must not exceed 64 entries');
  if (new Set(channelTypes).size !== channelTypes.length) fail('scope.channelTypes', 'must be unique');
  if (models.length === 0 && channelTypes.length === 0) fail('scope', 'must list at least one model or channel type');
  return {
    ...(models.length > 0 ? { models } : {}),
    ...(channelTypes.length > 0 ? { channelTypes: [...channelTypes] } : {}),
  };
}

export function normalizePluginSamples(value: unknown): Record<string, any>[] {
  if (!Array.isArray(value) || value.length > 8) fail('samples', 'must be an array of at most 8 entries');
  const perLanguage = new Map<string, number>();
  return value.map((raw, index) => {
    const field = `samples[${index}]`;
    const sample = pluginRecord(raw);
    if (Object.keys(sample).length === 0) fail(field, 'must be an object');
    if (Object.keys(sample).some((member) => !['name', 'lang', 'format', 'body', 'reply'].includes(member))) fail(field, 'contains an unknown member');
    const name = normalizeLocalizedText(sample.name, `${field}.name`, 64);
    const lang = sample.lang ?? '';
    if (typeof lang !== 'string' || !/^[a-z]{2,3}$/.test(lang)) fail(`${field}.lang`, 'must be a base language code');
    const count = (perLanguage.get(lang) ?? 0) + 1;
    perLanguage.set(lang, count);
    if (count > 3) fail(`${field}.lang`, 'has more than 3 samples');
    if (!['openai', 'openai_responses', 'claude', 'gemini'].includes(sample.format)) fail(`${field}.format`, 'is unsupported');
    if (!isPlainObject(sample.body)) fail(`${field}.body`, 'must be an object');
    if (Buffer.byteLength(JSON.stringify(sample.body)) > 16 * 1024) fail(`${field}.body`, 'must not exceed 16384 bytes');
    validateSampleValue(sample.body, `${field}.body`, false);
    if (Object.hasOwn(sample, 'reply')) {
      if (typeof sample.reply !== 'string' || sample.reply === '' || Buffer.byteLength(sample.reply) > 4 * 1024) fail(`${field}.reply`, 'must be a non-empty string of at most 4096 bytes');
      validateSampleString(sample.reply, `${field}.reply`, false);
    }
    return { ...sample, name };
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateSampleValue(value: unknown, path: string, element: boolean): void {
  if (typeof value === 'string') {
    validateSampleString(value, path, element);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateSampleValue(item, `${path}[${index}]`, true));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [name, item] of Object.entries(value)) {
    if (['inlineData', 'inline_data', 'fileData', 'file_data'].includes(name)) fail(`${path}.${name}`, 'samples must not carry media');
    validateSampleValue(item, `${path}.${name}`, false);
  }
  if (Object.hasOwn(value, 'data') && ['media_type', 'mimeType', 'mime_type'].some((name) => Object.hasOwn(value, name))) fail(`${path}.data`, 'samples must not carry media');
  if (value.type === 'base64') fail(`${path}.type`, 'samples must not carry base64 media');
}

function validateSampleString(value: string, path: string, element: boolean): void {
  const trimmed = value.trim();
  if (/^data:/i.test(trimmed)) fail(path, 'samples must not carry data URLs');
  if ([...trimmed].length >= 100 && /^[A-Za-z0-9+/=_-]+$/.test(trimmed)) fail(path, 'samples must not carry base64 data');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*$/.test(trimmed)) fail(path, 'samples must not be links');
  if (/\[media:\d+\]/.test(value)) fail(path, 'samples must not carry media placeholders');
  if (value.includes('[sample-image]') && (!element || value !== '[sample-image]')) fail(path, 'sample image must be a whole content or parts element');
}

export class UnknownMetaFieldError extends Error {
  constructor(readonly field: string) {
    super(`plugin meta has unknown field ${JSON.stringify(field)}`);
    this.name = 'UnknownMetaFieldError';
  }
}

export function normalizePluginMetadata(raw: unknown, exports: string[], exportTypes: Record<string, string>): Record<string, any> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('plugin meta must be an object');
  const source = pluginRecord(raw);
  for (const field of Object.keys(source)) {
    if (!META_FIELDS.has(field)) throw new UnknownMetaFieldError(field);
  }
  const meta = { ...source };
  if (meta.apiVersion !== 1) fail('apiVersion', 'must be 1');
  if (typeof meta.key !== 'string' || meta.key.length > 30 || !/^[a-z0-9][a-z0-9_-]*$/.test(meta.key)) fail('key', 'must be a canonical plugin id of at most 30 characters');
  if (RESERVED_SEGMENTS.has(meta.key)) fail('key', 'is a reserved path segment');
  if (typeof meta.version !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(meta.version)) fail('version', 'must be semver');
  if (typeof meta.name === 'string') meta.name = meta.name.trim();
  else meta.name_i18n = normalizeLocalizedText(meta.name, 'name', 128), meta.name = meta.name_i18n.en;
  if (typeof meta.name !== 'string' || meta.name.trim() === '') fail('name', 'is required');
  meta.description = normalizeLocalizedText(source.description, 'description', 512);
  if (!isPlainObject(source.author)) fail('author', 'must be an object');
  const author = source.author;
  if (Object.keys(author).some((key) => key !== 'name' && key !== 'url')) fail('author', 'contains an unknown member');
  if (typeof author.name !== 'string' || author.name.trim() === '') fail('author.name', 'is required');
  meta.author = { name: author.name.trim() };
  if (Object.hasOwn(author, 'url')) {
    if (typeof author.url !== 'string') fail('author.url', 'must be a string');
    const url = author.url.trim();
    if (url !== '') {
      let target: URL;
      try { target = new URL(url); } catch { return fail('author.url', 'must be an absolute HTTP(S) URL'); }
      if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.hostname === '') fail('author.url', 'must be an absolute HTTP(S) URL');
      meta.author.url = url;
    }
  }
  meta.icon = typeof source.icon === 'string' ? source.icon.trim() : '';
  if (meta.icon.startsWith('data:') || meta.icon.includes('://') || runeCount(meta.icon) > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(meta.icon)) fail('icon', 'must be a LobeHub icon name or text label');
  meta.website = normalizeWebsite(source.website);
  meta.baseUrl = normalizeBaseUrl(source.baseUrl);
  meta.sortPriority = source.sortPriority ?? 0;
  if (!Number.isInteger(meta.sortPriority) || meta.sortPriority < -2147483648 || meta.sortPriority > 2147483647) fail('sortPriority', 'must be a signed 32-bit integer');
  meta.requiredCapabilities = pluginStringArray(source.requiredCapabilities, 'requiredCapabilities');
  if (new Set(meta.requiredCapabilities).size !== meta.requiredCapabilities.length || meta.requiredCapabilities.some((name: string) => !PLUGIN_CAPABILITIES.includes(name as typeof PLUGIN_CAPABILITIES[number]))) fail('requiredCapabilities', 'contains an unsupported or duplicate capability');
  meta.submitResponseTypes = pluginStringArray(source.submitResponseTypes, 'submitResponseTypes');
  if (meta.requiredCapabilities.includes('submit-sse-delta@1') && !meta.submitResponseTypes.includes('sse')) fail('requiredCapabilities', 'submit-sse-delta@1 requires submitResponseTypes to include sse');
  meta.upstreams = pluginStringArray(source.upstreams, 'upstreams');
  if (new Set(meta.upstreams).size !== meta.upstreams.length || meta.upstreams.some((kind: string) => kind !== 'vendor' && kind !== 'new_api')) fail('upstreams', 'contains an unsupported or duplicate kind');
  const hasTask = exports.includes('buildSubmitRequest');
  const hasProvider = Array.isArray(source.relay) && source.relay.length > 0;
  const hasTransform = TRANSFORM_HOOKS.some((hook) => exports.includes(hook));
  if (!hasTask && !hasProvider && !hasTransform) fail('exports', 'plugin must have a task, provider, or request processing part');
  for (const field of ['configSchema', 'samples', 'optional', 'scope']) {
    if (Object.hasOwn(source, field) && !hasTransform) fail(field, 'belongs to the request processing part');
  }
  if (exports.includes('validateConfig')) {
    if (!hasTransform) fail('exports', 'validateConfig belongs to the request processing part');
    if (exportTypes['validateConfig'] !== 'function') fail('exports', 'validateConfig must be a function');
  }
  if (!hasTask && !hasProvider) {
    for (const field of ['channelConfig', 'keyHint']) if (Object.hasOwn(source, field)) fail(field, 'belongs to a channel');
  }
  if (!hasTask) for (const field of TASK_ONLY_FIELDS) if (Object.hasOwn(source, field)) fail(field, 'belongs to the task part');
  if (hasTask) {
    if (meta.fetchMode !== 'per_task' && meta.fetchMode !== 'batch') fail('fetchMode', 'must be per_task or batch');
    if (!Array.isArray(source.models) || source.models.length === 0) fail('models', 'must contain at least one model');
  }
  meta.models = pluginStringArray(source.models, 'models');
  const foldedModels = new Set<string>();
  for (const model of meta.models) {
    if (model.trim() === '' || model !== model.trim()) fail('models', 'must contain non-empty canonical names');
    const folded = asciiFold(model);
    if (foldedModels.has(folded)) fail('models', 'must be unique case-insensitively');
    foldedModels.add(folded);
  }
  const channelTypes = source.channelTypes ?? [];
  if (!Array.isArray(channelTypes) || channelTypes.some((type) => !Number.isInteger(type) || type <= 0 || type === 60 || type === 61)) fail('channelTypes', 'must contain unique positive legacy channel types other than 60 and 61');
  if (new Set(channelTypes).size !== channelTypes.length) fail('channelTypes', 'must be unique');
  meta.channelTypes = [...channelTypes];
  const allowedHosts = pluginStringArray(source.allowedHosts, 'allowedHosts').map(normalizeAllowedHost);
  if (new Set(allowedHosts).size !== allowedHosts.length) fail('allowedHosts', 'must be unique after normalization');
  meta.allowedHosts = allowedHosts;
  meta.routes = normalizeNativeRoutes(source.routes, meta);
  meta.protocols = normalizeProtocols(source.protocols, meta);
  if (meta.routes.length > 0) {
    if (exportTypes['native'] !== 'object') fail('exports', 'native routes require an exported native object');
    if (exportTypes['native.error'] !== undefined && exportTypes['native.error'] !== 'function') fail('exports', 'native.error must be a function');
    for (const route of meta.routes) {
      requireNestedHook(exportTypes, `native.${route.render}`);
      if (route.decode !== undefined) requireNestedHook(exportTypes, `native.${route.decode}`);
    }
  }
  validateProtocolExports(meta.protocols, exportTypes);
  const rawAuth = source.auth;
  let authType = '';
  if (typeof rawAuth === 'string') authType = rawAuth;
  else if (rawAuth !== undefined && rawAuth !== null) {
    if (!isPlainObject(rawAuth)) fail('auth', 'must be a string or object');
    if (Object.keys(rawAuth).some((key) => key !== 'type')) fail('auth', 'contains an unknown member');
    if (Object.hasOwn(rawAuth, 'type')) {
      if (typeof rawAuth.type !== 'string') fail('auth.type', 'must be a string');
      authType = rawAuth.type;
    }
  }
  const normalizedAuth = authType.trim() === 'vertex_oauth' ? 'oauth2_jwt' : authType.trim();
  if (!['', 'none', 'api_key', 'oauth2_jwt'].includes(normalizedAuth)) fail('auth', 'has an unsupported type');
  meta.auth = { type: normalizedAuth };
  if (Object.hasOwn(source, 'optional') && typeof source.optional !== 'boolean') fail('optional', 'must be a boolean');
  if (Object.hasOwn(source, 'scope')) meta.scope = normalizeTransformScope(source.scope);
  meta.usageSchema = validateUsageSchema(source.usageSchema, 'usageSchema');
  const usageExamples = normalizeUsageExamples(meta.usageSchema, source.usageExamples, 'usageExamples');
  if (usageExamples.length > 0) meta.usageExamples = usageExamples;
  else delete meta.usageExamples;
  const usageProfiles = source.usageProfiles === undefined ? [] : source.usageProfiles;
  if (!Array.isArray(usageProfiles)) fail('usageProfiles', 'must be an array');
  const declaredModels = new Set<string>(meta.models);
  const profiled = new Set<string>();
  meta.usageProfiles = usageProfiles.map((raw, index) => {
    const field = `usageProfiles[${index}]`;
    if (!isPlainObject(raw)) fail(field, 'must be an object');
    if (Object.keys(raw).some((key) => key !== 'models' && key !== 'schema' && key !== 'examples')) fail(field, 'contains an unknown member');
    const models = pluginStringArray(raw.models, `${field}.models`);
    if (models.length === 0) fail(`${field}.models`, 'must not be empty');
    const profileModels = new Set<string>();
    for (const model of models) {
      if (model.trim() === '' || model !== model.trim()) fail(`${field}.models`, 'must contain non-empty canonical names');
      const folded = asciiFold(model);
      if (profileModels.has(folded)) fail(`${field}.models`, 'must be unique case-insensitively');
      if (!declaredModels.has(model) || profiled.has(model)) fail(`${field}.models`, 'contains an undeclared or duplicate model');
      profileModels.add(folded);
      profiled.add(model);
    }
    if (!Object.hasOwn(raw, 'schema')) fail(`${field}.schema`, 'is required');
    const schema = validateUsageSchema(raw.schema, `${field}.schema`);
    const examples = normalizeUsageExamples(schema, raw.examples, `${field}.examples`);
    return { models, schema, ...(examples.length > 0 ? { examples } : {}) };
  });
  for (const field of ['endpoints', 'resolveRequest', 'renderError', 'renderers', 'submitPaths', 'actions']) {
    if (Object.hasOwn(source, field)) fail(field, 'is not supported by plugin API v1');
  }
  const required = hasTask ? ['buildSubmitRequest', 'parseSubmitResponse', 'parseTaskResult', ...(meta.fetchMode === 'batch' ? ['buildBatchQueryRequest', 'parseBatchResult'] : ['buildQueryRequest'])] : [];
  if (meta.submitResponseTypes.includes('sse')) {
    required.push(meta.requiredCapabilities.includes('submit-sse-delta@1')
      ? 'parseSubmitEventDelta'
      : exports.includes('parseSubmitEvent') ? 'parseSubmitEvent' : 'parseSubmitEventDelta');
  }
  for (const hook of required) if (exportTypes[hook] !== 'function') fail('exports', `is missing required function ${hook}`);
  for (const hook of [...TRANSFORM_HOOKS, 'buildBalanceRequest', 'parseBalance', 'listArtifacts', 'buildContentRequest']) {
    if (exports.includes(hook) && exportTypes[hook] !== 'function') fail('exports', `${hook} must be a function`);
  }
  if (exports.includes('buildBalanceRequest') !== exports.includes('parseBalance')) fail('exports', 'buildBalanceRequest and parseBalance must be exported together');
  if (exports.includes('listArtifacts') !== exports.includes('buildContentRequest')) fail('exports', 'listArtifacts and buildContentRequest must be exported together');
  if (Object.hasOwn(source, 'samples')) meta.samples = normalizePluginSamples(source.samples);
  return meta;
}

export function sanitizePluginHookError(message: string): string {
  let result = '';
  for (const character of message) {
    if (result.length >= 512) break;
    const point = character.codePointAt(0) ?? 0;
    result += point < 0x20 || point >= 0x80 && point <= 0x9f ? ' ' : character;
  }
  return result || 'plugin hook failed';
}

export interface PluginCredential {
  type: 'plugin_credential';
  plugin: string;
  data?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  expires_at?: number;
  account_id?: string;
  label?: string;
  needs_login?: boolean;
}

const MIN_CREDENTIAL_EXPIRY = -9_223_372_036_854_775_808n;
const MAX_CREDENTIAL_EXPIRY = 9_223_372_036_854_775_807n;
const CREDENTIAL_ORIGIN = Symbol('pluginCredentialOrigin');
const JSON_VALUE_ORIGIN = Symbol('jsonValueOrigin');
const JSON_NUMBER_PATTERN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_HTML_ESCAPES: Record<string, string> = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026' };

interface JsonValueNode {
  value: unknown;
  raw: string;
  object?: Map<string, JsonValueNode>;
  array?: JsonValueNode[];
}

interface PluginCredentialOrigin {
  data?: JsonValueNode;
  expiresAt?: string;
  expiresAtValue?: number;
}

type InternalPluginCredential = PluginCredential & { [CREDENTIAL_ORIGIN]?: PluginCredentialOrigin };

function skipJsonWhitespace(text: string, cursor: { index: number }): void {
  while (cursor.index < text.length) {
    const character = text[cursor.index];
    if (character !== ' ' && character !== '\t' && character !== '\r' && character !== '\n') break;
    cursor.index += 1;
  }
}

function parseJsonValue(text: string, cursor: { index: number }): JsonValueNode {
  skipJsonWhitespace(text, cursor);
  const start = cursor.index;
  const character = text[cursor.index];
  if (character === '"') {
    cursor.index += 1;
    while (cursor.index < text.length) {
      const current = text[cursor.index];
      if (current === '\\') cursor.index += 2;
      else if (current === '"') {
        cursor.index += 1;
        break;
      } else cursor.index += 1;
    }
    const raw = text.slice(start, cursor.index);
    return { value: JSON.parse(raw), raw };
  }
  if (character === '{') {
    cursor.index += 1;
    const value: Record<string, unknown> = {};
    const object = new Map<string, JsonValueNode>();
    skipJsonWhitespace(text, cursor);
    if (text[cursor.index] === '}') cursor.index += 1;
    else {
      while (cursor.index < text.length) {
        const key = parseJsonValue(text, cursor).value as string;
        skipJsonWhitespace(text, cursor);
        cursor.index += 1;
        const child = parseJsonValue(text, cursor);
        Object.defineProperty(value, key, { value: child.value, enumerable: true, configurable: true, writable: true });
        object.set(key, child);
        skipJsonWhitespace(text, cursor);
        if (text[cursor.index] === '}') {
          cursor.index += 1;
          break;
        }
        cursor.index += 1;
      }
    }
    return { value, raw: text.slice(start, cursor.index), object };
  }
  if (character === '[') {
    cursor.index += 1;
    const value: unknown[] = [];
    const array: JsonValueNode[] = [];
    skipJsonWhitespace(text, cursor);
    if (text[cursor.index] === ']') cursor.index += 1;
    else {
      while (cursor.index < text.length) {
        const child = parseJsonValue(text, cursor);
        value.push(child.value);
        array.push(child);
        skipJsonWhitespace(text, cursor);
        if (text[cursor.index] === ']') {
          cursor.index += 1;
          break;
        }
        cursor.index += 1;
      }
    }
    return { value, raw: text.slice(start, cursor.index), array };
  }
  for (const [literal, value] of [['true', true], ['false', false], ['null', null]] as const) {
    if (text.startsWith(literal, cursor.index)) {
      cursor.index += literal.length;
      return { value, raw: literal };
    }
  }
  JSON_NUMBER_PATTERN.lastIndex = cursor.index;
  const match = JSON_NUMBER_PATTERN.exec(text);
  if (match === null) throw new TypeError('invalid JSON value');
  cursor.index = JSON_NUMBER_PATTERN.lastIndex;
  const raw = match[0];
  return { value: Number(raw), raw };
}

function parseJsonDocument(text: string): JsonValueNode {
  const cursor = { index: 0 };
  const node = parseJsonValue(text, cursor);
  skipJsonWhitespace(text, cursor);
  if (cursor.index !== text.length) throw new TypeError('invalid JSON value');
  return node;
}

function parseCredentialExpiry(raw: string): { value: number; text: string } | null {
  if (!/^-?(?:0|[1-9]\d*)$/.test(raw) || raw.length > 20) return null;
  const integer = BigInt(raw);
  if (integer < MIN_CREDENTIAL_EXPIRY || integer > MAX_CREDENTIAL_EXPIRY) return null;
  return { value: Number(integer), text: integer.toString() };
}

function credentialMember(node: JsonValueNode, name: string): JsonValueNode | undefined {
  const folded = name.toLowerCase();
  let found: JsonValueNode | undefined;
  for (const [key, value] of node.object ?? []) {
    if (key.toLowerCase() === folded) found = value;
  }
  return found;
}

export function parsePluginCredential(line: string): PluginCredential | null {
  const text = line.trim();
  if (!text.startsWith('{') || !text.includes('plugin_credential')) return null;
  let node: JsonValueNode;
  try {
    JSON.parse(text);
    node = parseJsonDocument(text);
  } catch {
    return null;
  }
  if (!isPlainObject(node.value)) return null;
  const typeNode = credentialMember(node, 'type');
  const pluginNode = credentialMember(node, 'plugin');
  if (typeNode?.value !== 'plugin_credential' || typeof pluginNode?.value !== 'string' || pluginNode.value === '') return null;
  const credential: PluginCredential = { type: 'plugin_credential', plugin: pluginNode.value };
  const origin: PluginCredentialOrigin = {};
  const dataNode = credentialMember(node, 'data');
  if (dataNode !== undefined) {
    credential.data = dataNode.value;
    origin.data = dataNode;
    if (dataNode.value !== null && typeof dataNode.value === 'object') {
      Object.defineProperty(dataNode.value, JSON_VALUE_ORIGIN, { value: dataNode, enumerable: false });
    }
  }
  const headers = credentialStringMap(credentialMember(node, 'headers')?.value);
  const query = credentialStringMap(credentialMember(node, 'query')?.value);
  if (headers === null || query === null) return null;
  if (headers !== undefined) credential.headers = headers;
  if (query !== undefined) credential.query = query;
  const expiresNode = credentialMember(node, 'expires_at');
  if (expiresNode?.value !== undefined && expiresNode.value !== null) {
    const expiry = parseCredentialExpiry(expiresNode.raw);
    if (expiry === null) return null;
    credential.expires_at = expiry.value;
    origin.expiresAt = expiry.text;
    origin.expiresAtValue = expiry.value;
  }
  for (const field of ['account_id', 'label'] as const) {
    const entry = credentialMember(node, field)?.value;
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== 'string') return null;
    credential[field] = entry;
  }
  const needsLogin = credentialMember(node, 'needs_login')?.value;
  if (needsLogin !== undefined && needsLogin !== null) {
    if (typeof needsLogin !== 'boolean') return null;
    credential.needs_login = needsLogin;
  }
  if (origin.data !== undefined || origin.expiresAt !== undefined) {
    Object.defineProperty(credential, CREDENTIAL_ORIGIN, { value: origin, enumerable: true, configurable: true });
  }
  return credential;
}

function credentialStringMap(value: unknown): Record<string, string> | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const result = Object.create(null) as Record<string, string>;
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== null && typeof entry !== 'string') return null;
    result[key] = entry ?? '';
  }
  return result;
}

function unchangedJsonValue(node: JsonValueNode, value: unknown): boolean {
  if (node.object !== undefined) {
    if (!isPlainObject(value) || Object.keys(value).length !== node.object.size) return false;
    for (const [key, child] of node.object) {
      if (!Object.hasOwn(value, key) || !unchangedJsonValue(child, value[key])) return false;
    }
    return true;
  }
  if (node.array !== undefined) {
    if (!Array.isArray(value) || value.length !== node.array.length) return false;
    for (let index = 0; index < node.array.length; index++) {
      if (!unchangedJsonValue(node.array[index], value[index])) return false;
    }
    return true;
  }
  return Object.is(node.value, value);
}

function compactJson(raw: string): string {
  let result = '';
  let inString = false;
  let escaped = false;
  for (const character of raw) {
    if (inString) {
      if (escaped) {
        result += character;
        escaped = false;
      } else if (character === '\\') {
        result += character;
        escaped = true;
      } else if (character === '"') {
        inString = false;
        result += character;
      } else result += JSON_HTML_ESCAPES[character] ?? character;
    } else if (character === '"') {
      inString = true;
      result += character;
    } else if (character !== ' ' && character !== '\t' && character !== '\r' && character !== '\n') result += character;
  }
  return result;
}

function normalizedJsonString(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] + value[index + 1];
        index += 1;
      } else result += '\ufffd';
    } else if (code >= 0xdc00 && code <= 0xdfff) result += '\ufffd';
    else result += value[index];
  }
  return result;
}

function quoteJsonString(value: string): string {
  return (JSON.stringify(normalizedJsonString(value)) as string).replace(/[<>&\u2028\u2029]/g, (character) =>
    JSON_HTML_ESCAPES[character] ?? (character === '\u2028' ? '\\u2028' : '\\u2029'));
}

function jsonValueOrigin(value: unknown): JsonValueNode | undefined {
  return value !== null && typeof value === 'object'
    ? (value as { [JSON_VALUE_ORIGIN]?: JsonValueNode })[JSON_VALUE_ORIGIN]
    : undefined;
}

function preservedJsonText(value: unknown, node: JsonValueNode | undefined): string | undefined {
  return node !== undefined && unchangedJsonValue(node, value) ? compactJson(node.raw) : undefined;
}

function canonicalJson(value: unknown, ancestors = new WeakSet<object>()): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return quoteJsonString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('json: unsupported value');
    if (Object.is(value, -0)) return '-0';
    return JSON.stringify(value) as string;
  }
  if (typeof value !== 'object') throw new TypeError('json: unsupported value');
  const preserved = preservedJsonText(value, jsonValueOrigin(value));
  if (preserved !== undefined) return preserved;
  if (ancestors.has(value)) throw new TypeError('json: unsupported cyclic value');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${Array.from(value, (item) => item === undefined ? 'null' : canonicalJson(item, ancestors)).join(',')}]`;
    }
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).sort((left, right) =>
      Buffer.compare(Buffer.from(normalizedJsonString(left)), Buffer.from(normalizedJsonString(right))));
    return `{${keys.map((key) => `${quoteJsonString(key)}:${canonicalJson(object[key], ancestors)}`).join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

function credentialExpiryText(credential: PluginCredential, origin: PluginCredentialOrigin | undefined): string {
  const expiry = credential.expires_at ?? 0;
  if (origin?.expiresAt !== undefined && Object.is(expiry, origin.expiresAtValue)) return origin.expiresAt;
  if (typeof expiry !== 'number' || !Number.isInteger(expiry)) throw new Error('plugin credential expires_at must be an integer');
  const integer = BigInt(expiry);
  if (integer < MIN_CREDENTIAL_EXPIRY || integer > MAX_CREDENTIAL_EXPIRY) throw new Error('plugin credential expires_at is outside int64');
  return integer.toString();
}

export function serializePluginCredential(credential: PluginCredential): string {
  const origin = (credential as InternalPluginCredential)[CREDENTIAL_ORIGIN];
  const data = credential.data === undefined ? null : credential.data;
  const dataText = preservedJsonText(data, origin?.data) ?? preservedJsonText(data, jsonValueOrigin(data)) ?? canonicalJson(data);
  const line = `{"type":"plugin_credential","plugin":${quoteJsonString(credential.plugin)},"data":${dataText},` +
    `"headers":${canonicalJson(credential.headers ?? {})},"query":${canonicalJson(credential.query ?? {})},` +
    `"expires_at":${credentialExpiryText(credential, origin)},"account_id":${quoteJsonString(credential.account_id ?? '')},` +
    `"label":${quoteJsonString(credential.label ?? '')},"needs_login":${credential.needs_login === true ? 'true' : 'false'}}`;
  if (Buffer.byteLength(line) > MAX_PLUGIN_CREDENTIAL_BYTES) throw new Error('plugin credential line exceeds 64 KiB');
  return line;
}

export function pluginCredentialKeyLines(key: string, isMultiKey: boolean): string[] {
  if (key.trim() === '') return [];
  return isMultiKey ? key.replace(/^\n+|\n+$/g, '').split('\n') : [key];
}

export function locatePluginCredentialLine(lines: string[], keyIndex: number, used: string, credential: PluginCredential): number {
  if (keyIndex >= 0 && keyIndex < lines.length) {
    if (lines[keyIndex] === used) return keyIndex;
    const stored = parsePluginCredential(lines[keyIndex]);
    if (stored !== null && stored.plugin === credential.plugin &&
      ((stored.account_id ?? '') === '' || (credential.account_id ?? '') === '' || stored.account_id === credential.account_id)) return keyIndex;
  }
  return lines.indexOf(used);
}
