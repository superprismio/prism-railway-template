import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sweepStaleScratch, withRuntimeScratch } from './runtime-scratch.js';

test('scratch maintenance skips active attempts, fresh directories, symlinks, and unrelated entries', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-scratch-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scratch = path.join(root, 'scratch');
  const outside = path.join(root, 'outside');
  await fs.mkdir(scratch);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'retain.txt'), 'persistent');
  const old = await fs.mkdtemp(path.join(scratch, 'prism-attempt-'));
  await fs.symlink(outside, path.join(old, 'linked'), 'dir');
  const fresh = await fs.mkdtemp(path.join(scratch, 'prism-attempt-'));
  const cutoff = Date.now() + 60_000;
  const future = new Date(cutoff + 60_000);
  await fs.utimes(fresh, future, future);

  const unrelated = path.join(scratch, 'unrelated');
  await fs.mkdir(unrelated);
  const symlink = path.join(scratch, 'prism-attempt-ABC123');
  await fs.symlink(outside, symlink, 'dir');

  await withRuntimeScratch(async (active) => {
    assert.equal(await sweepStaleScratch(scratch, cutoff), 1);
    await assert.rejects(fs.access(old), { code: 'ENOENT' });
    assert.ok((await fs.lstat(active)).isDirectory());
    assert.ok((await fs.lstat(fresh)).isDirectory());
    assert.ok((await fs.lstat(unrelated)).isDirectory());
    assert.ok((await fs.lstat(symlink)).isSymbolicLink());
    assert.equal(await fs.readFile(path.join(outside, 'retain.txt'), 'utf8'), 'persistent');
  }, scratch);
});

test('scratch rejects a symlink configured as the root', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-scratch-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outside = path.join(root, 'outside');
  await fs.mkdir(outside);
  const symlink = path.join(root, 'symlink');
  await fs.symlink(outside, symlink, 'dir');
  await assert.rejects(withRuntimeScratch(async () => assert.fail('ran with a symlink root'), symlink), {
    code: 'RUNTIME_SCRATCH_ROOT_UNSAFE',
  });
  assert.deepEqual(await fs.readdir(outside), []);
});
