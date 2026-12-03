/**
 * The host facts the original implementation gateway reads in: the LAN addresses it
 * prints at startup and whether it is inside a container.
 */

import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

export const SYSTEM_NAME = 'New API';

export function networkIps(): string[] {
  const out: string[] = [];
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.internal || address.family !== 'IPv4') continue;
      if (address.address.startsWith('10.') || address.address.startsWith('172.') || address.address.startsWith('192.168.')) {
        out.push(address.address);
      }
    }
  }
  return out;
}

export function isRunningInContainer(): boolean {
  if (existsSync('/.dockerenv')) return true;
  try {
    const content = readFileSync('/proc/1/cgroup', 'utf8');
    return ['docker', 'containerd', 'kubepods', '/lxc/'].some((marker) => content.includes(marker));
  } catch {
    return false;
  }
}
