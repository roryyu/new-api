/**
 * The outbound
 * HTTP client for user-controlled URLs, with the fetch_setting policy applied
 * at request time and again at dial time.
 *
 * Node has no dialer hook, so the original implementation's `protectedFetchDialer.DialContext` becomes
 * a pre-resolution step whose validated candidates are handed to
 * `http.request` as a custom `lookup`: the socket connects only to addresses
 * that passed the policy, which is the guarantee the original implementation dialer gives. The
 * RoundTrip-level check is `SsrfProtection.validateUrl`, including the original implementation's own
 * DNS pass.
 *
 * Not ported, because both default to what is implemented here:
 * - Worker relay (`system_setting.EnableWorker`, `WorkerUrl`/`WorkerValidKey`):
 * unset, where the direct path is the default too.
 * - Environment-proxy transports: the original implementation routes those through RoundTrip validation
 *   only; without a proxy the Node path is the stricter direct dial.
 */

import { type LookupAddress } from 'node:dns';
import { lookup as dnsLookupAll } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';

import { loadEnv } from '../config/env';
import { logText } from '../common/log-text';
import {
  newSsrfProtectionFromFetchSetting,
  parseRequestUrl,
  type ParsedRequestUrl,
  type SsrfProtection,
} from '../common/ssrf-protection';
import { sysLog } from '../common/sys-log';
import { maskSensitiveInfo } from '../relaykit/kit/mask';
import { parseIp } from '../relaykit/kit/net-ip';
import { getFetchSetting } from '../setting/system-setting/fetch-setting';

const env = loadEnv();

/** `net.Dialer{Timeout: 30 * time.Second}` of the protected transport. */
const CONNECT_TIMEOUT_MS = 30_000;

/** The statuses the original implementation's `http.Client` follows; 303 keeps the GET method we use. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `currentFetchProtection` — nil when `enable_ssrf_protection` is off. */
function currentProtection(): SsrfProtection | null {
  const setting = getFetchSetting();
  if (!setting.enableSsrfProtection) return null;
  return newSsrfProtectionFromFetchSetting({
    allowPrivateIp: setting.allowPrivateIp,
    domainFilterMode: setting.domainFilterMode,
    ipFilterMode: setting.ipFilterMode,
    domainList: setting.domainList,
    ipList: setting.ipList,
    allowedPorts: setting.allowedPorts,
    applyIpFilterForDomain: setting.applyIpFilterForDomain,
  });
}

/** `ValidateSSRFProtectedFetchURL` — no-op while the protection is disabled. */
export async function validateSsrfProtectedFetchUrl(urlStr: string): Promise<void> {
  const protection = currentProtection();
  if (protection === null) return;
  await protection.validateUrl(urlStr);
}

interface RequestDeadline {
  timer: NodeJS.Timeout | null;
  target: { destroy: (error?: Error) => void } | null;
  fired: boolean;
}

/**
 * The lookup the original implementation's protected dialer installs when `apply_ip_filter_for_domain`
 * resolves and validates every candidate address before connecting. IP
 * literals and unfiltered domains dial through Node's default resolution, as
 * `protectedFetchDialer.DialContext` does.
 */
async function dialLookup(
  protection: SsrfProtection,
  parsed: ParsedRequestUrl,
): Promise<LookupFunction | undefined> {
  if (parseIp(parsed.hostname) !== null || !protection.applyIpFilterForDomain) return undefined;

  let records: LookupAddress[];
  try {
    records = await dnsLookupAll(parsed.hostname, { all: true });
  } catch (error) {
    throw new Error(`DNS resolution failed for ${parsed.hostname}: ${errorMessage(error)}`);
  }

  const candidates: LookupAddress[] = [];
  for (const record of records) {
    protection.validateResolvedIp(parsed.hostname, record.address);
    candidates.push(record);
  }
  if (candidates.length === 0) {
    throw new Error(`DNS resolution for ${parsed.hostname} returned no usable IP addresses`);
  }

  return (_hostname, options, callback) => {
    if (typeof options !== 'number' && options.all === true) {
      callback(null, candidates);
      return;
    }
    const first = candidates[0];
    callback(null, first.address, first.family);
  };
}

async function rawGet(
  urlStr: string,
  protection: SsrfProtection | null,
  deadline: RequestDeadline | null,
): Promise<IncomingMessage> {
  const parsed = parseRequestUrl(urlStr);
  if (parsed.hostname === '') throw new Error('invalid host');
  if (protection !== null) await protection.validateUrl(urlStr);
  const lookup = protection === null ? undefined : await dialLookup(protection, parsed);

  return new Promise<IncomingMessage>((resolve, reject) => {
    const transport = parsed.isHttps ? httpsRequest : httpRequest;
    const req = transport(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathWithQuery,
        method: 'GET',
        lookup,
        ...(parsed.isHttps ? { rejectUnauthorized: !env.security.tlsInsecureSkipVerify } : {}),
      },
      (response) => {
        clearTimeout(connectTimer);
        if (deadline !== null) deadline.target = response;
        resolve(response);
      },
    );
    // The original implementation bounds the TCP dial at 30s and leaves the header wait open; this timer
    // covers dial plus handshake, which Node does not expose separately.
    const connectTimer = setTimeout(() => {
      req.destroy(new Error(`dial ${parsed.hostname} timed out`));
    }, CONNECT_TIMEOUT_MS);
    req.once('error', (error) => {
      clearTimeout(connectTimer);
      reject(error);
    });
    if (deadline !== null) deadline.target = req;
    req.end();
  });
}

/** `GetSSRFProtectedHTTPClient().Get` with the client's redirect checks. */
async function protectedGet(urlStr: string, protection: SsrfProtection | null): Promise<IncomingMessage> {
  let deadline: RequestDeadline | null = null;
  if (env.relay.timeout > 0) {
    const armed: RequestDeadline = { timer: null, target: null, fired: false };
    armed.timer = setTimeout(() => {
      armed.fired = true;
      armed.target?.destroy(new Error('request timed out'));
    }, env.relay.timeout * 1000);
    deadline = armed;
  }
  const stop = () => {
    if (deadline !== null) clearTimeout(deadline.timer ?? undefined);
  };

  let current = urlStr;
  let followed = 0;
  for (;;) {
    if (deadline?.fired) {
      stop();
      throw new Error('request timed out');
    }
    let response: IncomingMessage;
    try {
      response = await rawGet(current, protection, deadline);
    } catch (error) {
      stop();
      throw error;
    }
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (!REDIRECT_STATUSES.has(status) || typeof location !== 'string' || location === '') {
      if (deadline !== null) {
        deadline.target = response;
        response.once('end', stop);
        response.once('close', stop);
      }
      return response;
    }

    // The redirected-away body is discarded, as the original implementation's client closes it.
    response.on('error', () => undefined);
    response.resume();

    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch (error) {
      stop();
      throw error;
    }
    try {
      await validateSsrfProtectedFetchUrl(next);
    } catch (error) {
      stop();
      throw new Error(`redirect to ${next} blocked: ${errorMessage(error)}`);
    }
    followed += 1;
    if (followed >= 10) {
      stop();
      throw new Error('stopped after 10 redirects');
    }
    current = next;
  }
}

/** `DoDownloadRequest` — the direct (non-worker) path the original implementation takes by default. */
export async function doDownloadRequest(originUrl: string, ...reason: string[]): Promise<IncomingMessage> {
  try {
    await validateSsrfProtectedFetchUrl(originUrl);
  } catch (error) {
    throw new Error(`request reject: ${errorMessage(error)}`);
  }
  sysLog(logText('downloading from origin: %s, reason: %s', maskSensitiveInfo(originUrl), reason.join(', ')));
  return protectedGet(originUrl, currentProtection());
}
