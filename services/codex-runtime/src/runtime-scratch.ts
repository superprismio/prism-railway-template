import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

const attemptPrefix = 'prism-attempt-';
const attemptName = /^prism-attempt-[a-zA-Z0-9]{6}$/;
const activeAttempts = new Set<string>();
const reportIntervalMs = 15 * 60_000;
const maxSampleEntries = 20_000;
const maxSampleDepth = 24;

function warn(operation: string, error: unknown) {
  console.warn(`[codex-runtime] scratch ${operation} failed`, (error as NodeJS.ErrnoException).code ?? 'unknown');
}

async function ensureScratchRoot(root: string) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) {
    throw Object.assign(new Error('RUNTIME_SCRATCH_ROOT_UNSAFE'), { code: 'RUNTIME_SCRATCH_ROOT_UNSAFE' });
  }
}

export async function withRuntimeScratch<T>(run: (directory: string) => Promise<T>, root = config.runtimeScratchRoot) {
  await ensureScratchRoot(root);
  const directory = await fs.mkdtemp(path.join(root, attemptPrefix));
  activeAttempts.add(directory);
  try {
    return await run(directory);
  } finally {
    try {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      warn('cleanup', error);
    } finally {
      activeAttempts.delete(directory);
    }
  }
}

export function runtimeScratchEnvironment(directory: string): Record<string, string> {
  const cache = path.join(directory, 'cache');
  const npmCache = path.join(cache, 'npm');
  return {
    TMPDIR: directory,
    TMP: directory,
    TEMP: directory,
    XDG_CACHE_HOME: cache,
    NPM_CONFIG_CACHE: npmCache,
    npm_config_cache: npmCache,
    NODE_COMPILE_CACHE: path.join(cache, 'node'),
  };
}

export async function sweepStaleScratch(root: string, staleBefore: number) {
  await ensureScratchRoot(root);
  let removed = 0;
  let inspected = 0;
  const directory = await fs.opendir(root);
  for await (const entry of directory) {
    if (++inspected > maxSampleEntries) {
      console.warn('[codex-runtime] scratch stale cleanup reached its directory sample limit');
      break;
    }
    const candidate = path.join(root, entry.name);
    if (!entry.isDirectory() || !attemptName.test(entry.name) || activeAttempts.has(candidate)) continue;
    try {
      const stat = await fs.lstat(candidate);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
      if (Math.max(stat.mtimeMs, stat.birthtimeMs) >= staleBefore) continue;
      await fs.rm(candidate, { recursive: true, force: true, maxRetries: 3 });
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn('stale cleanup', error);
    }
  }
  return removed;
}

async function sampleEntries(directory: string, limit: number) {
  let entries = 0;
  let capped = false;
  async function visit(candidate: string, depth: number) {
    const stream = await fs.opendir(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (!stream) return;
    for await (const entry of stream) {
      entries += 1;
      if (entries >= limit) {
        capped = true;
        return;
      }
      if (entry.isDirectory()) {
        if (depth < maxSampleDepth) await visit(path.join(candidate, entry.name), depth + 1);
        else capped = true;
        if (entries >= limit) return;
      }
    }
  }
  await visit(directory, 0);
  return { entries, capped };
}

export async function inspectScratchStorage(paths: Record<string, string>, sampleLimit = maxSampleEntries) {
  const samples: Record<string, Awaited<ReturnType<typeof sampleEntries>>> = {};
  const filesystems = new Map<number, { locations: string[]; freeBytes: number; low: boolean }>();
  for (const [name, directory] of Object.entries(paths)) {
    const stat = await fs.stat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) continue;
    samples[name] = await sampleEntries(directory, sampleLimit);
    const existing = filesystems.get(stat.dev);
    if (existing) {
      existing.locations.push(name);
      continue;
    }
    const space = await fs.statfs(directory);
    filesystems.set(stat.dev, {
      locations: [name],
      freeBytes: space.bavail * space.bsize,
      low: space.bavail < space.blocks * 0.1 || (space.files > 0 && space.ffree < space.files * 0.1),
    });
  }
  return {
    samples,
    filesystems: [...filesystems.values()],
    cappedLocations: Object.keys(samples).filter((name) => samples[name].capped),
  };
}

export function startRuntimeScratchMaintenance() {
  const root = config.runtimeScratchRoot;
  const staleAge = Math.max(24 * 60 * 60_000, config.codexRuntimeMaxDurationMs + 60 * 60_000);
  let running = false;

  const maintain = async () => {
    if (running) return;
    running = true;
    try {
      const removed = await sweepStaleScratch(root, Date.now() - staleAge);
      const storage = await inspectScratchStorage({
        scratch: root,
        temp: os.tmpdir(),
        workspace: config.codexWorkspaceRoot,
        homeCache: path.join(os.homedir(), '.cache'),
        npmCache: path.join(os.homedir(), '.npm'),
      });
      console.log('[codex-runtime] scratch usage', JSON.stringify({ ...storage, removed, active: activeAttempts.size }));
      if (storage.cappedLocations.length) {
        console.warn('[codex-runtime] scratch file count sample capped', storage.cappedLocations.join(', '));
      }
      for (const filesystem of storage.filesystems) {
        if (filesystem.low) {
          console.warn('[codex-runtime] scratch filesystem is below 10% free space or inodes', filesystem.locations.join(', '));
        }
      }
    } catch (error) {
      warn('maintenance', error);
    } finally {
      running = false;
    }
  };

  void maintain();
  setInterval(() => void maintain(), reportIntervalMs).unref();
}
