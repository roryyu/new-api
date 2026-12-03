/**
 * The environment surface of the gateway: `InitEnv` and the per-setting
 * `GetEnvOrDefault*` call sites.
 *
 * Every default here matches the original implementation binary, because the same `docker-compose`
 * and Kubernetes manifests are expected to start either implementation. Values
 * the gateway reads with `os.LookupEnv` (so "set to false" differs from
 * "unset") are exposed as `undefined` rather than a default.
 */

import { hostname } from 'node:os';
import { envBool, envInt, envIsSet, envList, envString } from './env-helpers';
import { sysError } from '../common/sys-log';
import { logText } from '../common/log-text';
import { normalizeOrigin } from '../common/normalize-origin';
import { cryptoSecret } from '../common/crypto';
import { sessionSecret } from '../common/session-secret';

/** `common.Version` is injected at build time; `VERSION` overrides it. */
export const VERSION = envString('VERSION', 'v0.0.0');

export interface ServerEnv {
  server: {
    port: number;
    host: string;
    /** `SHUTDOWN_TIMEOUT_SECONDS`: grace given to in-flight SSE before closing. */
    shutdownTimeoutSeconds: number;
    debug: boolean;
    enablePprof: boolean;
    /** `NODE_TYPE=slave` skips migrations and master-only tasks. */
    isMasterNode: boolean;
    nodeName: string;
    /** `TRUSTED_PROXIES` verbatim: `http-trusted-proxies.ts` reads it blank, `none`, or a list. */
    trustedProxies: string;
    frontendBaseUrl: string;
    /**
     * Where the frontend build is read from. The original carries `web/dist` inside the
     * binary; this port reads the same directory from
     * disk, and `FRONTEND_PATH` relocates it for a deployment without the tree.
     */
    frontendPath: string;
    /** `LOG_DIR`, else `--log-dir`, default `./logs`. */
    logDir: string;
  };
  database: {
    /** Empty means SQLite, as in the original implementation gateway. */
    sqlDsn: string;
    /** Empty means the primary database; the only place ClickHouse is allowed. */
    logSqlDsn: string;
    sqlitePath: string;
    sqlMaxIdleConns: number;
    sqlMaxOpenConns: number;
    sqlMaxLifetime: number;
    sqlSlowThresholdMs: number;
    skip64bitQuotaSchemaCheck: boolean;
    logSqlClickhouseTtlDays: number;
    passwordLoginEncryptionEnabled: boolean;
  };
  cache: {
    redisConnString: string;
    redisPoolSize: number;
    /** `SYNC_FREQUENCY` is the heartbeat: options reload, channel cache, authz policy, Redis TTL. */
    syncFrequency: number;
    memoryCacheEnabled: boolean;
    batchUpdateEnabled: boolean;
    batchUpdateInterval: number;
    pollingInterval: number;
    subscriptionPlanCacheTtl: number;
    subscriptionPlanCacheCap: number;
    subscriptionPlanInfoCacheTtl: number;
    subscriptionPlanInfoCacheCap: number;
  };
  security: {
    sessionSecret: string;
    /** Falls back to `sessionSecret` when unset, exactly as the original implementation does. */
    cryptoSecret: string;
    /**
     * `ACCOUNT_PASSWORD_HASH_ALGORITHM` verbatim, including the original implementation's empty default.
     * The hashing layer owns the switch: empty
     * or `argon2id` selects argon2id, `bcrypt` selects bcrypt, and any other
     * value makes password hashing fail rather than fall back.
     */
    accountPasswordHashAlgorithm: string;
    sessionCookieSecure: boolean;
    sessionCookieTrustedUrl: string[];
    userSessionActiveLimit: number;
    userSessionIssuanceLimit: number;
    userSessionIssuanceWindowSeconds: number;
    userSessionRevokedRetentionDays: number;
    userSessionHourlyAlertThreshold: number;
    tlsInsecureSkipVerify: boolean;
  };
  relay: {
    timeout: number;
    idleConnTimeout: number;
    http2PingIdleTimeout: number;
    http2PingTimeout: number;
    responseHeaderTimeout: number;
    maxIdleConns: number;
    maxIdleConnsPerHost: number;
    streamingTimeout: number;
    geminiSafetySetting: string;
    cohereSafetySetting: string;
    azureDefaultApiVersion: string;
    maxFileDownloadMb: number;
    streamScannerMaxBufferMb: number;
    maxRequestBodyMb: number;
    anonymousRequestBodyLimitKb: number;
    imageReencodeConcurrency: number;
    aliAnthropicMessagesModels: string[];
    forceStreamOption: boolean;
    countToken: boolean;
    getMediaToken: boolean;
    getMediaTokenNotStream: boolean;
    difyDebug: boolean;
  };
  rateLimit: {
    globalApiEnable: boolean;
    globalApi: number;
    globalApiDuration: number;
    globalWebEnable: boolean;
    globalWeb: number;
    globalWebDuration: number;
    /** Off by default, unlike the other buckets. */
    globalStaticEnable: boolean;
    globalStatic: number;
    globalStaticDuration: number;
    criticalEnable: boolean;
    critical: number;
    criticalDuration: number;
    searchEnable: boolean;
    search: number;
    searchDuration: number;
  };
  quota: {
    notifyLimitCount: number;
    notificationLimitDurationMinute: number;
    generateDefaultToken: boolean;
    errorLogEnabled: boolean;
  };
  tasks: {
    updateTask: boolean;
    taskPluginEnabled: boolean;
    pluginMemoryLimitMb: number;
    taskQueryLimit: number;
    taskTimeoutMinutes: number;
    taskPollMaxFailures: number;
    taskPluginProtocolTimeoutSeconds: number;
    taskPluginProtocolTickMilliseconds: number;
    taskPluginProtocolTickJitterMilliseconds: number;
    taskPluginProtocolHeartbeatSeconds: number;
    taskPricePatch: string[];
    channelUpdateFrequency: number;
    channelUpstreamModelUpdateTaskEnabled: boolean;
    channelUpstreamModelUpdateTaskIntervalMinutes: number;
    channelUpstreamModelUpdateMinCheckIntervalSeconds: number;
    channelTestFrequency: number | undefined;
    channelTestEnabled: boolean | undefined;
    taskArtifactStoreMode: string;
    taskArtifactStoreS3: {
      endpoint: string;
      bucket: string;
      region: string;
      accessKey: string;
      secretKey: string;
      prefix: string;
      presignTtl: number;
    };
    taskArtifactInvalidRateLimitPerMinute: number;
    taskArtifactGlobalConcurrency: number;
    taskArtifactIpConcurrency: number;
    taskArtifactObjectConcurrency: number;
  };
  sync: {
    upstreamBase: string;
    /** The original implementation uses 10 in one path and 15 in another; both are kept distinct. */
    httpTimeoutSeconds: number;
    httpTimeoutSecondsForFetch: number;
    httpRetry: number;
    httpMaxMb: number;
    trustedRedirectDomains: string[];
    linuxDoTokenEndpoint: string;
    linuxDoUserEndpoint: string;
  };
  smtp: {
    /** Dual names: the new spelling wins, the legacy one still works. */
    startTlsEnable: boolean;
    insecureSkipVerify: boolean;
  };
  observability: {
    pyroscopeUrl: string;
    pyroscopeAppName: string;
    pyroscopeBasicAuthUser: string;
    pyroscopeBasicAuthPassword: string;
    pyroscopeMutexRate: number;
    pyroscopeBlockRate: number;
    hostname: string;
    umamiWebsiteId: string;
    umamiScriptUrl: string;
    googleAnalyticsId: string;
  };
  /** `DEFAULT_LANGUAGE` drives both API text and server log lines. */
  defaultLanguage: string;
}

/** `--port` and `--log-dir` are CLI flags; `PORT`/`LOG_DIR` win when both are present. */
function cliFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  const inline = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return inline?.slice(`--${name}=`.length);
}

/**
 * `common.InitSessionCookieSettings` — the pair of variables that decides
 * whether the session cookie travels only over TLS and which origins the
 * refresh and logout endpoints accept.
 *
 * The original implementation answers a wrong combination with a startup failure rather than a default,
 * because the choice determines which cross-origin requests may renew a session
 * cookie. The rules it enforces are reproduced exactly: a non-secure mode may
 * not name any trusted URL, a secure mode must name at least one, every entry
 * must normalize to an `https` origin, and an empty entry (a stray comma) is
 * refused instead of skipped.
 */
function initSessionCookieSettings(): { secure: boolean; trustedUrl: string[] } {
  const secureRaw = (process.env['SESSION_COOKIE_SECURE'] ?? '').trim();
  const secure = secureRaw.toLowerCase();
  const trustedUrlsRaw = (process.env['SESSION_COOKIE_TRUSTED_URL'] ?? '').trim();

  if (secureRaw === '' || secure === 'false') {
    if (trustedUrlsRaw !== '') {
      throw new Error('SESSION_COOKIE_TRUSTED_URL requires SESSION_COOKIE_SECURE=true');
    }
    return { secure: false, trustedUrl: [] };
  }
  if (secure !== 'true') throw new Error('SESSION_COOKIE_SECURE must be true or false');
  if (trustedUrlsRaw === '') throw new Error('SESSION_COOKIE_SECURE=true requires SESSION_COOKIE_TRUSTED_URL');

  const trustedUrl: string[] = [];
  for (const entry of trustedUrlsRaw.split(',')) {
    const url = entry.trim();
    if (url === '') throw new Error('SESSION_COOKIE_TRUSTED_URL contains an empty URL');
    let origin: string;
    try {
      origin = normalizeOrigin(url);
    } catch (error) {
      throw new Error(`invalid SESSION_COOKIE_TRUSTED_URL: ${(error as Error).message}`);
    }
    if (!origin.startsWith('https://')) {
      throw new Error('SESSION_COOKIE_TRUSTED_URL must contain only https URLs with hosts');
    }
    trustedUrl.push(origin);
  }
  return { secure: true, trustedUrl };
}

/** `common.DefaultUserSession*`. */
const USER_SESSION_DEFAULTS = {
  activeLimit: 50,
  issuanceLimit: 100,
  issuanceWindowSeconds: 24 * 60 * 60,
  revokedRetentionDays: 7,
  hourlyAlertThreshold: 5000,
};

const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * `common.initUserSessionSettings`.
 *
 * Both adjustments are load-bearing, so they are ported rather than left to the
 * caller:
 *
 * - A limit of `0` or less is not "unlimited" but a misconfiguration: every
 * session would be refused and no issued session would ever be cleaned up. The original implementation
 *   reports the variable by name and falls back to the default; the port does the
 *   same, because a console that cannot renew a session is otherwise silent.
 * - The issuance window may never exceed the revoked-row retention, because the
 *   count of sessions created in the window is read from rows that retention is
 *   free to delete. A longer window would then under-count, and the cap it is
 *   supposed to enforce would be a number nobody can reach.
 */
function initUserSessionSettings(): {
  activeLimit: number;
  issuanceLimit: number;
  issuanceWindowSeconds: number;
  revokedRetentionDays: number;
  hourlyAlertThreshold: number;
} {
  const positive = (name: string, fallback: number): number => {
    const value = envInt(name, fallback);
    if (value <= 0) {
      sysError(logText('%s must be positive, using default value: %d', name, fallback));
      return fallback;
    }
    return value;
  };

  const activeLimit = positive('USER_SESSION_ACTIVE_LIMIT', USER_SESSION_DEFAULTS.activeLimit);
  const issuanceLimit = positive('USER_SESSION_ISSUANCE_LIMIT', USER_SESSION_DEFAULTS.issuanceLimit);
  const issuanceWindowSeconds = positive(
    'USER_SESSION_ISSUANCE_WINDOW_SECONDS',
    USER_SESSION_DEFAULTS.issuanceWindowSeconds,
  );
  let revokedRetentionDays = positive(
    'USER_SESSION_REVOKED_RETENTION_DAYS',
    USER_SESSION_DEFAULTS.revokedRetentionDays,
  );
  const hourlyAlertThreshold = positive(
    'USER_SESSION_HOURLY_ALERT_THRESHOLD',
    USER_SESSION_DEFAULTS.hourlyAlertThreshold,
  );

  // The original implementation guards the multiplication against int64 overflow; a Number loses integer
  // precision past 2^53 long before that, and the same refusal keeps the derived
  // retention seconds exact.
  if (revokedRetentionDays > Number.MAX_SAFE_INTEGER / SECONDS_PER_DAY) {
    sysError(
      logText(
        'USER_SESSION_REVOKED_RETENTION_DAYS is too large, using default value: %d',
        USER_SESSION_DEFAULTS.revokedRetentionDays,
      ),
    );
    revokedRetentionDays = USER_SESSION_DEFAULTS.revokedRetentionDays;
  }
  const retentionSeconds = revokedRetentionDays * SECONDS_PER_DAY;
  let effectiveWindow = issuanceWindowSeconds;
  if (effectiveWindow > retentionSeconds) {
    const configuredWindow = effectiveWindow;
    effectiveWindow = retentionSeconds;
    sysError(
      logText(
        'USER_SESSION_ISSUANCE_WINDOW_SECONDS exceeds revoked retention; configured_window_seconds=%d revoked_retention_seconds=%d effective_window_seconds=%d',
        configuredWindow,
        retentionSeconds,
        effectiveWindow,
      ),
    );
  }

  return { activeLimit, issuanceLimit, issuanceWindowSeconds: effectiveWindow, revokedRetentionDays, hourlyAlertThreshold };
}

export function loadEnv(): ServerEnv {
  const sessionSecretRaw = envString('SESSION_SECRET', '');
  if (sessionSecretRaw === 'random_string') {
    // The original implementation refuses to start with the documented placeholder: a secret everyone
    // knows makes every session cookie forgeable. `common.InitEnv` prints the
    // warning through the standard logger and answers `log.Fatal`, so the port
    // reports both texts and lets its caller stop the process.
    sysError(
      logText(
        "WARNING: SESSION_SECRET is set to the default value 'random_string', please change it to a random string.",
      ),
    );
    throw new Error(logText('Please set SESSION_SECRET to a random string.'));
  }
  // An unset variable leaves the value `common.SessionSecret` generated at
  // package initialization, which is one secret per process. `common.InitEnv`
  // writes the environment into that package variable, so the holder is the
  // process state and this function publishes into it — two `loadEnv()` calls in
  // one process therefore sign with the same key, which is what a restart of a
  // deployment that set neither variable still relies on.
  const effectiveSessionSecret =
    sessionSecretRaw === '' ? sessionSecret.value : sessionSecretRaw;
  sessionSecret.value = effectiveSessionSecret;
  const effectiveCryptoSecret = envString('CRYPTO_SECRET', effectiveSessionSecret);
  cryptoSecret.value = effectiveCryptoSecret;
  const sessionCookie = initSessionCookieSettings();
  const userSession = initUserSessionSettings();

  const port = envIsSet('PORT') ? envInt('PORT', 3000) : Number(cliFlag('port') ?? 3000);

  return {
    server: {
      port,
      host: envString('HOST', ''),
      shutdownTimeoutSeconds: envInt('SHUTDOWN_TIMEOUT_SECONDS', 120),
      debug: envString('DEBUG', '') === 'true',
      enablePprof: envString('ENABLE_PPROF', '') === 'true',
      isMasterNode: envString('NODE_TYPE', '') !== 'slave',
      nodeName: envString('NODE_NAME', hostname()),
      trustedProxies: envString('TRUSTED_PROXIES', ''),
      frontendBaseUrl: envString('FRONTEND_BASE_URL', ''),
      frontendPath: envString('FRONTEND_PATH', 'web/dist'),
      logDir: envString('LOG_DIR', cliFlag('log-dir') ?? './logs'),
    },
    database: {
      sqlDsn: envString('SQL_DSN', ''),
      logSqlDsn: envString('LOG_SQL_DSN', ''),
      sqlitePath: envString('SQLITE_PATH', 'one-api.db'),
      sqlMaxIdleConns: envInt('SQL_MAX_IDLE_CONNS', 100),
      sqlMaxOpenConns: envInt('SQL_MAX_OPEN_CONNS', 1000),
      sqlMaxLifetime: envInt('SQL_MAX_LIFETIME', 60),
      sqlSlowThresholdMs: envInt('SQL_SLOW_THRESHOLD_MS', 200),
      skip64bitQuotaSchemaCheck: envBool('SKIP_64BIT_QUOTA_SCHEMA_CHECK', false),
      logSqlClickhouseTtlDays: envInt('LOG_SQL_CLICKHOUSE_TTL_DAYS', 0),
      passwordLoginEncryptionEnabled: envBool('PASSWORD_LOGIN_ENCRYPTION_ENABLED', false),
    },
    cache: {
      redisConnString: envString('REDIS_CONN_STRING', ''),
      redisPoolSize: envInt('REDIS_POOL_SIZE', 10),
      syncFrequency: envInt('SYNC_FREQUENCY', 60),
      memoryCacheEnabled: envBool('MEMORY_CACHE_ENABLED', false),
      batchUpdateEnabled: envBool('BATCH_UPDATE_ENABLED', false),
      batchUpdateInterval: envInt('BATCH_UPDATE_INTERVAL', 5),
      pollingInterval: envInt('POLLING_INTERVAL', 0),
      subscriptionPlanCacheTtl: envInt('SUBSCRIPTION_PLAN_CACHE_TTL', 300),
      subscriptionPlanCacheCap: envInt('SUBSCRIPTION_PLAN_CACHE_CAP', 5000),
      subscriptionPlanInfoCacheTtl: envInt('SUBSCRIPTION_PLAN_INFO_CACHE_TTL', 120),
      subscriptionPlanInfoCacheCap: envInt('SUBSCRIPTION_PLAN_INFO_CACHE_CAP', 10000),
    },
    security: {
      sessionSecret: effectiveSessionSecret,
      cryptoSecret: effectiveCryptoSecret,
      accountPasswordHashAlgorithm: envString('ACCOUNT_PASSWORD_HASH_ALGORITHM', ''),
      sessionCookieSecure: sessionCookie.secure,
      sessionCookieTrustedUrl: sessionCookie.trustedUrl,
      userSessionActiveLimit: userSession.activeLimit,
      userSessionIssuanceLimit: userSession.issuanceLimit,
      userSessionIssuanceWindowSeconds: userSession.issuanceWindowSeconds,
      userSessionRevokedRetentionDays: userSession.revokedRetentionDays,
      userSessionHourlyAlertThreshold: userSession.hourlyAlertThreshold,
      tlsInsecureSkipVerify: envBool('TLS_INSECURE_SKIP_VERIFY', false),
    },
    relay: {
      timeout: envInt('RELAY_TIMEOUT', 0),
      idleConnTimeout: envInt('RELAY_IDLE_CONN_TIMEOUT', 90),
      http2PingIdleTimeout: envInt('RELAY_HTTP2_PING_IDLE_TIMEOUT', 0),
      http2PingTimeout: envInt('RELAY_HTTP2_PING_TIMEOUT', 15),
      responseHeaderTimeout: envInt('RELAY_RESPONSE_HEADER_TIMEOUT', 1800),
      maxIdleConns: envInt('RELAY_MAX_IDLE_CONNS', 500),
      maxIdleConnsPerHost: envInt('RELAY_MAX_IDLE_CONNS_PER_HOST', 100),
      streamingTimeout: envInt('STREAMING_TIMEOUT', 300),
      geminiSafetySetting: envString('GEMINI_SAFETY_SETTING', 'BLOCK_NONE'),
      cohereSafetySetting: envString('COHERE_SAFETY_SETTING', 'NONE'),
      azureDefaultApiVersion: envString('AZURE_DEFAULT_API_VERSION', '2025-04-01-preview'),
      maxFileDownloadMb: envInt('MAX_FILE_DOWNLOAD_MB', 64),
      streamScannerMaxBufferMb: envInt('STREAM_SCANNER_MAX_BUFFER_MB', 128),
      maxRequestBodyMb: envInt('MAX_REQUEST_BODY_MB', 128),
      anonymousRequestBodyLimitKb: envInt('ANONYMOUS_REQUEST_BODY_LIMIT_KB', 512),
      imageReencodeConcurrency: envInt('IMAGE_REENCODE_CONCURRENCY', 0),
      aliAnthropicMessagesModels: envList('ALI_ANTHROPIC_MESSAGES_MODELS', [
        'qwen',
        'deepseek-v4',
        'kimi',
        'glm',
        'minimax-m',
      ]),
      forceStreamOption: envBool('FORCE_STREAM_OPTION', true),
      // Mixed case is the real variable name; renaming it would break existing deployments.
      countToken: envBool('CountToken', true),
      getMediaToken: envBool('GET_MEDIA_TOKEN', true),
      getMediaTokenNotStream: envBool('GET_MEDIA_TOKEN_NOT_STREAM', false),
      difyDebug: envBool('DIFY_DEBUG', true),
    },
    rateLimit: {
      globalApiEnable: envBool('GLOBAL_API_RATE_LIMIT_ENABLE', true),
      globalApi: envInt('GLOBAL_API_RATE_LIMIT', 360),
      globalApiDuration: envInt('GLOBAL_API_RATE_LIMIT_DURATION', 180),
      globalWebEnable: envBool('GLOBAL_WEB_RATE_LIMIT_ENABLE', true),
      globalWeb: envInt('GLOBAL_WEB_RATE_LIMIT', 120),
      globalWebDuration: envInt('GLOBAL_WEB_RATE_LIMIT_DURATION', 180),
      globalStaticEnable: envBool('GLOBAL_STATIC_RATE_LIMIT_ENABLE', false),
      globalStatic: envInt('GLOBAL_STATIC_RATE_LIMIT', 1000),
      globalStaticDuration: envInt('GLOBAL_STATIC_RATE_LIMIT_DURATION', 180),
      criticalEnable: envBool('CRITICAL_RATE_LIMIT_ENABLE', true),
      critical: envInt('CRITICAL_RATE_LIMIT', 20),
      criticalDuration: envInt('CRITICAL_RATE_LIMIT_DURATION', 1200),
      searchEnable: envBool('SEARCH_RATE_LIMIT_ENABLE', true),
      search: envInt('SEARCH_RATE_LIMIT', 10),
      searchDuration: envInt('SEARCH_RATE_LIMIT_DURATION', 60),
    },
    quota: {
      notifyLimitCount: envInt('NOTIFY_LIMIT_COUNT', 2),
      notificationLimitDurationMinute: envInt('NOTIFICATION_LIMIT_DURATION_MINUTE', 10),
      generateDefaultToken: envBool('GENERATE_DEFAULT_TOKEN', false),
      errorLogEnabled: envBool('ERROR_LOG_ENABLED', false),
    },
    tasks: {
      updateTask: envBool('UPDATE_TASK', true),
      taskPluginEnabled: envBool('TASK_PLUGIN_ENABLED', true),
      pluginMemoryLimitMb: envInt('PLUGIN_MEMORY_LIMIT_MB', 512),
      taskQueryLimit: envInt('TASK_QUERY_LIMIT', 1000),
      taskTimeoutMinutes: envInt('TASK_TIMEOUT_MINUTES', 4320),
      taskPollMaxFailures: envInt('TASK_POLL_MAX_FAILURES', 20),
      taskPluginProtocolTimeoutSeconds: envInt('TASK_PLUGIN_PROTOCOL_TIMEOUT_SECONDS', 600),
      taskPluginProtocolTickMilliseconds: envInt('TASK_PLUGIN_PROTOCOL_TICK_MILLISECONDS', 2000),
      taskPluginProtocolTickJitterMilliseconds: envInt('TASK_PLUGIN_PROTOCOL_TICK_JITTER_MILLISECONDS', 500),
      taskPluginProtocolHeartbeatSeconds: envInt('TASK_PLUGIN_PROTOCOL_HEARTBEAT_SECONDS', 15),
      taskPricePatch: envList('TASK_PRICE_PATCH'),
      channelUpdateFrequency: envInt('CHANNEL_UPDATE_FREQUENCY', 0),
      channelUpstreamModelUpdateTaskEnabled: envBool('CHANNEL_UPSTREAM_MODEL_UPDATE_TASK_ENABLED', true),
      channelUpstreamModelUpdateTaskIntervalMinutes: envInt(
        'CHANNEL_UPSTREAM_MODEL_UPDATE_TASK_INTERVAL_MINUTES',
        30,
      ),
      channelUpstreamModelUpdateMinCheckIntervalSeconds: envInt(
        'CHANNEL_UPSTREAM_MODEL_UPDATE_MIN_CHECK_INTERVAL_SECONDS',
        300,
      ),
      channelTestFrequency: envIsSet('CHANNEL_TEST_FREQUENCY')
        ? envInt('CHANNEL_TEST_FREQUENCY', 0)
        : undefined,
      channelTestEnabled: envIsSet('CHANNEL_TEST_ENABLED') ? envBool('CHANNEL_TEST_ENABLED', false) : undefined,
      taskArtifactStoreMode: envString('TASK_ARTIFACT_STORE_MODE', 'upstream'),
      taskArtifactStoreS3: {
        endpoint: envString('TASK_ARTIFACT_STORE_S3_ENDPOINT', ''),
        bucket: envString('TASK_ARTIFACT_STORE_S3_BUCKET', ''),
        region: envString('TASK_ARTIFACT_STORE_S3_REGION', ''),
        accessKey: envString('TASK_ARTIFACT_STORE_S3_ACCESS_KEY', ''),
        secretKey: envString('TASK_ARTIFACT_STORE_S3_SECRET_KEY', ''),
        prefix: envString('TASK_ARTIFACT_STORE_S3_PREFIX', ''),
        presignTtl: envInt('TASK_ARTIFACT_STORE_S3_PRESIGN_TTL', 900),
      },
      taskArtifactInvalidRateLimitPerMinute: envInt('TASK_ARTIFACT_INVALID_RATE_LIMIT_PER_MINUTE', 60),
      taskArtifactGlobalConcurrency: envInt('TASK_ARTIFACT_GLOBAL_CONCURRENCY', 128),
      taskArtifactIpConcurrency: envInt('TASK_ARTIFACT_IP_CONCURRENCY', 64),
      taskArtifactObjectConcurrency: envInt('TASK_ARTIFACT_OBJECT_CONCURRENCY', 16),
    },
    sync: {
      upstreamBase: envString('SYNC_UPSTREAM_BASE', 'https://basellm.github.io/llm-metadata'),
      httpTimeoutSeconds: envInt('SYNC_HTTP_TIMEOUT_SECONDS', 10),
      httpTimeoutSecondsForFetch: envInt('SYNC_HTTP_TIMEOUT_SECONDS', 15),
      httpRetry: envInt('SYNC_HTTP_RETRY', 3),
      httpMaxMb: envInt('SYNC_HTTP_MAX_MB', 10),
      trustedRedirectDomains: envList('TRUSTED_REDIRECT_DOMAINS'),
      linuxDoTokenEndpoint: envString('LINUX_DO_TOKEN_ENDPOINT', 'https://connect.linux.do/oauth2/token'),
      linuxDoUserEndpoint: envString('LINUX_DO_USER_ENDPOINT', 'https://connect.linux.do/api/user'),
    },
    smtp: {
      startTlsEnable: envBool('SMTP_STARTTLS_ENABLE', envBool('SMTP_STARTTLS_ENABLED', false)),
      insecureSkipVerify: envBool('SMTP_INSECURE_SKIP_VERIFY', envBool('SMTP_TLS_INSECURE_SKIP_VERIFY', false)),
    },
    observability: {
      pyroscopeUrl: envString('PYROSCOPE_URL', ''),
      pyroscopeAppName: envString('PYROSCOPE_APP_NAME', 'new-api'),
      pyroscopeBasicAuthUser: envString('PYROSCOPE_BASIC_AUTH_USER', ''),
      pyroscopeBasicAuthPassword: envString('PYROSCOPE_BASIC_AUTH_PASSWORD', ''),
      pyroscopeMutexRate: envInt('PYROSCOPE_MUTEX_RATE', 5),
      pyroscopeBlockRate: envInt('PYROSCOPE_BLOCK_RATE', 5),
      hostname: envString('HOSTNAME', 'new-api'),
      umamiWebsiteId: envString('UMAMI_WEBSITE_ID', ''),
      umamiScriptUrl: envString('UMAMI_SCRIPT_URL', ''),
      googleAnalyticsId: envString('GOOGLE_ANALYTICS_ID', ''),
    },
    defaultLanguage: envString('DEFAULT_LANGUAGE', ''),
  };
}
