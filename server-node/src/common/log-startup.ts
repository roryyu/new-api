/**
 * `common.LogStartupSuccess` — the coloured banner operators see, including the
 * HTTP addresses to open. It is a human-facing block rather than a log line, but
 * The original implementation still writes it through `gin.DefaultWriter` under `LogWriterMu`, so it lands
 * in the current log file as well as the console; the same writer is used here.
 */

import { sprintf } from '../relaykit/kit/go-format';
import { VERSION } from '../config/env';
import { logText } from './log-text';
import { logWriter } from './log-writer';
import { isRunningInContainer, networkIps, SYSTEM_NAME } from './system-info';

const GREEN = '\x1b[32m';
const BOLD = '\x1b[1m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

function write(text: string): void {
  logWriter.write(text);
}

function joinHostPort(host: string, port: string | number): string {
  return host.includes(':') ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
}

function parseIp(value: string): 'none' | 'v4' | 'v6' {
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(value)) return 'v4';
  if (value.includes(':')) return 'v6';
  return 'none';
}

function isUnspecified(value: string): boolean {
  return value === '0.0.0.0' || value === '::';
}

function isLoopback(value: string): boolean {
  return value === '::1' || (parseIp(value) === 'v4' && value.startsWith('127.'));
}

export function logStartupSuccess(startTime: number, sessionCookieSecure: boolean, host: string, port: string): void {
  const durationMs = Math.max(0, Math.trunc(Date.now() - startTime));
  if (!sessionCookieSecure) {
    write('\n');
    write(sprintf('  %s%s%s\n', YELLOW, logText('Warning: Refresh cookie is not secure and refresh/logout Origin validation is disabled. Please set SESSION_COOKIE_SECURE=true in production.'), RESET));
    write('\n');
  }

  write('\n');
  write(sprintf('  %s%s %s%s  %s\n', GREEN, SYSTEM_NAME, VERSION, RESET, logText('ready in %d ms', durationMs)));
  write('\n');

  // `net.ParseIP` leaves a hostname nil, and a nil IP is
  // neither unspecified nor loopback, so `HOST=localhost` prints its own address
  // labelled `Network:` rather than falling back to the interface list.
  if (host !== '' && !isUnspecified(host)) {
    const label = isLoopback(host) ? logText('Local:') : logText('Network:');
    write(sprintf('  ➜  %s%-8s%s http://%s/\n', BOLD, label, RESET, joinHostPort(host, port)));
    write('\n');
    return;
  }

  if (!isRunningInContainer()) {
    write(sprintf('  ➜  %s%-8s%s http://localhost:%s/\n', BOLD, logText('Local:'), RESET, port));
  }
  for (const ip of networkIps()) {
    write(sprintf('  ➜  %s%-8s%s http://%s/\n', BOLD, logText('Network:'), RESET, joinHostPort(ip, port)));
  }
  write('\n');
}
