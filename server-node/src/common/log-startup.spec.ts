/**
 * The startup banner of `common.LogStartupSuccess`: which address block is
 * printed for which `HOST`, and the session-cookie warning that precedes it.
 * The `➜` lines are what an operator copies into a browser, so their label,
 * padding and URL are asserted as printed text.
 */

import { setLogWriters, type GoWriter } from './log-writer';
import { logStartupSuccess } from './log-startup';

jest.mock('./system-info', () => ({
  SYSTEM_NAME: 'New API',
  networkIps: () => ['192.168.1.7'],
  isRunningInContainer: () => false,
}));

let written: string[];

function banner(sessionCookieSecure: boolean, host: string, port = '3000'): string {
  written = [];
  logStartupSuccess(Date.now(), sessionCookieSecure, host, port);
  return written.join('');
}

beforeAll(() => {
  const collect: GoWriter = { write: (text) => written.push(text) };
  setLogWriters(collect, collect);
});

afterAll(() => {
  setLogWriters(
    { write: (text) => process.stdout.write(text) },
    { write: (text) => process.stderr.write(text) },
  );
});

describe('logStartupSuccess', () => {
  it('names a loopback address Local and any other address Network', () => {
    // `%-8s` is the original implementation's width: 'Local:' gains two spaces, 'Network:' is full.
    expect(banner(true, '127.0.0.1')).toContain(
      '  ➜  \x1b[1mLocal:  \x1b[0m http://127.0.0.1:3000/\n',
    );
    expect(banner(true, '0.0.0.0')).toContain(
      '  ➜  \x1b[1mNetwork:\x1b[0m http://192.168.1.7:3000/\n',
    );
    // An IPv6 host is bracketed, as `net.JoinHostPort` does.
    expect(banner(true, '::1')).toContain(
      '  ➜  \x1b[1mLocal:  \x1b[0m http://[::1]:3000/\n',
    );
  });

  it('prints a hostname as its own Network address rather than the interface list', () => {
    // The original implementation's `net.ParseIP('localhost')` is nil, and a nil IP is neither
    // unspecified nor loopback, so this takes the address branch.
    const text = banner(true, 'localhost');
    expect(text).toContain('  ➜  \x1b[1mNetwork:\x1b[0m http://localhost:3000/\n');
    expect(text).not.toContain('192.168.1.7');
  });

  it('falls back to localhost and the interfaces when HOST is unset or unspecified', () => {
    for (const host of ['', '::']) {
      const text = banner(true, host);
      expect(text).toContain('  ➜  \x1b[1mLocal:  \x1b[0m http://localhost:3000/\n');
      expect(text).toContain('  ➜  \x1b[1mNetwork:\x1b[0m http://192.168.1.7:3000/\n');
    }
  });

  it('warns before the banner only when the session cookie is not secure', () => {
    // The original implementation puts the two spaces outside the color escape and names the variable to
    // set, so both are asserted as printed.
    const warning =
      '\x1b[33mWarning: Refresh cookie is not secure and refresh/logout Origin validation is ' +
      'disabled. Please set SESSION_COOKIE_SECURE=true in production.\x1b[0m';
    expect(banner(false, '127.0.0.1')).toContain(`  ${warning}\n`);
    expect(banner(true, '127.0.0.1')).not.toContain('Refresh cookie is not secure');
  });

  it('reports the name, version and elapsed time on its own line', () => {
    expect(banner(true, '127.0.0.1')).toMatch(
      /\n  \x1b\[32mNew API v0\.0\.0\x1b\[0m  ready in \d+ ms\n\n/,
    );
  });
});
