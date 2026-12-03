/**
 * `common.InitEnv` and the environment part, as `loadEnv()`
 * reads it. A deployment starts this port with the same
 * `docker-compose` file, so the defaults, the flag precedence, the unparseable
 * value fallback and the session-cookie refusals are asserted here.
 */

import { sessionSecret } from '../common/session-secret';
import { setLogWriters, type GoWriter } from '../common/log-writer';
import { loadEnv } from './env';

let argv: string[];
let originalEnv: NodeJS.ProcessEnv;
let written: string[];
let savedSecret: string;

/** Run `loadEnv` against an environment holding exactly these variables. */
function withEnv(vars: Record<string, string | undefined>, flags: string[] = []): ReturnType<typeof loadEnv> {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars)) if (value !== undefined) values[key] = value;
  process.env = values;
  process.argv = ['node', 'main.js', ...flags];
  written = [];
  return loadEnv();
}

beforeEach(() => {
  // The gateway must never read the host's real configuration in a test.
  argv = process.argv;
  originalEnv = { ...process.env };
  savedSecret = sessionSecret.value;
  const collect: GoWriter = { write: (text) => written.push(text) };
  setLogWriters(collect, collect);
});

afterEach(() => {
  process.argv = argv;
  process.env = originalEnv;
});

afterAll(() => {
  setLogWriters(
    { write: (text) => process.stdout.write(text) },
    { write: (text) => process.stderr.write(text) },
  );
});

describe('loadEnv defaults', () => {
  it('matches the original implementation binary for the values a bare start relies on', () => {
    const env = withEnv({});
    expect(env.server.port).toBe(3000);
    expect(env.server.host).toBe('');
    expect(env.server.shutdownTimeoutSeconds).toBe(120);
    expect(env.server.frontendPath).toBe('web/dist');
    expect(env.server.logDir).toBe('./logs');
    expect(env.database.sqlDsn).toBe('');
    expect(env.database.sqlitePath).toBe('one-api.db');
    expect(env.database.sqlMaxOpenConns).toBe(1000);
    expect(env.cache.syncFrequency).toBe(60);
    expect(env.cache.redisConnString).toBe('');
    expect(env.relay.streamingTimeout).toBe(300);
    expect(env.relay.azureDefaultApiVersion).toBe('2025-04-01-preview');
    expect(env.relay.aliAnthropicMessagesModels).toEqual([
      'qwen',
      'deepseek-v4',
      'kimi',
      'glm',
      'minimax-m',
    ]);
    expect(env.rateLimit.globalApi).toBe(360);
    expect(env.rateLimit.globalStaticEnable).toBe(false);
    expect(env.tasks.taskTimeoutMinutes).toBe(4320);
    expect(env.tasks.taskArtifactStoreMode).toBe('upstream');
    expect(env.sync.httpTimeoutSeconds).toBe(10);
    expect(env.sync.httpTimeoutSecondsForFetch).toBe(15);
    expect(env.defaultLanguage).toBe('');
    // Both are unset in the original implementation's `os.LookupEnv` sense, which the port keeps distinct
    // from a zero value.
    expect(env.tasks.channelTestFrequency).toBeUndefined();
    expect(env.tasks.channelTestEnabled).toBeUndefined();
  });

  it('treats an empty string as unset and falls back on a value it cannot parse', () => {
    const env = withEnv({ SYNC_FREQUENCY: '', SQL_MAX_IDLE_CONNS: 'plenty', RELAY_TIMEOUT: '30' });
    expect(env.cache.syncFrequency).toBe(60);
    expect(env.database.sqlMaxIdleConns).toBe(100);
    expect(env.relay.timeout).toBe(30);
    // The original implementation names the variable and the default it chose, on the error writer.
    expect(written.join('')).toContain(
      'failed to parse SQL_MAX_IDLE_CONNS: strconv.Atoi: parsing "plenty": invalid syntax, using default value: 100',
    );
  });

  it('reads the CLI flags the original implementation reads, with PORT taking precedence', () => {
    expect(withEnv({}, ['--port', '9000', '--log-dir', '/var/log/new-api']).server.port).toBe(9000);
    expect(withEnv({}, ['--port=9001']).server.port).toBe(9001);
    expect(withEnv({ PORT: '8080' }, ['--port', '9000']).server.port).toBe(8080);
    expect(withEnv({}, ['--log-dir=/var/log/new-api']).server.logDir).toBe('/var/log/new-api');
    expect(withEnv({ LOG_DIR: '/srv/logs' }, ['--log-dir', '/var/log/new-api']).server.logDir).toBe(
      '/srv/logs',
    );
  });

  it('keeps the spellings that only mean true when they say true', () => {
    expect(withEnv({ DEBUG: '1', NODE_TYPE: 'slave' }).server.debug).toBe(false);
    expect(withEnv({ DEBUG: 'true' }).server.debug).toBe(true);
    expect(withEnv({ NODE_TYPE: 'slave' }).server.isMasterNode).toBe(false);
    expect(withEnv({ NODE_TYPE: 'master' }).server.isMasterNode).toBe(true);
    expect(withEnv({ MEMORY_CACHE_ENABLED: '1' }).cache.memoryCacheEnabled).toBe(true);
    expect(withEnv({ PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'TRUE' }).database.passwordLoginEncryptionEnabled).toBe(
      true,
    );
  });
});

describe('loadEnv SESSION_SECRET', () => {
  it('refuses the documented placeholder with its warning and its fatal line', () => {
    expect(() => withEnv({ SESSION_SECRET: 'random_string' })).toThrow(
      'Please set SESSION_SECRET to a random string.',
    );
    expect(written.join('')).toContain(
      "WARNING: SESSION_SECRET is set to the default value 'random_string', please change it to a random string.",
    );
  });

  it('keeps one secret for the process when SESSION_SECRET is unset', () => {
    // `common.SessionSecret` is a package variable, so re-reading the environment
    // must not re-roll it: a second value would silently invalidate every token
    // and every encrypted column the first call already signed or sealed.
    sessionSecret.value = 'process-start-secret';
    const env = withEnv({});
    expect(env.security.sessionSecret).toBe('process-start-secret');
    expect(env.security.cryptoSecret).toBe('process-start-secret');
    expect(withEnv({}).security.sessionSecret).toBe('process-start-secret');
  });

  it('publishes a configured SESSION_SECRET to the holder that signs with it', () => {
    sessionSecret.value = 'process-start-secret';
    const env = withEnv({ SESSION_SECRET: 'configured-secret' });
    expect(env.security.sessionSecret).toBe('configured-secret');
    expect(sessionSecret.value).toBe('configured-secret');
  });

  it('takes CRYPTO_SECRET when it is set', () => {
    const env = withEnv({ SESSION_SECRET: 's3cret', CRYPTO_SECRET: 'other' });
    expect(env.security.sessionSecret).toBe('s3cret');
    expect(env.security.cryptoSecret).toBe('other');
  });
});

describe('loadEnv session cookie settings', () => {
  it('stays insecure when neither variable is set', () => {
    const env = withEnv({});
    expect(env.security.sessionCookieSecure).toBe(false);
    expect(env.security.sessionCookieTrustedUrl).toEqual([]);
  });

  it('accepts a case-folded true and normalizes every trusted origin', () => {
    const env = withEnv({
      SESSION_COOKIE_SECURE: 'TrUe',
      SESSION_COOKIE_TRUSTED_URL: ' https://Api.Example.com, https://other.example.com:8443 ',
    });
    expect(env.security.sessionCookieSecure).toBe(true);
    expect(env.security.sessionCookieTrustedUrl).toEqual([
      'https://api.example.com',
      'https://other.example.com:8443',
    ]);
  });

  it('refuses every combination the original implementation refuses to start with', () => {
    const cases: [Record<string, string>, string][] = [
      [{ SESSION_COOKIE_TRUSTED_URL: 'https://a.example.com' }, 'SESSION_COOKIE_TRUSTED_URL requires SESSION_COOKIE_SECURE=true'],
      [{ SESSION_COOKIE_SECURE: 'false', SESSION_COOKIE_TRUSTED_URL: 'https://a.example.com' }, 'SESSION_COOKIE_TRUSTED_URL requires SESSION_COOKIE_SECURE=true'],
      [{ SESSION_COOKIE_SECURE: '1' }, 'SESSION_COOKIE_SECURE must be true or false'],
      [{ SESSION_COOKIE_SECURE: 'true' }, 'SESSION_COOKIE_SECURE=true requires SESSION_COOKIE_TRUSTED_URL'],
      [{ SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'https://a.example.com,' }, 'SESSION_COOKIE_TRUSTED_URL contains an empty URL'],
      [{ SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'http://a.example.com' }, 'SESSION_COOKIE_TRUSTED_URL must contain only https URLs with hosts'],
      [
        { SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'https://a.example.com/path' },
        'invalid SESSION_COOKIE_TRUSTED_URL: origin must contain only scheme and host',
      ],
    ];
    for (const [vars, message] of cases) {
      expect(() => withEnv(vars)).toThrow(message);
    }
  });
});
