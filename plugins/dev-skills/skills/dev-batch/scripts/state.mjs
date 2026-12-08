import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const read = path => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
export const readJson = (path, fallback = null) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };

export function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export const writeJson = (path, value) => writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
export const saveDisplay = (dir, display) => writeJson(join(dir, 'coordinator-display.json'), { selection: randomUUID(), ...display });
export const saveCoordinator = (dir, route) => writeJson(join(dir, 'coordinator.json'), route);

// The caller holds the lease or its join mutex. Preserve the live loop's generation and PID.
export function recordRoute(dir, route) {
  saveCoordinator(dir, route);
  const path = join(dir, 'lease.json');
  const lease = readJson(path);
  if (lease) writeJson(path, { ...lease, alias: route.alias, coordinator: route.coordinator });
}
