/**
 * Request-scoped cleanup, the Node shape of `common.CleanupBodyStorage` and
 * `service.CleanupFileSources` (both invoked by `middleware.BodyStorageCleanup`
 * when a request ends). Express has no gin context, so the state lives in
 * WeakMaps keyed by the request object.
 */

/** Anything with `close` may be attached to a request for end-of-request cleanup. */
export interface RequestCloseable {
  close(): void;
}

const bodyStorageOf = new WeakMap<object, RequestCloseable>();
const cleanupHooksOf = new WeakMap<object, Array<() => void>>();
const valuesOf = new WeakMap<object, Map<string, unknown>>();

/** `c.Set(common.KeyBodyStorage, storage)`. */
export function storeBodyStorage(req: object, storage: RequestCloseable): void {
  bodyStorageOf.set(req, storage);
}

/** `c.Get(common.KeyBodyStorage)`. */
export function getBodyStorage(req: object): RequestCloseable | undefined {
  return bodyStorageOf.get(req);
}

/** `common.CleanupBodyStorage` — closes the request's body storage exactly once. */
export function cleanupBodyStorage(req: object): void {
  const storage = bodyStorageOf.get(req);
  if (storage !== undefined) {
    bodyStorageOf.delete(req);
    storage.close();
  }
}

/**
 * Register work that runs once when the request ends. Callers that have no
 * context key of their own use this to drop whatever they loaded; the middleware
 * invokes every hook on response close, the way the deferred `BodyStorageCleanup`
 * does.
 */
export function registerRequestCleanup(req: object, hook: () => void): void {
  const hooks = cleanupHooksOf.get(req);
  if (hooks === undefined) cleanupHooksOf.set(req, [hook]);
  else hooks.push(hook);
}

/** Run and drop the request's registered cleanup hooks. */
export function runRequestCleanup(req: object): void {
  const hooks = cleanupHooksOf.get(req);
  if (hooks === undefined) return;
  cleanupHooksOf.delete(req);
  for (const hook of hooks) hook();
}

/** `c.Set(key, value)` — a request-scoped value that is not a cleanup hook. */
export function setRequestValue(req: object, key: string, value: unknown): void {
  let values = valuesOf.get(req);
  if (values === undefined) {
    values = new Map<string, unknown>();
    valuesOf.set(req, values);
  }
  values.set(key, value);
}

/**
 * `cached, exists := c.Get(key)` — `undefined` means the key was never set, which
 * is what `c.Set(key, nil)` becomes once a caller has cleared a value.
 */
export function getRequestValue<T>(req: object, key: string): T | undefined {
  const values = valuesOf.get(req);
  if (values === undefined || !values.has(key)) return undefined;
  return values.get(key) as T | undefined;
}
