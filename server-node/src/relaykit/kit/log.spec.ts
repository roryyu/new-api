/**
 * The kit logging hooks against `relaykit/relayconvert/kitutil/log.go`.
 *
 * `TestErrorHooksRemainDistinct` is the transcription: a malformed-data
 * diagnostic and an internal converter failure must not end up in the same
 * sink, because the host sends the first to the request error log and the
 * second to the system log. The other cases pin the stderr prefixes a standalone
 * user sees and the rule that a nil hook leaves the previous one in place.
 *
 * Each case loads its own module instance, because the hooks are package-level
 * state in Go and module-level in the port.
 */

import type * as KitLog from './log';

function freshKitLog(): typeof KitLog {
  let loaded: typeof KitLog | undefined;
  jest.isolateModules(() => {
    loaded = require('./log') as typeof KitLog;
  });
  if (loaded === undefined) throw new Error('the kit log module did not load');
  return loaded;
}

function captureStderr(): { text: () => string; restore: () => void } {
  const original = process.stderr.write;
  let captured = '';
  process.stderr.write = ((chunk: string) => {
    captured += chunk;
    return true;
  }) as typeof process.stderr.write;
  return { text: () => captured, restore: () => (process.stderr.write = original) };
}

describe('kit log hooks', () => {
  it('prints the Go prefixes when no hook is installed', () => {
    const kit = freshKitLog();
    const stderr = captureStderr();
    try {
      kit.logInfo('a note');
      kit.logError('bad payload');
      kit.logSystemError('converter failure');
    } finally {
      stderr.restore();
    }
    expect(stderr.text()).toBe(
      '[relaykit] a note\n[relaykit] ERROR bad payload\n[relaykit] SYSTEM ERROR converter failure\n',
    );
  });

  // TestErrorHooksRemainDistinct
  it('keeps the ordinary error hook and the system error hook distinct', () => {
    const kit = freshKitLog();
    const ordinaryMessages: string[] = [];
    const systemMessages: string[] = [];
    kit.setLogging(null, (message) => ordinaryMessages.push(message));
    kit.setSystemErrorLogging((message) => systemMessages.push(message));

    kit.logError('invalid dto');
    kit.logSystemError('converter failure');

    expect(ordinaryMessages).toEqual(['invalid dto']);
    expect(systemMessages).toEqual(['converter failure']);
  });

  it('leaves the previous hook in place for a nil argument', () => {
    const kit = freshKitLog();
    const notes: string[] = [];
    kit.setLogging((message) => notes.push(message), null);
    kit.setLogging(null, null);
    kit.setSystemErrorLogging(null);

    kit.logInfo('first');
    kit.logInfo('second');
    expect(notes).toEqual(['first', 'second']);

    const stderr = captureStderr();
    try {
      kit.logSystemError('still the default');
    } finally {
      stderr.restore();
    }
    expect(stderr.text()).toBe('[relaykit] SYSTEM ERROR still the default\n');
  });

  it('exposes the debug flag the host mirrors from common.DebugEnabled', () => {
    const kit = freshKitLog();
    expect(kit.kitDebug.enabled).toBe(false);
    kit.setKitDebug(true);
    expect(kit.kitDebug.enabled).toBe(true);
  });
});
