import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCockpitDatabase } from '../src/core/database.mjs';
import {
  beginIntegrationReview,
  mergeApprovedSubmission,
  readIntegrationAttempt,
  recordSessionIntegrationReview,
} from '../src/core/integration-service.mjs';
import {
  claimSubmission, createSubmission, readIntegrationClaim, readSubmission, recordIntegrationReview,
} from '../src/core/integrations.mjs';
import { registerProject, worktreeIdFor } from '../src/core/projects.mjs';
import { startWriteRun } from '../src/core/runs.mjs';
import { createDevelopmentSpace, readDevelopmentSpace } from '../src/core/spaces.mjs';
import { submitDevelopmentSpace } from '../src/core/submission-service.mjs';
import { probeGitWorktree, safeGitEnvironment } from '../src/git/probe.mjs';
import { pushIntegratedMain } from '../src/git/integration-ops.mjs';
import { appendProgressEvent } from '../src/core/assignments.mjs';
import { createRelay, resumeRelay } from '../src/core/relays.mjs';

// Match the service's Git configuration even when a Windows runner defaults
// to CRLF. Otherwise a checkout can look dirty once the index stat cache expires.
const git = (cwd, args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: safeGitEnvironment(), timeout: 30_000, maxBuffer: 1024 * 1024,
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

async function fixture(t, { journalOnly = false } = {}) {
  const container = mkdtempSync(path.join(os.tmpdir(), 'ugk-integrate-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(container, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const mainPath = path.join(container, 'main');
  const spacePath = path.join(container, 'space');
  const remotePath = path.join(container, 'remote.git');
  git(container, ['init', '--bare', remotePath]);
  git(container, ['init', '-b', 'main', mainPath]);
  git(mainPath, ['config', 'user.name', 'UGK Test']);
  git(mainPath, ['config', 'user.email', 'ugk@example.invalid']);
  writeFileSync(path.join(mainPath, 'README.md'), 'seed\n');
  git(mainPath, ['add', 'README.md']);
  git(mainPath, ['commit', '-m', 'seed']);
  git(mainPath, ['remote', 'add', 'origin', remotePath]);
  git(mainPath, ['push', '--set-upstream', 'origin', 'main']);
  git(mainPath, ['worktree', 'add', '-b', 'cockpit/work/integration-test', spacePath, 'HEAD']);

  db = openCockpitDatabase(path.join(container, 'cockpit.db'));
  const mainObservation = await probeGitWorktree(mainPath);
  const spaceObservation = await probeGitWorktree(spacePath);
  const mainWorktreeId = worktreeIdFor(mainObservation.worktreeIdentity);
  const project = registerProject(db, {
    commandId: 'register-integration-project',
    name: 'Integration Project',
    authorizedRoot: mainPath,
    observation: mainObservation,
  });
  const spaceWorktreeId = worktreeIdFor(spaceObservation.worktreeIdentity);
  const space = createDevelopmentSpace(db, {
    commandId: 'create-integration-space',
    projectId: project.projectId,
    name: '功能开发',
    branch: spaceObservation.after.branch,
    baseCommit: spaceObservation.after.head,
    worktreeId: spaceWorktreeId,
    canonicalPath: spaceObservation.canonicalPath,
    repositoryIdentity: spaceObservation.repositoryIdentity,
    worktreeIdentity: spaceObservation.worktreeIdentity,
  });

  const createdAt = new Date().toISOString();
  for (const [assignmentId, sessionId, worktreeId, goal, observation] of [
    ['assignment-dev', 'session-dev', spaceWorktreeId, '实现功能', spaceObservation],
    ['assignment-main', 'session-main', mainWorktreeId, '审核待办', mainObservation],
  ]) {
    db.prepare(`
      INSERT INTO assignments (
        id, project_id, worktree_id, agent_id, task_id, scope_json,
        status, revision, session_id, created_at, updated_at
      ) VALUES (?, ?, ?, 'Codex', ?, '{"mode":"write"}', 'active', 1, ?, ?, ?)
    `).run(assignmentId, project.projectId, worktreeId, goal, sessionId, createdAt, createdAt);
    const started = startWriteRun(db, {
      commandId: `start-${sessionId}`,
      runId: sessionId,
      worktreeId,
      canonicalPath: observation.canonicalPath,
      repositoryIdentity: observation.repositoryIdentity,
      worktreeIdentity: observation.worktreeIdentity,
      agentClaim: 'Codex',
      goal,
      baseline: snapshot(observation),
    });
    assert.equal(started.ok, true);
    const progress = appendProgressEvent(db, {
      sessionId, clientRequestId: `activate-${sessionId}`, expectedRevision: 1,
      status: 'active', summary: goal,
    });
    assert.equal(progress.ok, true, JSON.stringify(progress));
  }

  writeFileSync(path.join(spacePath, 'feature.txt'), 'ready\n');
  let submitted;
  if (journalOnly) {
    // Journal/CAS cases need a real descendant and a valid pending submission,
    // while the full submit-and-push chain is exercised by the default fixture.
    git(spacePath, ['add', 'feature.txt']);
    git(spacePath, ['commit', '-m', 'integration journal fixture']);
    const sourceCommit = git(spacePath, ['rev-parse', 'HEAD']);
    submitted = createSubmission(db, {
      commandId: 'create-integration-journal-submission',
      projectId: project.projectId,
      spaceId: space.spaceId,
      sourceWorktreeId: spaceWorktreeId,
      targetWorktreeId: mainWorktreeId,
      sourceBranch: spaceObservation.after.branch,
      sourceCommit,
      targetBranch: mainObservation.after.branch,
      targetHead: mainObservation.after.head,
      title: 'Integration journal fixture',
    });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    const pending = readSubmission(db, submitted.submissionId);
    assert.deepEqual({
      status: pending.status, revision: pending.revision,
      sourceCommit: pending.sourceCommit, targetHead: pending.targetHead,
      sourceWorktreeId: pending.sourceWorktreeId, targetWorktreeId: pending.targetWorktreeId,
    }, {
      status: 'pending', revision: 0,
      sourceCommit, targetHead: mainObservation.after.head,
      sourceWorktreeId: spaceWorktreeId, targetWorktreeId: mainWorktreeId,
    });
  } else {
    submitted = await submitDevelopmentSpace(db, {
      commandId: 'submit-integration-feature',
      sessionId: 'session-dev',
      expectedRevision: 2,
      summary: '完成功能',
    });
  }
  assert.equal(submitted.ok, true, JSON.stringify(submitted));

  return {
    db, mainPath, spacePath, remotePath,
    projectId: project.projectId,
    spaceId: space.spaceId,
    submissionId: submitted.submissionId,
    sourceCommit: submitted.sourceCommit,
  };
}

async function approve(f) {
  const begun = await beginIntegrationReview(f.db, {
    commandId: 'begin-review',
    sessionId: 'session-main',
    submissionId: f.submissionId,
    expectedRevision: 2,
    expectedSubmissionRevision: 0,
  });
  assert.equal(begun.ok, true, JSON.stringify(begun));
  const reviewed = await recordSessionIntegrationReview(f.db, {
    commandId: 'record-review',
    sessionId: 'session-main',
    submissionId: f.submissionId,
    claimId: begun.claimId,
    expectedRevision: 2,
    expectedClaimRevision: begun.claimRevision,
    verdict: 'approved',
    summary: '审核通过',
    findings: [],
    checks: ['tests passed'],
  });
  assert.equal(reviewed.ok, true, JSON.stringify(reviewed));
  return { begun, reviewed };
}

test('transfer freeze prevents merge and subsequent push at write boundaries', async (t) => {
  for (const frozenAt of ['merge', 'push']) {
    const f = await fixture(t);
    const { begun, reviewed } = await approve(f);
    const before = git(f.mainPath, ['rev-parse', 'HEAD']);
    let frozen = frozenAt === 'merge';
    let pushes = 0;
    const result = await mergeApprovedSubmission(f.db, {
      commandId: `freeze-${frozenAt}`, sessionId: 'session-main', submissionId: f.submissionId,
      claimId: begun.claimId, expectedRevision: 2, expectedSubmissionRevision: reviewed.submissionRevision,
      expectedClaimRevision: reviewed.claimRevision, summary: '冻结边界',
    }, {
      assertSessionWrite() { if (frozen) throw Object.assign(new Error('frozen'), { code: 'CONVERSATION_BINDING_CONFLICT' }); },
      faultInjector(point) { if (point === 'after_fast_forward_before_persist') frozen = true; },
      pushIntegratedMain: async () => { pushes += 1; },
    });
    assert.equal(result.code, 'CONVERSATION_BINDING_CONFLICT');
    assert.equal(pushes, 0);
    if (frozenAt === 'merge') assert.equal(git(f.mainPath, ['rev-parse', 'HEAD']), before);
    else assert.equal(git(f.mainPath, ['rev-parse', 'HEAD']), f.sourceCommit);
    assert.equal(git(f.remotePath, ['rev-parse', 'refs/heads/main']), before);
  }
});

test('main session claims, reviews, fast-forwards, pushes, receipts, and replays idempotently', async (t) => {
  const f = await fixture(t);
  const timedOut = {
    isCommitDescendant: async () => { throw Object.assign(new Error('deadline'), { code: 'GIT_COMMAND_TIMEOUT' }); },
  };
  const interruptedReview = await beginIntegrationReview(f.db, {
    commandId: 'begin-review', sessionId: 'session-main', submissionId: f.submissionId,
    expectedRevision: 2, expectedSubmissionRevision: 0,
  }, timedOut);
  assert.equal(interruptedReview.code, 'GIT_COMMAND_TIMEOUT');
  assert.equal(interruptedReview.retryable, true);
  assert.equal(readSubmission(f.db, f.submissionId).status, 'pending');
  const { begun, reviewed } = await approve(f);
  const reviewReplay = await recordSessionIntegrationReview(f.db, {
    commandId: 'record-review',
    sessionId: 'session-main',
    submissionId: f.submissionId,
    claimId: begun.claimId,
    expectedRevision: 2,
    expectedClaimRevision: begun.claimRevision,
    verdict: 'approved',
    summary: '审核通过',
    findings: [],
    checks: ['tests passed'],
  }, {
    // A committed review replay must not probe or submit a second verdict.
    probe: async () => { throw new Error('review replay unexpectedly probed'); },
  });
  assert.deepEqual(reviewReplay, reviewed);
  assert.equal(readSubmission(f.db, f.submissionId).activeClaim.revision, 1);
  const request = {
    commandId: 'merge-approved',
    sessionId: 'session-main',
    submissionId: f.submissionId,
    claimId: begun.claimId,
    expectedRevision: 2,
    expectedSubmissionRevision: reviewed.submissionRevision,
    expectedClaimRevision: reviewed.claimRevision,
    summary: '审核通过并接入主项目',
  };
  const interruptedMerge = await mergeApprovedSubmission(f.db, request, timedOut);
  assert.equal(interruptedMerge.code, 'GIT_COMMAND_TIMEOUT');
  assert.equal(interruptedMerge.retryable, true);
  assert.equal(interruptedMerge.localIntegrated, false);
  assert.equal(interruptedMerge.pushed, false);
  assert.equal(readIntegrationAttempt(f.db, request.commandId).state, 'prepared');
  const merged = await mergeApprovedSubmission(f.db, request);
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.localIntegrated, true);
  assert.equal(merged.pushed, true);
  assert.equal(git(f.mainPath, ['rev-parse', 'HEAD']), f.sourceCommit);
  assert.equal(git(f.remotePath, ['rev-parse', 'refs/heads/main']), f.sourceCommit);
  assert.equal(readSubmission(f.db, f.submissionId).status, 'integrated');
  assert.equal(readDevelopmentSpace(f.db, f.spaceId).status, 'cleanup_ready');
  assert.deepEqual(await mergeApprovedSubmission(f.db, request), merged);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM integration_receipts').get().count, 1);
});

test('review replay binds session and submission fields to the command id', async (t) => {
  const f = await fixture(t, { journalOnly: true });
  const { begun } = await approve(f);
  const base = {
    commandId: 'record-review',
    sessionId: 'session-main',
    submissionId: f.submissionId,
    claimId: begun.claimId,
    expectedRevision: 2,
    expectedClaimRevision: begun.claimRevision,
    verdict: 'approved',
    summary: '审核通过',
    findings: [],
    checks: ['tests passed'],
  };
  await assert.rejects(
    recordSessionIntegrationReview(f.db, { ...base, submissionId: 'different-submission' }),
    (error) => error.code === 'COMMAND_CONFLICT',
  );
  await assert.rejects(
    recordSessionIntegrationReview(f.db, { ...base, expectedRevision: 3 }),
    (error) => error.code === 'COMMAND_CONFLICT',
  );
  assert.equal(readSubmission(f.db, f.submissionId).activeClaim.revision, 1);
});

test('legacy active claim journal replay remains valid without exposing its old deadline', async (t) => {
  const f = await fixture(t, { journalOnly: true });
  const commandId = 'legacy-begin-review';
  const legacyClaim = claimSubmission(f.db, {
    commandId,
    submissionId: f.submissionId,
    claimant: 'session:session-main',
    expectedSubmissionRevision: 0,
  }, { clock: () => Date.parse('2026-09-02T01:00:00.000Z') });
  assert.equal(legacyClaim.ok, true, JSON.stringify(legacyClaim));

  // Emulate an alpha.29 journal/row: the claim remains active although its
  // historical timestamp is already in the past, and response_json still
  // contains the old numeric expiry fields.
  const oldDeadline = Date.parse('2026-09-02T01:05:00.000Z');
  f.db.prepare('UPDATE integration_claims SET expires_at = ? WHERE id = ?')
    .run(oldDeadline, legacyClaim.claimId);
  const command = f.db.prepare('SELECT response_json FROM commands WHERE id = ?').get(commandId);
  const oldResponse = JSON.parse(command.response_json);
  oldResponse.expiresAt = oldDeadline;
  oldResponse.expiresAtIso = new Date(oldDeadline).toISOString();
  oldResponse.claim.expiresAt = oldDeadline;
  oldResponse.claim.expiresAtIso = new Date(oldDeadline).toISOString();
  f.db.prepare('UPDATE commands SET response_json = ? WHERE id = ?')
    .run(JSON.stringify(oldResponse), commandId);

  const replay = await beginIntegrationReview(f.db, {
    commandId,
    sessionId: 'session-main',
    submissionId: f.submissionId,
    expectedRevision: 2,
    expectedSubmissionRevision: 0,
  }, { clock: () => Date.parse('2026-09-05T01:00:00.000Z') });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.expiresAt, null);
  assert.equal(readIntegrationClaim(f.db, legacyClaim.claimId).status, 'active');
  assert.equal(readIntegrationClaim(f.db, legacyClaim.claimId).expiresAt, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM integration_claims').get().count, 1);
});

test('begin command binds the main-session revision as well as the submission revision', async (t) => {
  const f = await fixture(t, { journalOnly: true });
  const request = {
    commandId: 'begin-session-revision-binding',
    sessionId: 'session-main',
    submissionId: f.submissionId,
    expectedRevision: 2,
    expectedSubmissionRevision: 0,
  };
  const begun = await beginIntegrationReview(f.db, request);
  assert.equal(begun.ok, true, JSON.stringify(begun));

  // The fixture intentionally seeds the main assignment at revision 2 while
  // its minimal run starts at revision 1. Advance both records to model a
  // later session update without introducing another workflow dependency.
  f.db.prepare('UPDATE assignments SET revision = 3 WHERE session_id = ?').run('session-main');
  f.db.prepare('UPDATE runs SET revision = 3 WHERE id = ?').run('session-main');

  await assert.rejects(
    beginIntegrationReview(f.db, { ...request, expectedRevision: 3 }),
    (error) => error.code === 'COMMAND_CONFLICT',
  );
  assert.equal(readSubmission(f.db, f.submissionId).activeClaim.claimant, 'session:session-main');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM integration_claims').get().count, 1);
});

async function approvedMerge(t) {
  const f = await fixture(t, { journalOnly: true });
  const { begun, reviewed } = await approve(f);
  const request = {
    commandId: 'merge-exact', sessionId: 'session-main', submissionId: f.submissionId,
    claimId: begun.claimId, expectedRevision: 2, expectedSubmissionRevision: reviewed.submissionRevision,
    expectedClaimRevision: reviewed.claimRevision, summary: '只合入审核过的版本',
  };
  const remoteHead = () => git(f.remotePath, ['rev-parse', 'refs/heads/main']);
  return { ...f, request, remoteHead, base: remoteHead() };
}

function reviseVerdict(f) {
  return {
    commandId: 'review-again', sessionId: 'session-main', submissionId: f.submissionId,
    claimId: f.request.claimId, expectedRevision: 2, expectedClaimRevision: f.request.expectedClaimRevision,
    verdict: 'rejected', summary: '发现回归，撤回通过结论', findings: ['regression'], checks: [],
  };
}

test('a switch during ancestry validation never advances an unrelated branch at the same commit', async (t) => {
  const f = await approvedMerge(t);
  const result = await mergeApprovedSubmission(f.db, f.request, {
    isCommitDescendant: async () => {
      git(f.mainPath, ['switch', '-c', 'hold']);
      return true;
    },
  });
  assert.equal(result.code, 'MAIN_BRANCH_CHANGED', JSON.stringify(result));
  assert.equal(git(f.mainPath, ['rev-parse', 'refs/heads/hold']), f.base);
  assert.equal(git(f.mainPath, ['rev-parse', 'refs/heads/main']), f.base);
  assert.equal(f.remoteHead(), f.base);
  assert.equal(readIntegrationAttempt(f.db, f.request.commandId).receiptId, null);
  git(f.mainPath, ['switch', 'main']);
  const replay = await mergeApprovedSubmission(f.db, f.request);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(f.remoteHead(), f.sourceCommit);
});

test('an in-flight merge cannot silently overwrite a competing rejection', async (t) => {
  const f = await approvedMerge(t);
  let competingReview;
  const result = await mergeApprovedSubmission(f.db, f.request, {
    isCommitDescendant: async () => {
      competingReview = await recordSessionIntegrationReview(f.db, reviseVerdict(f));
      return true;
    },
  });
  assert.equal(competingReview.code, 'INTEGRATION_IN_PROGRESS', JSON.stringify(competingReview));
  assert.equal(competingReview.retryable, true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.remoteHead(), f.sourceCommit);
  assert.equal(readSubmission(f.db, f.submissionId).status, 'integrated');
});

test('a changed verdict after a failed push stops the original integration retry', async (t) => {
  const f = await approvedMerge(t);
  const offline = await mergeApprovedSubmission(f.db, f.request, {
    pushIntegratedMain: async () => { throw new Error('offline'); },
  });
  assert.equal(offline.code, 'INTEGRATION_PUSH_FAILED');
  const revised = recordIntegrationReview(f.db, reviseVerdict(f));
  assert.equal(revised.ok, true, JSON.stringify(revised));
  const retry = await mergeApprovedSubmission(f.db, f.request);
  assert.equal(f.remoteHead(), f.base);
  assert.equal(retry.code, 'INTEGRATION_REVISION_CONFLICT');
  assert.equal(retry.localIntegrated, true);
  assert.equal(retry.pushed, false);
  assert.equal(retry.currentClaimRevision, revised.revision);
  assert.equal(readSubmission(f.db, f.submissionId).status, 'rejected');
  assert.equal(readIntegrationAttempt(f.db, f.request.commandId).receiptId, null);
});

test('fast-forward protects a colliding ignored file and retries after it is moved aside', async (t) => {
  const f = await approvedMerge(t);
  const file = path.join(f.mainPath, 'feature.txt');
  writeFileSync(path.join(f.mainPath, '.git', 'info', 'exclude'), 'feature.txt\n');
  writeFileSync(file, 'local only\n');
  assert.equal(git(f.mainPath, ['status', '--porcelain']), '');
  const result = await mergeApprovedSubmission(f.db, f.request);
  assert.equal(readFileSync(file, 'utf8'), 'local only\n');
  assert.equal(result.code, 'MAIN_FAST_FORWARD_FAILED');
  assert.equal(result.retryable, true);
  assert.equal(git(f.mainPath, ['rev-parse', 'HEAD']), f.base);
  assert.equal(f.remoteHead(), f.base);
  assert.equal(readIntegrationAttempt(f.db, f.request.commandId).state, 'prepared');
  rmSync(file);
  const retry = await mergeApprovedSubmission(f.db, f.request);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(f.remoteHead(), f.sourceCommit);
});

test('integration retry in a new process cannot redirect an approved push to a different origin', async (t) => {
  const f = await approvedMerge(t);
  const offline = await mergeApprovedSubmission(f.db, f.request, {
    pushIntegratedMain: async () => { throw new Error('offline'); },
  });
  assert.equal(offline.code, 'INTEGRATION_PUSH_FAILED');
  const other = path.join(path.dirname(f.mainPath), 'other.git');
  git(f.mainPath, ['init', '--bare', other]);
  git(f.mainPath, ['remote', 'set-url', 'origin', other]);
  const retry = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import { openCockpitDatabase } from '${new URL('../src/core/database.mjs', import.meta.url)}';
    import { mergeApprovedSubmission } from '${new URL('../src/core/integration-service.mjs', import.meta.url)}';
    const db = openCockpitDatabase(process.argv[1]);
    try { console.log(JSON.stringify(await mergeApprovedSubmission(db, JSON.parse(process.argv[2])))); }
    finally { db.close(); }
  `, path.join(path.dirname(f.mainPath), 'cockpit.db'), JSON.stringify(f.request)], {
    cwd: f.mainPath, windowsHide: true, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024,
  }));
  assert.equal(git(other, ['branch', '--list']), '');
  assert.equal(f.remoteHead(), f.base);
  assert.equal(retry.code, 'PUSH_TARGET_CHANGED');
  assert.equal(retry.localIntegrated, true);
  assert.equal(retry.pushed, false);
  assert.equal(readIntegrationAttempt(f.db, f.request.commandId).receiptId, null);

  git(f.mainPath, ['remote', 'set-url', 'origin', f.remotePath]);
  const recovered = await mergeApprovedSubmission(f.db, f.request);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(f.remoteHead(), f.sourceCommit);
  git(f.mainPath, ['remote', 'set-url', 'origin', other]);
  assert.deepEqual(await mergeApprovedSubmission(f.db, f.request), recovered);
  assert.equal(git(other, ['branch', '--list']), '');
});

test('integration retry refuses a different branch at the same commit', async (t) => {
  const f = await approvedMerge(t);
  const offline = await mergeApprovedSubmission(f.db, f.request, {
    pushIntegratedMain: async () => { throw new Error('offline'); },
  });
  assert.equal(offline.code, 'INTEGRATION_PUSH_FAILED');
  git(f.mainPath, ['commit', '--allow-empty', '-m', 'not reviewed']);
  git(f.mainPath, ['switch', '-c', 'parked', f.sourceCommit]);
  const retry = await mergeApprovedSubmission(f.db, f.request);
  assert.equal(f.remoteHead(), f.base);
  assert.equal(retry.code, 'MAIN_CHANGED_AFTER_INTEGRATION');
  assert.equal(retry.localIntegrated, true);
  assert.equal(retry.pushed, false);
  assert.equal(readIntegrationAttempt(f.db, f.request.commandId).receiptId, null);
});

test('an unrelated descendant after approval is not an authorized integration', async (t) => {
  const f = await approvedMerge(t);
  git(f.mainPath, ['merge', '--ff-only', f.sourceCommit]);
  git(f.mainPath, ['commit', '--allow-empty', '-m', 'not reviewed']);
  assert.equal(readFileSync(path.join(f.mainPath, 'feature.txt'), 'utf8'), 'ready\n');
  const result = await mergeApprovedSubmission(f.db, f.request);
  assert.equal(f.remoteHead(), f.base);
  assert.equal(result.code, 'TARGET_HEAD_STALE');
  assert.equal(readIntegrationAttempt(f.db, f.request.commandId).receiptId, null);
});

test('integration sends only the approved commit if main moves inside the push window', async (t) => {
  const f = await approvedMerge(t);
  const result = await mergeApprovedSubmission(f.db, f.request, {
    pushIntegratedMain: (cwd, args) => {
      git(cwd, ['commit', '--allow-empty', '-m', 'later work']);
      return pushIntegratedMain(cwd, args);
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.remoteHead(), f.sourceCommit);
  assert.equal(result.integratedCommit, f.sourceCommit);
  assert.notEqual(git(f.mainPath, ['rev-parse', 'HEAD']), f.sourceCommit);
});

test('main push failure preserves local integration and the same command resumes only push', async (t) => {
  const f = await fixture(t);
  const { begun, reviewed } = await approve(f);
  const request = {
    commandId: 'merge-push-retry', sessionId: 'session-main', submissionId: f.submissionId,
    claimId: begun.claimId, expectedRevision: 2,
    expectedSubmissionRevision: reviewed.submissionRevision,
    expectedClaimRevision: reviewed.claimRevision,
    summary: '接入并重试推送',
  };
  let pushes = 0;
  const first = await mergeApprovedSubmission(f.db, request, {
    pushIntegratedMain: async () => {
      pushes += 1;
      throw new Error('offline');
    },
  });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'INTEGRATION_PUSH_FAILED');
  assert.equal(first.localIntegrated, true);
  assert.equal(git(f.mainPath, ['rev-parse', 'HEAD']), f.sourceCommit);

  const second = await mergeApprovedSubmission(f.db, request, {
    pushIntegratedMain: async (...args) => {
      pushes += 1;
      return pushIntegratedMain(...args);
    },
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(pushes, 2);
  assert.equal(readIntegrationAttempt(f.db, request.commandId).state, 'completed');
});

test('crash after fast-forward recovers after real progress advances the revision without duplicate receipt', async (t) => {
  const f = await fixture(t);
  const { begun, reviewed } = await approve(f);
  const request = {
    commandId: 'merge-crash-recovery', sessionId: 'session-main', submissionId: f.submissionId,
    claimId: begun.claimId, expectedRevision: 2,
    expectedSubmissionRevision: reviewed.submissionRevision,
    expectedClaimRevision: reviewed.claimRevision,
    summary: '崩溃恢复合并',
  };
  await assert.rejects(
    mergeApprovedSubmission(f.db, request, {
      faultInjector: async (point) => {
        if (point === 'after_fast_forward_before_persist') {
          throw Object.assign(new Error('simulated crash'), { simulateCrash: true });
        }
      },
    }),
    /simulated crash/,
  );
  assert.equal(readIntegrationAttempt(f.db, request.commandId).state, 'prepared');
  assert.equal(git(f.mainPath, ['rev-parse', 'HEAD']), f.sourceCommit);
  const progress = appendProgressEvent(f.db, {
    sessionId: 'session-main', clientRequestId: 'progress-after-interruption', expectedRevision: 2,
    status: 'active', summary: '合并中断，准备恢复已保存的操作',
  });
  assert.equal(progress.ok, true, JSON.stringify(progress));
  assert.equal(progress.revision, 3);
  const recovered = await mergeApprovedSubmission(f.db, request);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM integration_receipts').get().count, 1);
});

for (const ownershipChange of ['lease', 'relay']) test(`an interrupted merge cannot resume after ${ownershipChange} ownership changes`, async (t) => {
  const f = await fixture(t);
  const { begun, reviewed } = await approve(f);
  const request = {
    commandId: 'merge-owner-changed', sessionId: 'session-main', submissionId: f.submissionId,
    claimId: begun.claimId, expectedRevision: 2,
    expectedSubmissionRevision: reviewed.submissionRevision,
    expectedClaimRevision: reviewed.claimRevision, summary: '验证恢复归属',
  };
  await assert.rejects(mergeApprovedSubmission(f.db, request, {
    faultInjector(point) {
      if (point === 'after_fast_forward_before_persist') {
        throw Object.assign(new Error('interrupted'), { simulateCrash: true });
      }
    },
  }), /interrupted/);
  if (ownershipChange === 'lease') {
    f.db.prepare('UPDATE write_leases SET generation = generation + 1 WHERE run_id = ?').run('session-main');
  } else {
    const relay = createRelay(f.db, {
      sessionId: 'session-main', clientRequestId: 'transfer-interrupted-merge', expectedRevision: 2,
      nextSessionFocus: '检查未完成的合并', summary: '保留部分合并状态', currentState: '等待接手',
      completedItems: [], pendingItems: ['处理合并'], decisions: [], artifactRefs: [], risks: [], suggestedSkills: [],
    });
    assert.equal(relay.ok, true, JSON.stringify(relay));
    const resumed = resumeRelay(f.db, { continueCode: relay.continueCode, clientRequestId: 'new-conversation' });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
  }
  const recovered = await mergeApprovedSubmission(f.db, request, {
    pushIntegratedMain() { assert.fail('Lost owner must not push'); },
  });
  assert.equal(recovered.code, 'INTEGRATION_BINDING_MISMATCH');
  assert.equal(f.db.prepare('SELECT state FROM commands WHERE id = ?').get(request.commandId).state, 'received');
  assert.equal(readIntegrationAttempt(f.db, request.commandId).state, 'prepared');
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM integration_receipts').get().count, 0);
});

test('prepared merge re-entry revalidates a submission that was rejected in the meantime', async (t) => {
  const f = await fixture(t);
  const { begun, reviewed } = await approve(f);
  const request = {
    commandId: 'merge-stale-prepared', sessionId: 'session-main', submissionId: f.submissionId,
    claimId: begun.claimId, expectedRevision: 2,
    expectedSubmissionRevision: reviewed.submissionRevision,
    expectedClaimRevision: reviewed.claimRevision,
    summary: '中断后重试合并',
  };
  await assert.rejects(
    mergeApprovedSubmission(f.db, request, {
      faultInjector: async (point) => {
        if (point === 'after_integration_attempt_prepared') {
          throw Object.assign(new Error('simulated crash'), { simulateCrash: true });
        }
      },
    }),
    /simulated crash/,
  );
  assert.equal(readIntegrationAttempt(f.db, request.commandId).state, 'prepared');
  const remoteMainBefore = git(f.remotePath, ['rev-parse', 'refs/heads/main']);

  // 中断窗口内，同一会话用新的请求号把提交改判 rejected。
  const rejected = await recordSessionIntegrationReview(f.db, {
    commandId: 'record-review-rejected',
    sessionId: 'session-main',
    submissionId: f.submissionId,
    claimId: begun.claimId,
    expectedRevision: 2,
    expectedClaimRevision: reviewed.claimRevision,
    verdict: 'rejected',
    summary: '发现回归，改判拒绝',
    findings: ['regression'],
    checks: [],
  });
  assert.equal(rejected.ok, true, JSON.stringify(rejected));
  assert.equal(readSubmission(f.db, f.submissionId).status, 'rejected');

  const retried = await mergeApprovedSubmission(f.db, request, {
    // 若重入仍然跳过状态复查，这些替身会真实执行合并与推送。
    fastForwardMain: async () => { throw new Error('merge must not run for a rejected submission'); },
    pushIntegratedMain: async () => { throw new Error('push must not run for a rejected submission'); },
  });
  assert.equal(retried.ok, false);
  assert.equal(retried.code, 'INTEGRATION_REVISION_CONFLICT');
  assert.equal(retried.status, 'rejected');
  assert.equal(readIntegrationAttempt(f.db, request.commandId).state, 'prepared');
  assert.equal(git(f.remotePath, ['rev-parse', 'refs/heads/main']), remoteMainBefore);
  assert.equal(readSubmission(f.db, f.submissionId).status, 'rejected');
});
