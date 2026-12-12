import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { git } from '../src/git/probe.mjs';
import { runGit } from '../src/git/delivery-ops.mjs';

test('a Git deadline is distinct from explicit cancellation and a normal nonzero exit', async () => {
  // No -w. Git waits on its open stdin without writing or relying on a
  // network share or a particular machine's process startup speed.
  const waitForInput = ['hash-object', '--stdin'];
  for (const execute of [git, runGit]) {
    await assert.rejects(execute(os.tmpdir(), waitForInput, { timeoutMs: 200 }), (error) => {
      assert.equal(error.code, 'GIT_COMMAND_TIMEOUT');
      assert.doesNotMatch(error.message, /hash-object|--stdin/);
      return true;
    });
    await assert.rejects(execute(os.tmpdir(), ['--not-a-real-git-option']), (error) => {
      assert.equal(typeof error.code, 'number');
      return true;
    });
    await assert.rejects(execute(os.tmpdir(), waitForInput, { signal: AbortSignal.abort() }), { code: 'ABORT_ERR' });
    const controller = new AbortController();
    const pending = execute(os.tmpdir(), waitForInput, { signal: controller.signal, timeoutMs: 2_000 });
    const timer = setTimeout(() => controller.abort(), 100);
    try { await assert.rejects(pending, { code: 'ABORT_ERR' }); }
    finally { clearTimeout(timer); }
  }
  const payload = Buffer.from('hello\n');
  const input = ['hash-object', '--stdin'];
  await assert.rejects(runGit(os.tmpdir(), input, {
    signal: AbortSignal.abort(), stdin: payload,
  }), { code: 'ABORT_ERR' });
  const result = await runGit(os.tmpdir(), input, { stdin: payload });
  assert.equal(result.stdout, 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('git() maps stdio maxBuffer overflow to the diagnosable GIT_BUFFER_LIMIT_EXCEEDED code', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ugk-probe-buffer-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const gitSync = (args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' });
  gitSync(['init', '-b', 'main']);
  gitSync(['config', 'user.name', 'Probe']);
  gitSync(['config', 'user.email', 'probe@localhost']);
  writeFileSync(path.join(root, 'long-output.txt'), 'x'.repeat(4096));
  gitSync(['add', '.']);
  gitSync(['commit', '-m', 'first']);

  await assert.rejects(
    git(root, ['show', 'HEAD', '--stat'], { maxBuffer: 64 }),
    { code: 'GIT_BUFFER_LIMIT_EXCEEDED' },
  );
});
