import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCockpitDatabase } from '../src/core/database.mjs';
import { registerProject, worktreeIdFor } from '../src/core/projects.mjs';
import { createDevelopmentSpace, readDevelopmentSpace } from '../src/core/spaces.mjs';
import { startWriteRun } from '../src/core/runs.mjs';
import {

  readSubmissionAttempt,
  submitDevelopmentSpace,
} from '../src/core/submission-service.mjs';
import { probeGitWorktree } from '../src/git/probe.mjs';
import { pushSubmissionBranch } from '../src/git/submit-ops.mjs';
import {
  assertCleanDriverRunsHere,
  assertDriverAttributeBound,
  hostileDriverBody,
} from '../scripts/test-support/hostile-driver.mjs';

// Fixture git must observe the same config contract as the product
// (safeGitEnvironment strips system/global git config): a runner whose
// ambient autocrlf smudges checkouts would otherwise leave phantom
// modifications that only the product's no-config git can see.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';

const git = (cwd, args) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

function snapshot(observation) {
  return {
    head: observation.after.head,
    branch: observation.after.branch,
    indexFingerprint: observation.after.indexFingerprint,
    worktreeFingerprint: observation.after.worktreeFingerprint,
    repositoryIdentity: observation.repositoryIdentity,
    worktreeIdentity: observation.worktreeIdentity,
    headRelation: 'same',
    coherence: observation.coherence,
    observedAt: observation.observedAt,
  };
}

async function fixture(t, { withRemote = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ugk-submit-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const mainPath = path.join(root, 'main');
  const spacePath = path.join(root, 'space');
  const remotePath = path.join(root, 'remote.git');
  git(root, ['init', '--bare', remotePath]);
  git(root, ['init', '-b', 'main', mainPath]);
  git(mainPath, ['config', 'user.name', 'UGK Test']);
  git(mainPath, ['config', 'user.email', 'ugk@example.invalid']);
  writeFileSync(path.join(mainPath, 'README.md'), 'seed\n');
  git(mainPath, ['add', 'README.md']);
  git(mainPath, ['commit', '-m', 'seed']);
  if (withRemote) {
    git(mainPath, ['remote', 'add', 'origin', remotePath]);
    git(mainPath, ['push', '--set-upstream', 'origin', 'main']);
  }
  git(mainPath, ['worktree', 'add', '-b', 'cockpit/work/submit-test', spacePath, 'HEAD']);

  db = openCockpitDatabase(path.join(root, 'cockpit.db'));
  const mainObservation = await probeGitWorktree(mainPath);
  const sourceObservation = await probeGitWorktree(spacePath);
  const registered = registerProject(db, {
    commandId: 'register-submit-project',
    name: 'Submit Project',
    observation: mainObservation,
    authorizedRoot: mainPath,
  });
  assert.equal(registered.ok, true);
  const sourceWorktreeId = worktreeIdFor(sourceObservation.worktreeIdentity);
  const createdSpace = createDevelopmentSpace(db, {
    commandId: 'create-submit-space',
    projectId: registered.projectId,
    name: 'Submit Space',
    branch: sourceObservation.after.branch,
    baseCommit: sourceObservation.after.head,
    worktreeId: sourceWorktreeId,
    canonicalPath: sourceObservation.canonicalPath,
    repositoryIdentity: sourceObservation.repositoryIdentity,
    worktreeIdentity: sourceObservation.worktreeIdentity,
  });
  assert.equal(createdSpace.ok, true);

  const sessionId = 'session-submit-test';
  const timestamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO assignments (
      id, project_id, worktree_id, agent_id, task_id, scope_json,
      status, revision, session_id, created_at, updated_at
    ) VALUES (?, ?, ?, 'Codex', 'Implement feature', '{"mode":"write"}',
      'active', 2, ?, ?, ?)
  `).run('assignment-submit-test', registered.projectId, sourceWorktreeId, sessionId, timestamp, timestamp);
  const started = startWriteRun(db, {
    commandId: 'start-submit-run',
    runId: sessionId,
    worktreeId: sourceWorktreeId,
    canonicalPath: sourceObservation.canonicalPath,
    repositoryIdentity: sourceObservation.repositoryIdentity,
    worktreeIdentity: sourceObservation.worktreeIdentity,
    agentClaim: 'Codex',
    goal: 'Implement feature',
    baseline: snapshot(sourceObservation),
  });
  assert.equal(started.ok, true);

  return {
    root,
    db,
    mainPath,
    spacePath,
    remotePath,
    projectId: registered.projectId,
    spaceId: createdSpace.spaceId,
    sourceWorktreeId,
    sessionId,
    baseHead: sourceObservation.after.head,
    branch: sourceObservation.after.branch,
  };
}

test('transfer freeze rechecks before stage, commit and push', async (t) => {
  for (const frozenAt of ['stage', 'commit', 'push']) {
    const f = await fixture(t);
    writeFileSync(path.join(f.spacePath, 'freeze.txt'), 'preserved\n');
    let frozen = false;
    let stages = 0;
    let commits = 0;
    let pushes = 0;
    const result = await submitDevelopmentSpace(f.db, {
      commandId: `freeze-${frozenAt}`, sessionId: f.sessionId, expectedRevision: 2, summary: '冻结边界',
    }, {
      assertSessionWrite() {
        if (frozen) throw Object.assign(new Error('frozen'), { code: 'CONVERSATION_BINDING_CONFLICT' });
      },
      ensureLocalCommitIdentity: async () => { frozen = frozenAt === 'stage'; return { name: 'Test', email: 'test@example.invalid' }; },
      stageAllChanges: async () => { stages += 1; frozen = frozenAt === 'commit'; },
      createSubmissionCommit: async () => { commits += 1; git(f.spacePath, ['add', '.']); git(f.spacePath, ['commit', '-m', `test\n\nUGK-Cockpit-Command: freeze-${frozenAt}`]); },
      faultInjector(point) { if (point === 'after_commit_before_persist' && frozenAt === 'push') frozen = true; },
      pushSubmissionBranch: async () => { pushes += 1; },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CONVERSATION_BINDING_CONFLICT');
    assert.equal(pushes, 0);
    if (frozenAt === 'stage') assert.equal(stages, 0);
    if (frozenAt !== 'push') { assert.equal(commits, 0); assert.equal(git(f.spacePath, ['rev-parse', 'HEAD']), f.baseHead); }
  }
});

test('dirty development space is committed, pushed, recorded, and replayed idempotently', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'feature.txt'), 'done\n');
  const request = {
    commandId: 'submit-dirty-success',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '完成开发空间功能',
  };

  const result = await submitDevelopmentSpace(f.db, request);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.localSaved, true);
  assert.equal(result.pushed, true);
  assert.notEqual(result.sourceCommit, f.baseHead);
  assert.equal(git(f.remotePath, ['rev-parse', `refs/heads/${f.branch}`]), result.sourceCommit);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM submissions').get().count, 1);
  assert.equal(readDevelopmentSpace(f.db, f.spaceId).status, 'awaiting_review');
  assert.equal(readSubmissionAttempt(f.db, request.commandId).state, 'completed');

  const replay = await submitDevelopmentSpace(f.db, request);
  assert.deepEqual(replay, result);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM submissions').get().count, 1);
});

test('push failure preserves the local commit and same command resumes only the push', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'retry.txt'), 'retry\n');
  let pushes = 0;
  const request = {
    commandId: 'submit-push-retry',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '保存后重试推送',
  };
  const first = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => {
      pushes += 1;
      const error = new Error('remote unavailable');
      error.code = 'REMOTE_UNAVAILABLE';
      throw error;
    },
  });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'PUSH_FAILED');
  assert.equal(first.localSaved, true);
  assert.equal(first.pushed, false);
  const savedHead = git(f.spacePath, ['rev-parse', 'HEAD']);

  const second = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async (...args) => {
      pushes += 1;
      return pushSubmissionBranch(...args);
    },
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(git(f.spacePath, ['rev-parse', 'HEAD']), savedHead);
  assert.equal(pushes, 2);
});

test('submission rechecks the effective push URL and refuses an unfinished attempt without its target', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'feature.txt'), 'submit\n');
  const request = { commandId: 'target-drift', sessionId: f.sessionId, expectedRevision: 2, summary: '送审' };
  const offline = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => { throw new Error('raw Git error with private location'); },
  });
  assert.equal(offline.code, 'PUSH_FAILED');
  const saved = readSubmissionAttempt(f.db, request.commandId);
  const other = path.join(f.root, 'another.git');
  git(f.mainPath, ['init', '--bare', other]);
  git(f.spacePath, ['remote', 'set-url', '--push', 'origin', other]);
  const retry = await submitDevelopmentSpace(f.db, request);
  assert.equal(git(other, ['branch', '--list']), '');
  assert.equal(retry.code, 'PUSH_TARGET_CHANGED');
  assert.equal(retry.localSaved, true);
  assert.equal(retry.pushed, false);
  assert.doesNotMatch(JSON.stringify([offline, saved]), /private location/);
  const receipt = f.db.prepare("SELECT * FROM commands WHERE kind = 'git.push_target'").get();
  assert.ok(receipt);
  assert.doesNotMatch(JSON.stringify(receipt), /remote\.git/);
  f.db.prepare('DELETE FROM commands WHERE id = ?').run(receipt.id);
  git(f.spacePath, ['remote', 'set-url', '--push', 'origin', f.remotePath]);
  const legacy = await submitDevelopmentSpace(f.db, request);
  assert.equal(legacy.code, 'PUSH_TARGET_UNVERIFIED');
  assert.equal(git(f.remotePath, ['branch', '--list', f.branch]), '');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM submissions').get().n, 0);
});

test('multiple safe push URLs stop submission before saving or sending any code', async (t) => {
  const f = await fixture(t);
  const other = path.join(f.root, 'another.git');
  git(f.mainPath, ['init', '--bare', other]);
  for (const url of [f.remotePath, other]) git(f.spacePath, ['config', '--add', 'remote.origin.pushurl', url]);
  writeFileSync(path.join(f.spacePath, 'feature.txt'), 'submit\n');
  const result = await submitDevelopmentSpace(f.db, {
    commandId: 'ambiguous', sessionId: f.sessionId, expectedRevision: 2, summary: '送审',
  });
  assert.equal(git(other, ['branch', '--list']), '');
  assert.equal(git(f.remotePath, ['branch', '--list', f.branch]), '');
  assert.equal(git(f.spacePath, ['rev-parse', 'HEAD']), f.baseHead);
  assert.equal(result.code, 'PUSH_REMOTE_AMBIGUOUS');
});

test('the final push uses the checked URL even if the remote moves at the write boundary', async (t) => {
  const f = await fixture(t);
  const other = path.join(f.root, 'another.git');
  git(f.mainPath, ['init', '--bare', other]);
  let checked = false;
  await pushSubmissionBranch(f.spacePath, {
    remote: 'origin', branch: f.branch, commit: f.baseHead,
    beforeWrite() {
      checked = true;
      git(f.spacePath, ['remote', 'set-url', 'origin', other]);
    },
  });
  assert.equal(checked, true);
  assert.equal(git(other, ['branch', '--list']), '');
  assert.equal(git(f.remotePath, ['rev-parse', `refs/heads/${f.branch}`]), f.baseHead);
});

test('submission retry refuses a different branch even at the saved commit', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'feature.txt'), 'submit\n');
  const request = {
    commandId: 'branch-drift', sessionId: f.sessionId, expectedRevision: 2, summary: '保存后换线',
  };
  const offline = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => { throw new Error('offline'); },
  });
  assert.equal(offline.code, 'PUSH_FAILED');
  const saved = git(f.spacePath, ['rev-parse', 'HEAD']);
  git(f.spacePath, ['commit', '--allow-empty', '-m', 'unrelated']);
  git(f.spacePath, ['switch', '-c', 'parked', saved]);
  const result = await submitDevelopmentSpace(f.db, request);
  assert.equal(git(f.remotePath, ['branch', '--list', f.branch]), '');
  assert.equal(result.code, 'SOURCE_CHANGED_AFTER_SAVE');
  assert.equal(result.localSaved, true);
  assert.equal(result.pushed, false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM submissions').get().n, 0);
});

test('submission sends only the saved commit if the branch moves inside the push window', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'feature.txt'), 'submit\n');
  const result = await submitDevelopmentSpace(f.db, {
    commandId: 'late-drift', sessionId: f.sessionId, expectedRevision: 2, summary: '精确送审',
  }, {
    pushSubmissionBranch: (cwd, args) => {
      git(cwd, ['commit', '--allow-empty', '-m', 'later work']);
      return pushSubmissionBranch(cwd, args);
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(f.remotePath, ['rev-parse', `refs/heads/${f.branch}`]), result.sourceCommit);
  assert.notEqual(git(f.spacePath, ['rev-parse', 'HEAD']), result.sourceCommit);
});

test('commit-side crash is recovered from deterministic trailer without a duplicate commit', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'crash.txt'), 'crash recovery\n');
  const request = {
    commandId: 'submit-commit-crash',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '验证提交崩溃恢复',
  };
  const crash = new Error('simulated process crash');
  crash.simulateCrash = true;
  await assert.rejects(
    submitDevelopmentSpace(f.db, request, {
      faultInjector(point) {
        if (point === 'after_commit_before_persist') throw crash;
      },
    }),
    /simulated process crash/,
  );
  const committedHead = git(f.spacePath, ['rev-parse', 'HEAD']);
  assert.equal(readSubmissionAttempt(f.db, request.commandId).state, 'prepared');

  const recovered = await submitDevelopmentSpace(f.db, request);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.sourceCommit, committedHead);
  assert.equal(git(f.spacePath, ['rev-list', '--count', f.baseHead + '..HEAD']), '1');
});

test('missing remote fails before any local commit and no-change submit is rejected', async (t) => {
  const noRemote = await fixture(t, { withRemote: false });
  writeFileSync(path.join(noRemote.spacePath, 'local.txt'), 'local\n');
  const missing = await submitDevelopmentSpace(noRemote.db, {
    commandId: 'submit-no-remote',
    sessionId: noRemote.sessionId,
    expectedRevision: 2,
    summary: '没有远端',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'PUSH_REMOTE_MISSING');
  assert.equal(git(noRemote.spacePath, ['rev-parse', 'HEAD']), noRemote.baseHead);

  const clean = await fixture(t);
  const unchanged = await submitDevelopmentSpace(clean.db, {
    commandId: 'submit-no-change',
    sessionId: clean.sessionId,
    expectedRevision: 2,
    summary: '没有变化',
  });
  assert.equal(unchanged.ok, false);
  assert.equal(unchanged.code, 'NO_CHANGES_TO_SUBMIT');
});

test('Git filters are rejected before staging or committing', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, '.gitattributes'), '*.bin filter=lfs diff=lfs\n');
  writeFileSync(path.join(f.spacePath, 'asset.bin'), 'not-a-pointer\n');
  const result = await submitDevelopmentSpace(f.db, {
    commandId: 'submit-lfs-rejected',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '不支持的过滤器',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'GIT_FILTER_UNSUPPORTED');
  assert.equal(git(f.spacePath, ['rev-parse', 'HEAD']), f.baseHead);
  assert.match(git(f.spacePath, ['status', '--short']), /\.gitattributes/);
});

test('COMMIT_IDENTITY_MISSING is preserved by submitDevelopmentSpace without being masked', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'change.txt'), 'content\n');
  const missingIdentityError = new Error('No identity');
  missingIdentityError.code = 'COMMIT_IDENTITY_MISSING';

  const result = await submitDevelopmentSpace(f.db, {
    commandId: 'submit-identity-missing',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: 'missing identity test',
  }, {
    ensureLocalCommitIdentity: async () => {
      throw missingIdentityError;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'COMMIT_IDENTITY_MISSING');
  const attempt = readSubmissionAttempt(f.db, 'submit-identity-missing');
  assert.equal(attempt.lastErrorCode, 'COMMIT_IDENTITY_MISSING');
});

// 重试会执行与首次完全相同的提交与推送，因此归属必须在每次进入时重新证明：
// 已被接管或结束的会话，不能凭旧的 commandId 把改动推送到远端并登记送审。
async function abortedPushAttempt(t) {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'feature.txt'), 'done\n');
  const request = {
    commandId: 'submit-retry-ownership',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '重试归属边界',
  };
  const first = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => {
      throw Object.assign(new Error('network down'), { code: 'PUSH_FAILED' });
    },
  });
  assert.equal(first.ok, false);
  assert.equal(readSubmissionAttempt(f.db, request.commandId).state, 'local_saved');
  return { f, request };
}

test('a retry after the session was superseded cannot push or register a submission', async (t) => {
  const { f, request } = await abortedPushAttempt(t);
  // 另一次接管推进了 revision 并结束了原会话。
  f.db.prepare(`UPDATE runs SET lifecycle = 'superseded', revision = 7 WHERE id = ?`).run(f.sessionId);
  f.db.prepare(`UPDATE assignments SET revision = 7 WHERE session_id = ?`).run(f.sessionId);

  let pushes = 0;
  const retry = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => { pushes += 1; },
  });
  assert.equal(retry.ok, false);
  assert.equal(retry.code, 'SESSION_NOT_ACTIVE');
  assert.equal(pushes, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM submissions').get().count, 0);
});

test('a retry is refused when another session now holds the write lease', async (t) => {
  const { f, request } = await abortedPushAttempt(t);
  const lease = f.db.prepare('SELECT * FROM write_leases WHERE worktree_id = ?').get(f.sourceWorktreeId);
  assert.ok(lease, 'fixture 应已为会话建立写租约');
  const timestamp = new Date().toISOString();
  f.db.prepare(`
    INSERT INTO runs (id, worktree_id, mode, lifecycle, health, revision, lease_generation,
                      agent_claim, goal, created_at)
    VALUES (?, ?, 'write', 'active', 'healthy', 2, ?, 'Other', 'Taken over', ?)
  `).run('session-other', f.sourceWorktreeId, (lease.generation ?? 0) + 1, timestamp);
  f.db.prepare('UPDATE write_leases SET run_id = ?, generation = ? WHERE worktree_id = ?')
    .run('session-other', (lease.generation ?? 0) + 1, f.sourceWorktreeId);

  let pushes = 0;
  const retry = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => { pushes += 1; },
  });
  assert.equal(retry.ok, false);
  assert.equal(retry.code, 'SESSION_NOT_ACTIVE');
  assert.equal(pushes, 0);
});

test('a workspace without a write lease is not blocked by the ownership check', async (t) => {
  const { f, request } = await abortedPushAttempt(t);
  // 没有写租约行的历史工作副本不应被新增的租约校验挡住。
  f.db.prepare('DELETE FROM write_leases WHERE worktree_id = ?').run(f.sourceWorktreeId);

  const retry = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => {},
  });
  assert.equal(retry.ok, true, JSON.stringify(retry));
});

// 真实调用链验证：敌意仓库必须在探测之前就被拒绝，而不是等到
// rejectUnsupportedSubmitFeatures。探针的那次 `git status` 会不会重清洗跟踪文件
// 属于 Git 的 stat 缓存判断（见 scripts/test-support/hostile-driver.mjs），所以
// 本用例的能力证明走 `git add` 这个无法回避的触发点。
// 开发空间是主项目的链接工作副本，二者共享 common 目录的配置与属性来源。
test('a hostile repository is refused before the first probe of the real submit chain', async (t) => {
  const f = await fixture(t);
  const marker = path.join(f.root, 'pwned-by-submit-probe.txt');
  writeFileSync(path.join(f.mainPath, '.git', 'info', 'attributes'), '* filter=evil\n');
  git(f.mainPath, ['config', '--local', 'filter.evil.clean', hostileDriverBody(marker)]);
  // Two controls, and deliberately no third. Asserted: this repository binds the
  // driver to a tracked path, and this repository's own body really writes its
  // marker when Git has to run it. Not asserted: whether a read-only
  // `git status` re-cleans a tracked file — that is a Git stat-cache decision,
  // measured unreliable here, and claiming it is what made audit-2026-09-11 an
  // intermittent red on main. Ordering rests on the refusal code plus the marker
  // check below.
  assertDriverAttributeBound(f.mainPath, 'README.md', 'evil');
  assertCleanDriverRunsHere(f.mainPath, marker);

  const result = await submitDevelopmentSpace(f.db, {
    commandId: 'submit-hostile-probe',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '敌意仓库探测前拦截',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'GIT_FILTER_UNSUPPORTED');
  assert.equal(existsSync(marker), false, '探测之前必须已经拒绝，过滤器不得被执行');
  assert.equal(readSubmissionAttempt(f.db, 'submit-hostile-probe'), null);
});

// 进展会推进 revision，这既不代表失权，也不能让恢复被永久判死：恢复路径以
// 持久归属（会话仍拥有 run、仍持写租约、attempt 记录的同会话）为准。
test('a retry still succeeds after the same owner recorded progress', async (t) => {
  const { f, request } = await abortedPushAttempt(t);
  // 同一会话记录一次 progress：assignment 与 run 的 revision 都前进。
  f.db.prepare('UPDATE assignments SET revision = 3 WHERE session_id = ?').run(f.sessionId);
  f.db.prepare("UPDATE runs SET revision = 3 WHERE id = ? AND lifecycle = 'active'").run(f.sessionId);

  let pushes = 0;
  const retry = await submitDevelopmentSpace(f.db, request, {
    pushSubmissionBranch: async () => { pushes += 1; },
  });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.pushed, true);
  assert.equal(pushes, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM submissions').get().count, 1);
});

// 首次提交此前只校验 revision：run 已 abandoned、租约已释放时，新 command 仍能
// 建提交、推送并登记成功。活性与租约必须在两条路径上都生效。
test('a first submission is refused when the run is abandoned and the lease released', async (t) => {
  const f = await fixture(t);
  writeFileSync(path.join(f.spacePath, 'feature.txt'), 'done\n');
  f.db.prepare("UPDATE runs SET lifecycle = 'abandoned' WHERE id = ?").run(f.sessionId);
  f.db.prepare('DELETE FROM write_leases WHERE worktree_id = ?').run(f.sourceWorktreeId);

  let commits = 0;
  let pushes = 0;
  const result = await submitDevelopmentSpace(f.db, {
    commandId: 'submit-abandoned-first',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '已放弃的会话不得提交',
  }, {
    createSubmissionCommit: async () => { commits += 1; },
    pushSubmissionBranch: async () => { pushes += 1; },
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SESSION_NOT_ACTIVE');
  assert.equal(commits, 0);
  assert.equal(pushes, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM submissions').get().count, 0);
  assert.equal(git(f.spacePath, ['rev-parse', 'HEAD']), f.baseHead);
});

// 策略拒绝发生在仓库锁之后；锁必须在返回前释放，而不是等到 TTL 到期。
test('a policy refusal drains the other repository check before releasing the lock', async (t) => {
  const f = await fixture(t);
  const refused = Object.assign(new Error('policy'), { code: 'GIT_FILTER_UNSUPPORTED' });
  const pendingCheck = Promise.withResolvers();
  let checks = 0;
  let returned = false;
  const submission = submitDevelopmentSpace(f.db, {
    commandId: 'submit-policy-drain',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '等待已启动的仓库检查退出',
  }, {
    assertRepositoryAllowed: async () => {
      checks += 1;
      if (checks === 1) throw refused;
      await pendingCheck.promise;
    },
  }).then((result) => { returned = true; return result; });

  let returnedBeforeDrain;
  let locksBeforeDrain;
  try {
    // Let the first rejection propagate while the second check is still active.
    await new Promise((resolve) => setImmediate(resolve));
    returnedBeforeDrain = returned;
    locksBeforeDrain = f.db.prepare('SELECT * FROM repository_locks').all().length;
  } finally {
    pendingCheck.resolve();
  }
  const result = await submission;
  assert.equal(checks, 2);
  assert.equal(returnedBeforeDrain, false, '不能在另一个仓库检查仍运行时返回');
  assert.equal(locksBeforeDrain, 1, '已启动的检查结束前应保持仓库锁');
  assert.equal(result.code, 'GIT_FILTER_UNSUPPORTED');
  assert.equal(f.db.prepare('SELECT * FROM repository_locks').all().length, 0);
});

test('a repository policy refusal releases the repository lock immediately', async (t) => {
  const f = await fixture(t);
  const refused = Object.assign(new Error('policy'), { code: 'GIT_FILTER_UNSUPPORTED' });
  const result = await submitDevelopmentSpace(f.db, {
    commandId: 'submit-policy-lock',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '策略拒绝后释放锁',
  }, {
    assertRepositoryAllowed: async () => { throw refused; },
    lockTtlMs: 600_000,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'GIT_FILTER_UNSUPPORTED');
  const locks = f.db.prepare('SELECT * FROM repository_locks').all();
  assert.equal(locks.length, 0, '拒绝返回时不得遗留仓库锁');

  // 同一个仓库随后必须能立即再次取得锁。
  const retry = await submitDevelopmentSpace(f.db, {
    commandId: 'submit-policy-lock-retry',
    sessionId: f.sessionId,
    expectedRevision: 2,
    summary: '策略拒绝后释放锁（重试）',
  }, {
    assertRepositoryAllowed: async () => {},
    hasUncommittedChanges: async () => false,
  });
  assert.notEqual(retry.code, 'REPOSITORY_LOCKED');
});
