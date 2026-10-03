import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCockpitDatabase } from '../src/core/database.mjs';
import { registerProject } from '../src/core/projects.mjs';
import { createPullRequestMonitor, parseGitHubRepository } from '../src/core/pull-request-monitor.mjs';
import { git as safeGit, probeGitWorktree } from '../src/git/probe.mjs';

const git = (cwd, args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', windowsHide: true, shell: false, timeout: 10_000,
  maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const pr = (number = 1, options = {}) => ({
  number, url: `https://github.com/team/project/pull/${number}`,
  baseRefName: 'main', headRefName: `feature/${number}`, isDraft: false, ...options,
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

// Deadline tests isolate the monitor's timer from Windows process startup.
// The directory and .git identities still come from the real registered fixture.
function fixtureGitMetadata(cwd, args) {
  if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { stdout: cwd };
  if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return { stdout: '.git' };
  if (args.length === 1 && args[0] === 'remote') return { stdout: 'origin' };
  if (args[0] === 'symbolic-ref') return { stdout: 'main' };
  if (args[0] === 'config' && args[1] === '--get' && args[2] === 'branch.main.remote') return { exitCode: 1, stdout: '' };
  if (args[0] === 'config' && args[1] === '--get-all' && args[2] === 'remote.origin.url') return { stdout: 'https://github.com/team/project.git' };
  throw new Error(`Unexpected fixture Git command: ${args.join(' ')}`);
}

async function fixture(t, { count = 1 } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ugk-pr-monitor-')));
  const db = openCockpitDatabase(path.join(root, 'cockpit.db'));
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const projects = [];
  for (let i = 0; i < count; i += 1) {
    const cwd = path.join(root, `project-${i}`);
    git(root, ['init', '--initial-branch=main', cwd]);
    git(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'fixture']);
    git(cwd, ['remote', 'add', 'origin', 'https://github.com/team/project.git']);
    writeFileSync(path.join(cwd, 'untracked.txt'), 'preserve existing changes\n');
    const observation = await probeGitWorktree(cwd);
    const registered = registerProject(db, {
      commandId: `register-pr-monitor-${i}`, name: `PR Project ${i}`,
      observation, authorizedRoot: cwd,
    });
    assert.equal(registered.ok, true);
    projects.push({ cwd: observation.canonicalPath, projectId: registered.projectId });
  }
  function monitor(options = {}) {
    const instance = createPullRequestMonitor({ db, runGh: async () => JSON.stringify([pr()]), ...options });
    t.after(() => instance.close());
    return instance;
  }
  return { root, db, projects, ...projects[0], monitor };
}

test('GitHub identities accept HTTPS/SSH and reject unsupported destinations without exposing credentials', () => {
  for (const remote of ['https://github.com/Team/Project.git', 'git@github.com:team/project.git', 'ssh://git@github.com/team/project.git']) {
    assert.equal(parseGitHubRepository(remote), 'team/project');
  }
  for (const remote of ['ext::run arbitrary', 'https://elsewhere.invalid/team/project', 'file:///tmp/repo',
    'https://secret:token@github.com/team/project.git', 'https://github.com/team/project?token=secret',
    'ssh://git@github.com:2222/team/project', 'https://github.com/team/../other',
    'https://github.com/team/--repo=other', 'https://github.com/team/project.git/']) {
    assert.throws(() => parseGitHubRepository(remote), (error) => error.code === 'GITHUB_REMOTE_UNSUPPORTED' && !error.message.includes('secret'));
  }
});

test('all open PRs including drafts and other target branches are queried without changing local Git', async (t) => {
  const f = await fixture(t);
  const calls = [];
  const before = git(f.cwd, ['status', '--porcelain=v1']);
  const monitor = f.monitor({ runGh: async (args, options) => {
    calls.push({ args, options });
    return JSON.stringify([pr(1, { title: '修复项目卡片显示' }), pr(2, { baseRefName: 'release/next', isDraft: true })]);
  } });
  assert.equal(monitor.peek(f.projectId).hasOpenPullRequests, null);
  const result = await monitor.read(f.projectId);
  assert.equal(result.state, 'open');
  assert.equal(result.hasOpenPullRequests, true);
  assert.equal(result.openCount, 2);
  assert.equal(result.remote, 'origin');
  assert.equal(result.repository, 'team/project');
  assert.equal(result.truncated, false);
  assert.equal(result.stale, false);
  assert.equal(result.pullRequests[0].title, '修复项目卡片显示');
  assert.equal(result.pullRequests[1].title, null);
  assert.equal(result.pullRequests[1].isDraft, true);
  assert.equal(result.pullRequests[1].baseRefName, 'release/next');
  assert.deepEqual(calls[0].args, ['pr', 'list', '--repo', 'github.com/team/project', '--state', 'open', '--limit', '101', '--json', 'number,title,url,baseRefName,headRefName,isDraft']);
  assert.equal(calls[0].options.cwd, f.cwd);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(calls[0].options.timeout > 0 && calls[0].options.maxBuffer > 0);
  assert.equal(git(f.cwd, ['status', '--porcelain=v1']), before);
});

test('PR titles remain optional bounded display text and malformed metadata does not invalidate open PR identities', async (t) => {
  const f = await fixture(t);
  const markup = '<img src=x onerror=alert(1)> literal title';
  const monitor = f.monitor({ runGh: async () => JSON.stringify([
    pr(1, { title: ' \n显示\t 标题\x00\u202e\u2066\u2069 ' }),
    pr(2, { title: 42 }), pr(3, { title: { text: 'not a title' } }),
    pr(4, { title: '💡'.repeat(350) }), pr(5),
    pr(6, { title: ' \t\r\n ' }), pr(7, { title: markup }),
  ]) });
  const result = await monitor.read(f.projectId);
  assert.equal(result.state, 'open');
  assert.equal(result.openCount, 7);
  assert.equal(result.pullRequests[0].title, '显示 标题');
  for (const index of [1, 2, 4, 5]) assert.equal(result.pullRequests[index].title, null);
  assert.equal(Array.from(result.pullRequests[3].title).length, 300);
  assert.equal(result.pullRequests[3].title, `${'💡'.repeat(299)}…`);
  assert.equal(result.pullRequests[6].title, markup);
  assert.equal(monitor.peek(f.projectId).pullRequests[0].title, '显示 标题');
});

test('empty verified responses are clear; limited lists preserve an honest lower bound', async (t) => {
  const f = await fixture(t);
  let data = [];
  const monitor = f.monitor({ runGh: async () => JSON.stringify(data) });
  const clear = await monitor.read(f.projectId);
  assert.equal(clear.state, 'clear');
  assert.equal(clear.hasOpenPullRequests, false);
  assert.equal(clear.openCount, 0);
  assert.ok(clear.checkedAt);
  data = Array.from({ length: 101 }, (_, i) => pr(i + 1));
  const many = await monitor.read(f.projectId, { force: true });
  assert.equal(many.state, 'open');
  assert.equal(many.openCount, 101);
  assert.equal(many.truncated, true);
  assert.equal(many.pullRequests.length, 100);
});

test('TTL, forced single-flight and failure backoff retain only labelled previous results', async (t) => {
  const f = await fixture(t);
  let clock = 1_000;
  let calls = 0;
  let error;
  let blocked;
  let started;
  const monitor = f.monitor({ clock: () => clock, ttlMs: 3_000, retryBaseMs: 1_000, retryMaxMs: 10_000,
    runGh: async () => {
      calls += 1;
      started?.resolve();
      if (blocked) await blocked.promise;
      if (error) throw error;
      return JSON.stringify([pr()]);
    },
  });
  await monitor.read(f.projectId);
  await monitor.read(f.projectId);
  assert.equal(calls, 1);
  started = deferred();
  blocked = deferred();
  const force = monitor.read(f.projectId, { force: true });
  assert.equal(force, monitor.read(f.projectId, { force: true }));
  await started.promise;
  assert.equal(monitor.peek(f.projectId).state, 'checking');
  blocked.resolve();
  await force;
  blocked = null;
  clock = 5_000;
  assert.equal(monitor.peek(f.projectId).stale, true);
  error = Object.assign(new Error('token=secret'), { stderr: 'network token=secret' });
  const unavailable = await monitor.read(f.projectId);
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.hasOpenPullRequests, true);
  assert.equal(unavailable.openCount, 1);
  assert.equal(unavailable.stale, true);
  assert.equal(unavailable.checkedAt, new Date(1_000).toISOString());
  assert.doesNotMatch(JSON.stringify(unavailable), /secret/);
  await monitor.read(f.projectId);
  assert.equal(calls, 3);
  clock += 1_000;
  await monitor.read(f.projectId);
  assert.equal(calls, 4);
  assert.equal(monitor.peek(f.projectId).nextCheckAt, new Date(clock + 2_000).toISOString());
});

test('unqueried, unauthenticated, malformed and oversized results never become clear', async (t) => {
  const f = await fixture(t);
  for (const [response, code] of [
    [new Error('private diagnostic'), 'PR_CHECK_FAILED'],
    [Object.assign(new Error('secret'), { code: 4 }), 'GITHUB_AUTHENTICATION_FAILED'],
    [Object.assign(new Error('secret'), { code: 'ETIMEDOUT' }), 'PR_CHECK_TIMEOUT'],
    [Object.assign(new Error('secret'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 'PR_CHECK_OUTPUT_LIMIT'],
    ['{}', 'PR_CHECK_INVALID_RESPONSE'], ['garbage token=secret', 'PR_CHECK_INVALID_RESPONSE'],
    [JSON.stringify([pr(1, { url: 'https://github.com/other/project/pull/1' })]), 'PR_CHECK_INVALID_RESPONSE'],
    [JSON.stringify([pr(1), pr(1)]), 'PR_CHECK_INVALID_RESPONSE'],
    [JSON.stringify(Array.from({ length: 102 }, (_, i) => pr(i + 1))), 'PR_CHECK_INVALID_RESPONSE'],
  ]) {
    const monitor = f.monitor({ runGh: async () => { if (response instanceof Error) throw response; return response; } });
    const result = await monitor.read(f.projectId);
    assert.equal(result.code, code);
    assert.equal(result.state, 'unavailable');
    assert.equal(result.hasOpenPullRequests, null);
    assert.equal(result.openCount, null);
    assert.equal(result.checkedAt, null);
    assert.doesNotMatch(JSON.stringify(result), /secret|private diagnostic/);
  }
});

test('multi-remote ambiguity needs tracking; non-GitHub and missing remotes stay unsupported', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const monitor = f.monitor({ runGh: async () => { calls += 1; return '[]'; } });
  git(f.cwd, ['remote', 'add', 'upstream', 'git@github.com:other/project.git']);
  assert.equal((await monitor.read(f.projectId)).code, 'GITHUB_REMOTE_AMBIGUOUS');
  assert.equal(calls, 0);
  git(f.cwd, ['config', 'branch.main.remote', 'upstream']);
  git(f.cwd, ['config', 'branch.main.merge', 'refs/heads/main']);
  assert.equal((await monitor.read(f.projectId, { force: true })).repository, 'other/project');
  git(f.cwd, ['remote', 'set-url', 'upstream', 'https://gitlab.com/other/project.git']);
  const unsupported = await monitor.read(f.projectId, { force: true });
  assert.equal(unsupported.state, 'unsupported');
  assert.equal(unsupported.code, 'GITHUB_REMOTE_UNSUPPORTED');
  assert.equal(unsupported.hasOpenPullRequests, null);
  git(f.cwd, ['remote', 'remove', 'upstream']);
  git(f.cwd, ['remote', 'remove', 'origin']);
  assert.equal((await monitor.read(f.projectId, { force: true })).code, 'GITHUB_REMOTE_MISSING');
});

test('remote changes discard previous positives even when the new GitHub query fails', async (t) => {
  const f = await fixture(t);
  let error = false;
  const monitor = f.monitor({ runGh: async () => { if (error) throw new Error('cannot query'); return JSON.stringify([pr()]); } });
  assert.equal((await monitor.read(f.projectId)).hasOpenPullRequests, true);
  git(f.cwd, ['remote', 'set-url', 'origin', 'https://github.com/new/project.git']);
  error = true;
  const changed = await monitor.read(f.projectId, { force: true });
  assert.equal(changed.state, 'unavailable');
  assert.equal(changed.hasOpenPullRequests, null);
  assert.equal(changed.repository, null);
  assert.equal(changed.checkedAt, null);
  const during = f.monitor({ runGh: async () => {
    git(f.cwd, ['remote', 'set-url', 'origin', 'https://github.com/third/project.git']);
    return JSON.stringify([pr(1, { url: 'https://github.com/new/project/pull/1' })]);
  } });
  const raced = await during.read(f.projectId);
  assert.equal(raced.code, 'GITHUB_REMOTE_CHANGED');
  assert.equal(raced.hasOpenPullRequests, null);
});

test('registered identity changes invalidate peek and block GitHub reads; removed projects do not query', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const monitor = f.monitor({ runGh: async () => { calls += 1; return JSON.stringify([pr()]); } });
  await monitor.read(f.projectId);
  f.db.prepare('UPDATE worktrees SET identity_fingerprint = ? WHERE canonical_path = ?').run('f'.repeat(64), f.cwd);
  assert.equal(monitor.peek(f.projectId).hasOpenPullRequests, null);
  const changed = await monitor.read(f.projectId);
  assert.equal(changed.code, 'PROJECT_LOCATION_CHANGED');
  assert.equal(calls, 1);
  f.db.prepare('UPDATE projects SET removed_at = ? WHERE id = ?').run(new Date().toISOString(), f.projectId);
  assert.equal(monitor.peek(f.projectId).code, 'PROJECT_NOT_FOUND');
  assert.equal((await monitor.read(f.projectId)).hasOpenPullRequests, null);
  assert.equal(calls, 1);
});

test('hostile repository helpers are refused before querying or executing them', async (t) => {
  const f = await fixture(t);
  const marker = path.join(f.cwd, 'helper-ran');
  const helper = process.platform === 'win32' ? `cmd /c echo unsafe > "${marker}"` : `sh -c 'touch "${marker}"'`;
  git(f.cwd, ['config', 'filter.evil.clean', helper]);
  writeFileSync(path.join(f.cwd, '.gitattributes'), '*.txt filter=evil\n');
  let calls = 0;
  const monitor = f.monitor({ runGh: async () => { calls += 1; return '[]'; } });
  const result = await monitor.read(f.projectId);
  assert.equal(result.code, 'GIT_CONFIGURATION_UNSUPPORTED');
  assert.equal(result.hasOpenPullRequests, null);
  assert.equal(calls, 0);
  assert.equal(existsSync(marker), false);
});

test('global concurrency is bounded and queued jobs start as earlier reads finish', async (t) => {
  const f = await fixture(t, { count: 3 });
  const bothStarted = deferred();
  const gates = [];
  let active = 0;
  let peak = 0;
  const monitor = f.monitor({ maxConcurrency: 2, runGh: async () => {
    active += 1;
    peak = Math.max(peak, active);
    const gate = deferred();
    gates.push(gate);
    if (gates.length === 2) bothStarted.resolve();
    await gate.promise;
    active -= 1;
    return '[]';
  } });
  const checks = f.projects.map((project) => monitor.read(project.projectId));
  await bothStarted.promise;
  assert.equal(gates.length, 2);
  gates[0].resolve();
  gates[1].resolve();
  await Promise.all(checks.slice(0, 2));
  // resolveTarget runs asynchronously before the newly admitted CLI starts.
  const thirdStarted = deferred();
  const interval = setInterval(() => { if (gates.length === 3) { clearInterval(interval); thirdStarted.resolve(); } }, 5);
  t.after(() => clearInterval(interval));
  await thirdStarted.promise;
  gates[2].resolve();
  await checks[2];
  assert.equal(peak, 2);
});

test('forced reads promote existing queued work without duplicating it', async (t) => {
  const f = await fixture(t, { count: 3 });
  const firstStarted = deferred();
  const firstGate = deferred();
  const order = [];
  const monitor = f.monitor({ maxConcurrency: 1, runGh: async (args, options) => {
    order.push(options.cwd);
    if (order.length === 1) { firstStarted.resolve(); await firstGate.promise; }
    return '[]';
  } });
  const checks = f.projects.map((project) => monitor.read(project.projectId));
  await firstStarted.promise;
  assert.equal(monitor.read(f.projects[2].projectId, { force: true }), checks[2]);
  firstGate.resolve();
  await Promise.all(checks);
  assert.deepEqual(order, [f.projects[0].cwd, f.projects[2].cwd, f.projects[1].cwd]);
});

test('one operation deadline covers Git preparation, GitHub and final verification', async (t) => {
  const f = await fixture(t);
  let ghCalls = 0;
  const signals = [];
  const monitor = f.monitor({ timeoutMs: 140, assertAllowed: async () => {}, runGit: async (cwd, args, options) => {
    signals.push(options.signal);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 20);
      options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
    });
    return fixtureGitMetadata(cwd, args);
  }, runGh: async () => {
    ghCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return '[]';
  } });
  const startedAt = Date.now();
  const result = await monitor.read(f.projectId);
  assert.equal(result.code, 'PR_CHECK_TIMEOUT');
  assert.equal(result.hasOpenPullRequests, null);
  assert.equal(ghCalls, 1);
  assert.ok(Date.now() - startedAt < 500);
  assert.ok(signals.length > 0 && signals.every((signal) => signal === signals[0] && signal.aborted));
});

test('the real operation deadline keeps a validated previous positive as explicitly stale history', async (t) => {
  const f = await fixture(t);
  let blocked = false;
  let aborted = false;
  const monitor = f.monitor({ timeoutMs: 1_200, assertAllowed: async () => {}, runGit: async (cwd, args) => fixtureGitMetadata(cwd, args), runGh: async (args, options) => {
    if (blocked) {
      await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
        aborted = true; reject(options.signal.reason);
      }, { once: true }));
    }
    return JSON.stringify([pr()]);
  } });
  const success = await monitor.read(f.projectId);
  assert.equal(success.state, 'open');
  blocked = true;
  const timeout = await monitor.read(f.projectId, { force: true });
  assert.equal(aborted, true);
  assert.equal(timeout.code, 'PR_CHECK_TIMEOUT');
  assert.equal(timeout.state, 'unavailable');
  assert.equal(timeout.hasOpenPullRequests, true);
  assert.equal(timeout.openCount, 1);
  assert.equal(timeout.repository, success.repository);
  assert.equal(timeout.checkedAt, success.checkedAt);
  assert.equal(timeout.stale, true);
});

test('close during initial or final Git inspection cancels that stage and drains without later database reads', async (t) => {
  for (const phase of ['initial', 'final']) {
    const f = await fixture(t);
    const started = deferred();
    let ghCalls = 0;
    let reads = 0;
    let aborted = false;
    const monitor = f.monitor({ db: { prepare(sql) { reads += 1; return f.db.prepare(sql); } },
      runGit: async (cwd, args, options) => {
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel' && (phase === 'initial' || ghCalls > 0)) {
          started.resolve();
          await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
            aborted = true; reject(options.signal.reason);
          }, { once: true }));
        }
        return safeGit(cwd, args, options);
      },
      runGh: async () => { ghCalls += 1; return '[]'; },
    });
    const read = monitor.read(f.projectId);
    await started.promise;
    const closing = monitor.close();
    f.db.close();
    const readsAtClose = reads;
    await closing;
    const result = await read;
    assert.equal(result.code, 'PR_MONITOR_CLOSED');
    assert.equal(aborted, true);
    assert.equal(ghCalls, phase === 'initial' ? 0 : 1);
    assert.equal(reads, readsAtClose);
  }
});

test('close aborts active GitHub reads, rejects queued work and never accesses a closed database', async (t) => {
  const f = await fixture(t, { count: 2 });
  const started = deferred();
  let reads = 0;
  let calls = 0;
  const monitor = f.monitor({ maxConcurrency: 1, db: { prepare(sql) { reads += 1; return f.db.prepare(sql); } },
    runGh: async (args, options) => {
      calls += 1;
      started.resolve();
      await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
      return '[]';
    },
  });
  const active = monitor.read(f.projects[0].projectId);
  const queued = monitor.read(f.projects[1].projectId);
  await started.promise;
  const closing = monitor.close();
  f.db.close();
  const readsAtClose = reads;
  await closing;
  assert.equal((await active).code, 'PR_MONITOR_CLOSED');
  assert.equal((await queued).code, 'PR_MONITOR_CLOSED');
  assert.equal(monitor.peek(f.projectId).code, 'PR_MONITOR_CLOSED');
  assert.equal((await monitor.read(f.projectId)).code, 'PR_MONITOR_CLOSED');
  assert.equal(calls, 1);
  assert.equal(reads, readsAtClose);
});
