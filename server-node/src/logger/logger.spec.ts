/**
 * Tests for `logger/logger.ts` — the.
 *
 * The assertions are against the line an operator sees: `[%s] %v | %s | %s \n`
 * with the original time layout, the request id or `SYSTEM`, and the writer the level
 * selects. The rotation tests run against a real temporary directory, because the
 * only thing that makes `SetupLogger` worth having is that the file appears.
 *
 * The console writers are injected through `setLogWriters`, and `process.stdout` /
 * `process.stderr` are spied only where rotation tees onto them, so no test reads
 * a stream it does not control.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { debugEnabled, logDir, quotaPerUnit } from '../common/constants';
import { logText, setLogLanguage } from '../common/log-text';
import { setLogWriters } from '../common/log-writer';
import { REQUEST_ID_KEY } from '../common/request-id';
import { generalSetting, QuotaDisplayType } from '../setting/operation-setting/general-setting';
import { paymentSettingOld } from '../setting/operation-setting/payment-setting-old';
import {
  formatQuota,
  getCurrentLogPath,
  logDebug,
  logError,
  logInfo,
  logJson,
  logQuota,
  logWarn,
  setLogCountForTest,
  setupLogger,
} from './logger';

/** Everything the injected writers were handed, in order. */
interface Capture {
  stdout: string[];
  stderr: string[];
}

const writers: Capture = { stdout: [], stderr: [] };

/**
 * Installs the capture writers. `setupLogger` replaces them with its tee, so every
 * test that finished a rotation needs them back before the next one asserts.
 */
function installCaptureWriters(): void {
  setLogWriters(
    { write: (text: string) => void writers.stdout.push(text) },
    { write: (text: string) => void writers.stderr.push(text) },
  );
}

installCaptureWriters();

const saved = {
  logDir: logDir.value,
  debug: debugEnabled.value,
  quotaPerUnit: quotaPerUnit.value,
  displayType: generalSetting.quotaDisplayType,
  symbol: generalSetting.customCurrencySymbol,
  rate: generalSetting.customCurrencyExchangeRate,
  usdExchangeRate: paymentSettingOld.usdExchangeRate,
};

afterEach(() => {
  installCaptureWriters();
  setLogCountForTest(0);
  writers.stdout.length = 0;
  writers.stderr.length = 0;
  logDir.value = saved.logDir;
  debugEnabled.value = saved.debug;
  quotaPerUnit.value = saved.quotaPerUnit;
  generalSetting.quotaDisplayType = saved.displayType;
  generalSetting.customCurrencySymbol = saved.symbol;
  generalSetting.customCurrencyExchangeRate = saved.rate;
  paymentSettingOld.usdExchangeRate = saved.usdExchangeRate;
  setLogLanguage('');
});

describe('the logHelper line', () => {
  // `fmt.Fprintf(writer, "[%s] %v | %s | %s \n", …)`, with the original implementation
  // layout `2006-01-02 - 15:04:05` and a space before the newline.
  it('is level, timestamp, request id, message', () => {
    logInfo({ [REQUEST_ID_KEY]: 'req-7' }, 'relay finished');
    expect(writers.stdout).toHaveLength(1);
    expect(writers.stdout[0]).toMatch(
      /^\[INFO\] \d{4}-\d{2}-\d{2} - \d{2}:\d{2}:\d{2} \| req-7 \| relay finished \n$/,
    );
  });

  it.each([
    ['no context at all', null],
    ['a context without the id', {}],
    ['a context whose id is empty', { [REQUEST_ID_KEY]: '' }],
  ])('falls back to SYSTEM for %s', (_name, ctx) => {
    logInfo(ctx, 'a line');
    expect(writers.stdout[0]).toContain('| SYSTEM | a line');
  });

  it('reads the id from res.locals, where the middleware stores it', () => {
    logError({ locals: { [REQUEST_ID_KEY]: 'from-res' } }, 'failed');
    expect(writers.stderr[0]).toContain('| from-res | failed');
  });

  it.each([
    ['INFO', 'stdout', (m: string) => logInfo(null, m)],
    ['WARN', 'stderr', (m: string) => logWarn(null, m)],
    ['ERR', 'stderr', (m: string) => logError(null, m)],
  ])('sends %s to the %s writer', (_level, sink, emit) => {
    emit('one line');
    expect(writers[sink as 'stdout' | 'stderr']).toHaveLength(1);
    expect(writers[sink === 'stdout' ? 'stderr' : 'stdout']).toEqual([]);
  });

  it('formats a warning only when arguments follow the format', () => {
    // `if len(args) > 0`, so a bare message with a percent sign is
    // text rather than a broken format.
    logWarn(null, 'quota is %d', 25);
    logWarn(null, '100% of requests succeeded');
    expect(writers.stderr[0]).toContain('| quota is 25');
    expect(writers.stderr[1]).toContain('| 100% of requests succeeded');
  });

  it('writes the translated text an operator with DEFAULT_LANGUAGE reads', () => {
    // The Chinese is the same text logText gives a bare sys-log line.
    setLogLanguage('zh-CN');
    logError(null, logText('server exited'));
    expect(writers.stderr[0]).toContain('服务已退出');
  });
});

describe('logDebug and logJson', () => {
  it('writes nothing while DEBUG is off', () => {
    debugEnabled.value = false;
    logDebug(null, 'upstream payload %s', 'secret-shape');
    logJson(null, 'request', { a: 1 });
    expect(writers.stderr).toEqual([]);
  });

  it('formats through logText when DEBUG is on', () => {
    // passes the arguments to common.LogText, so a translated
    // format is translated with its values.
    setLogLanguage('zh-CN');
    debugEnabled.value = true;
    logDebug(null, 'server exited');
    expect(writers.stderr).toHaveLength(1);
    expect(writers.stderr[0]).toContain('[DEBUG]');
    expect(writers.stderr[0]).toContain('服务已退出');
  });

  it('dumps the object as JSON after the message', () => {
    debugEnabled.value = true;
    logJson(null, 'embeddings', { input: ['a'], model: 'm' });
    expect(writers.stderr[0]).toContain('| embeddings | {"input":["a"],"model":"m"}');
  });

  it('reports a value JSON cannot encode instead of throwing', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    debugEnabled.value = true;
    expect(() => logJson(null, 'bad', circular)).not.toThrow();
    expect(writers.stderr[0]).toContain('[ERR]');
    expect(writers.stderr[0]).toContain('json marshal failed');
  });
});

describe('setupLogger', () => {
  let dir: string;
  let consoleLines: string[];

  /** Rotation tees onto the real streams, the way `io.MultiWriter` does. */
  function spyStreams(): void {
    consoleLines = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      consoleLines.push(String(chunk));
      return true;
    });
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      consoleLines.push(String(chunk));
      return true;
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'new-api-logs-'));
    spyStreams();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function logFiles(): string[] {
    return readdirSync(dir).filter((name) => name.startsWith('oneapi-'));
  }

  function contents(path: string): string {
    return readFileSync(path, 'utf8');
  }

  it('appends the line to oneapi-<stamp>.log and still shows it on the console', () => {
    logDir.value = dir;
    setupLogger();
    logInfo({ [REQUEST_ID_KEY]: 'req-1' }, 'writing to disk');

    // fmt.Sprintf("oneapi-%s.log", time.Now().Format("20060102150405")).
    expect(logFiles()).toHaveLength(1);
    expect(logFiles()[0]).toMatch(/^oneapi-\d{14}\.log$/);
    const path = join(dir, logFiles()[0]);
    expect(getCurrentLogPath()).toBe(path);
    expect(contents(path)).toContain('| req-1 | writing to disk');
    expect(consoleLines.join('')).toContain('| req-1 | writing to disk');
  });

  it('routes each level to the file its writer feeds', () => {
    logDir.value = dir;
    setupLogger();
    logInfo(null, 'an info line');
    logError(null, 'an error line');

    const content = contents(getCurrentLogPath());
    expect(content).toContain('[INFO]');
    expect(content).toContain('[ERR]');
  });

  it('replaces the writers instead of stacking them', () => {
    logDir.value = dir;
    setupLogger();
    logInfo(null, 'first line');
    const path = getCurrentLogPath();

    // Two seconds apart the stamp names a new file; within one second the original implementation reopens
    // the same name, so the check is that a line is written once, not twice. If
    // the previous tee were left installed, every later line would land twice.
    setupLogger();
    logInfo(null, 'second line');

    expect(getCurrentLogPath()).toBe(path);
    const content = contents(path);
    expect(content).toContain('first line');
    expect(content.match(/second line/g)).toHaveLength(1);
    expect(content.match(/\[SYS\]|\[INFO\]/g)).toHaveLength(2);
    expect(consoleLines.filter((line) => line.includes('second line'))).toHaveLength(1);
  });

  it('leaves the writers alone when --log-dir is empty', () => {
    logDir.value = '';
    setupLogger();
    logInfo(null, 'console only');
    expect(writers.stdout).toHaveLength(1);
    expect(logFiles()).toHaveLength(0);
  });

  it('refuses to run on a directory it cannot open', () => {
    // log.Fatal(common.LogText("failed to open log file")) — a gateway that cannot
    // write its log is not one an operator can trust.
    logDir.value = dir;
    setupLogger();
    const before = getCurrentLogPath();

    const exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    logDir.value = join(dir, 'missing', 'sub');
    setupLogger();

    expect(exit).toHaveBeenCalledWith(1);
    expect(consoleLines.join('')).toContain('failed to open log file');
    // The failure changes nothing: the path and the writers stay as they were, so
    // the line still reaches the file the previous setup opened.
    expect(getCurrentLogPath()).toBe(before);
    logInfo(null, 'still the previous writer');
    expect(contents(before)).toContain('| still the previous writer');
  });

  it('keeps serving when the file write fails', () => {
    // The tee ignores write errors exactly as the original implementation's `_, _ =` does: a full disk
    // must not stop the gateway from answering the client.
    logDir.value = dir;
    setupLogger();
    rmSync(getCurrentLogPath());
    expect(() => logInfo(null, 'file is gone')).not.toThrow();
    expect(consoleLines.join('')).toContain('| file is gone');
  });
});

describe('the rotation trigger', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'new-api-rotate-'));
    logDir.value = dir;
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  // The original implementation counts unguarded and rotates after maxLogCount lines; a test cannot write a
  // million of them, so the counter that logHelper owns is set directly the way an
  // in-package the original implementation test would set the package variable.
  it('reopens the log file off the request path once the counter passes', async () => {
    setupLogger();
    const before = getCurrentLogPath();
    setLogCountForTest(1_000_000);
    logInfo(null, 'the line that rotates');

    // The client-facing write never waits for the new file to open.
    expect(getCurrentLogPath()).toBe(before);
    await new Promise((resolve) => setImmediate(resolve));

    expect(getCurrentLogPath()).not.toBe('');
    // Within one second the stamp names the same path again; either way the lines
    // after the rotation must still reach the current log file.
    logInfo(null, 'after rotation');
    expect(contentsOf(dir)).toContain('the line that rotates');
    expect(contentsOf(dir)).toContain('after rotation');
  });
});

function contentsOf(dir: string): string {
  return readdirSync(dir)
    .filter((name) => name.startsWith('oneapi-'))
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('');
}

describe('quota text', () => {
  // common.QuotaPerUnit is 500000, so this quota is exactly 0.002 USD.
  const quota = 1000;

  beforeEach(() => {
    quotaPerUnit.value = 500_000;
    debugEnabled.value = false;
  });

  it.each([
    [QuotaDisplayType.USD, '＄0.002000 quota', '＄0.002000'],
    [QuotaDisplayType.TOKENS, '1000 quota points', '1000'],
  ])('renders %s as the display type says', (type, wantLog, wantPlain) => {
    generalSetting.quotaDisplayType = type;
    expect(logQuota(quota)).toBe(wantLog);
    expect(formatQuota(quota)).toBe(wantPlain);
  });

  it('multiplies USD by the exchange rate for CNY', () => {
    generalSetting.quotaDisplayType = QuotaDisplayType.CNY;
    paymentSettingOld.usdExchangeRate = 7.3;
    expect(logQuota(quota)).toBe(logText('¥%.6f quota', 0.0146));
    expect(formatQuota(quota)).toBe('¥0.014600');
  });

  it('uses the custom symbol and rate, and neither blankly', () => {
    generalSetting.quotaDisplayType = QuotaDisplayType.CUSTOM;
    generalSetting.customCurrencySymbol = '₫';
    generalSetting.customCurrencyExchangeRate = 25_000;
    expect(logQuota(quota)).toBe(logText('%s%.6f quota', '₫', 50));
    expect(formatQuota(quota)).toBe('₫50.000000');

    // symbol == "" → "¤"; rate <= 0 → 1.
    generalSetting.customCurrencySymbol = '';
    generalSetting.customCurrencyExchangeRate = 0;
    expect(formatQuota(quota)).toBe('¤0.002000');
  });

  it('is translated for the language the reader stated', () => {
    setLogLanguage('zh-CN');
    generalSetting.quotaDisplayType = QuotaDisplayType.TOKENS;
    expect(logQuota(quota)).toBe(logText('%d quota points', quota));
    // FormatQuota is a machine-facing value, so it never carries the word.
    expect(formatQuota(quota)).toBe('1000');
  });
});
