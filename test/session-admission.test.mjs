import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionService } from '../scripts/test-support/session-service.mjs';
import { issueConversationTransfer } from '../src/core/conversation-transfers.mjs';

const init = (initCode, id) => ({
  initCode, clientRequestId: id, currentTask: 'Continue current work', currentState: 'Working',
});

function snapshot(db) {
  const queries = [
    'SELECT id, status, revision, session_id FROM assignments ORDER BY id',
    'SELECT id, state, accepted_session_id FROM dispatch_grants ORDER BY id',
    'SELECT id, state FROM commands ORDER BY id',
    'SELECT id, revision, lifecycle FROM runs ORDER BY id',
    'SELECT id, lease_generation FROM worktrees ORDER BY id',
    'SELECT * FROM write_leases ORDER BY worktree_id',
    'SELECT id FROM snapshots ORDER BY id',
    'SELECT id FROM progress_events ORDER BY id',
    'SELECT id FROM handoff_receipts ORDER BY id',
    'SELECT session_id, revoked, owner_locator, bound_at, accepted_revision FROM conversation_bindings ORDER BY session_id',
    'SELECT count(*) AS n FROM work_session_nodes',
  ];
  return queries.map((sql) => db.prepare(sql).all());
}

for (const mode of ['adopt', 'write', 'standby']) {
  test(`${mode} admission: lease conflict preserves the invitation and exact request across restart`, async (t) => {
    const f = await createSessionService(t);
    const first = f.invite('adopt', 'first');
    const second = f.invite(mode, 'second');
    const owner = await f.start('owner');
    const active = await owner.ugk_work_init(init(first, 'start-first'));
    const waiting = mode === 'standby'
      ? await f.chat('next').ugk_work_accept({ dispatchCode: second, clientRequestId: 'standby' })
      : null;
    const attempt = (chat) => {
      if (mode === 'adopt') return chat.ugk_work_init(init(second, 'start-second'));
      if (mode === 'write') return chat.ugk_work_accept({ dispatchCode: second, clientRequestId: 'start-second' });
      return chat.ugk_work_begin({
        sessionId: waiting.sessionId, clientRequestId: 'start-second', expectedRevision: waiting.revision,
        task: 'Start standby task',
      });
    };
    const before = snapshot(f.db);
    await assert.rejects(attempt(f.chat('next')), { code: 'WRITE_LEASE_CONFLICT' });
    assert.deepEqual(snapshot(f.db), before);
    const done = await owner.ugk_work_finish({
      sessionId: active.sessionId, expectedRevision: active.revision, clientRequestId: 'finish-first',
      outcome: 'completed', summary: 'done', nextStep: 'none', acknowledgements: ['unattributed_changes'],
    });
    assert.equal(done.status, 'completed');

    const next = await f.start('next');
    const started = await attempt(next);
    assert.equal(started.status, 'active');
    assert.equal(started.revision, mode === 'adopt' ? 2 : 1);
    const after = snapshot(f.db);
    assert.equal((await attempt(next)).sessionId, started.sessionId);
    assert.deepEqual(snapshot(f.db), after);
    assert.equal((await next.ugk_work_context({})).canContinue, true);
    assert.equal(f.db.prepare('SELECT run_id FROM write_leases').get().run_id, started.sessionId);
  });
}

test('replaying a completed init cannot replace a newer active session in the same chat', async (t) => {
  const f = await createSessionService(t);
  const args = init(f.invite('adopt', 'first'), 'first');
  const owner = await f.start('owner');
  const first = await owner.ugk_work_init(args);
  const finished = await owner.ugk_work_finish({
    sessionId: first.sessionId, expectedRevision: first.revision, clientRequestId: 'finish-first',
    outcome: 'completed', summary: 'done', nextStep: 'none', acknowledgements: ['unattributed_changes'],
  });
  assert.equal(finished.revision, 3);
  const second = await owner.ugk_work_init(init(f.invite('adopt', 'second'), 'second'));
  assert.equal((await owner.ugk_work_context({})).sessionId, second.sessionId);
  const before = snapshot(f.db);
  const restarted = await f.start('owner');
  await assert.rejects(restarted.ugk_work_init(args), { code: 'SESSION_NOT_ACTIVE' });
  const context = await restarted.ugk_work_context({});
  assert.equal(context.sessionId, second.sessionId);
  assert.equal(context.canContinue, true);
  assert.deepEqual(snapshot(f.db), before);
});

test('active init replay reads current revision and respects a pending transfer', async (t) => {
  const f = await createSessionService(t);
  const args = init(f.invite('adopt', 'first'), 'first');
  const owner = await f.start('owner');
  const first = await owner.ugk_work_init(args);
  const progress = await owner.ugk_work_progress({
    sessionId: first.sessionId, expectedRevision: first.revision, clientRequestId: 'progress',
    status: 'working', summary: 'updated',
  });
  const before = snapshot(f.db);
  const replay = await owner.ugk_work_init(args);
  assert.equal(replay.revision, progress.revision);
  assert.equal(replay.capabilities.writeSession, true);
  await assert.rejects(f.chat('another').ugk_work_init(args), { code: 'CONVERSATION_BINDING_CONFLICT' });
  assert.deepEqual(snapshot(f.db), before);

  const pending = issueConversationTransfer(f.db, {
    sessionId: first.sessionId, clientRequestId: 'transfer', expectedRevision: progress.revision,
  }, { authorizationKey: 'session-admission-test-transfer' });
  assert.equal(pending.ok, true);
  const frozen = snapshot(f.db);
  await assert.rejects(owner.ugk_work_init(args), { code: 'CONVERSATION_BINDING_CONFLICT' });
  assert.deepEqual(snapshot(f.db), frozen);
});

test('replaying standby acceptance neither selects an old session nor demotes a promoted one', async (t) => {
  const f = await createSessionService(t);
  const args = { dispatchCode: f.invite('standby', 'one'), clientRequestId: 'one' };
  const owner = await f.start('owner');
  await owner.ugk_work_accept(args);
  const latest = { dispatchCode: f.invite('standby', 'two'), clientRequestId: 'two' };
  const current = await owner.ugk_work_accept(latest);
  const before = snapshot(f.db);
  assert.equal((await owner.ugk_work_accept(args)).status, 'waiting_for_instruction');
  assert.equal((await owner.ugk_work_context({})).sessionId, current.sessionId);
  assert.deepEqual(snapshot(f.db), before);
  const started = await owner.ugk_work_begin({
    sessionId: current.sessionId, expectedRevision: current.revision, clientRequestId: 'begin', task: 'Begin work',
  });
  const replay = await owner.ugk_work_accept(latest);
  assert.equal(replay.status, 'active');
  assert.equal(replay.task, 'Begin work');
  assert.equal(replay.leaseGeneration, started.leaseGeneration);
  assert.equal(replay.capabilities.writeSession, true);
});

test('neither waiting nor consumed relay can be undone by replaying the initial dispatch', async (t) => {
  const f = await createSessionService(t);
  const args = init(f.invite('adopt', 'first'), 'first');
  const owner = await f.start('owner');
  const first = await owner.ugk_work_init(args);
  const prepared = await owner.ugk_work_relay({
    sessionId: first.sessionId, expectedRevision: first.revision, clientRequestId: 'prepare',
    nextSessionFocus: 'continue', summary: 'ready', currentState: 'active',
    completedItems: [], pendingItems: [], decisions: [], artifactRefs: [], risks: [], suggestedSkills: [],
  });
  await assert.rejects(owner.ugk_work_init(args), { code: 'CONVERSATION_BINDING_CONFLICT' });
  const next = f.chat('next');
  await next.ugk_work_resume({ continueCode: prepared.continueCode, clientRequestId: 'resume' });
  const before = snapshot(f.db);
  await assert.rejects(owner.ugk_work_init(args), { code: 'CONVERSATION_BINDING_CONFLICT' });
  await assert.rejects(next.ugk_work_init(args), { code: 'CONVERSATION_BINDING_CONFLICT' });
  assert.deepEqual(snapshot(f.db), before);
  assert.equal((await next.ugk_work_context({})).canContinue, true);
});

test('init process termination rolls back acceptance or commits the entire owner and revision', async (t) => {
  const f = await createSessionService(t);
  const args = init(f.invite('adopt', 'first'), 'start-first');
  const before = snapshot(f.db);
  const interrupted = await f.start('owner', 'start.after_lease_insert');
  await assert.rejects(interrupted.ugk_work_init(args));
  assert.equal(await f.waitForExit(), 91);
  assert.deepEqual(snapshot(f.db), before);

  const lost = await f.start('owner', 'start.after_transaction_commit_before_response');
  await assert.rejects(lost.ugk_work_init(args));
  assert.equal(await f.waitForExit(), 91);
  const committed = snapshot(f.db);
  const recovered = await f.start('owner');
  const context = await recovered.ugk_work_context({});
  assert.equal(context.canContinue, true);
  assert.equal(context.revision, 2);
  assert.equal((await recovered.ugk_work_init(args)).sessionId, context.sessionId);
  assert.deepEqual(snapshot(f.db), committed);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM work_session_nodes').get().n, 1);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('finish process termination preserves either the active owner or one complete terminal receipt', async (t) => {
  const f = await createSessionService(t);
  const args = init(f.invite('adopt', 'first'), 'start-first');
  const owner = await f.start('owner', 'finish.after_lease_release');
  const active = await owner.ugk_work_init(args);
  const finish = {
    sessionId: active.sessionId, expectedRevision: active.revision, clientRequestId: 'finish',
    outcome: 'completed', summary: 'done', nextStep: 'none', acknowledgements: ['unattributed_changes'],
  };
  const before = snapshot(f.db);
  await assert.rejects(owner.ugk_work_finish(finish));
  assert.equal(await f.waitForExit(), 91);
  assert.deepEqual(snapshot(f.db), before);

  const lost = await f.start('owner', 'finish.after_transaction_commit_before_response');
  assert.equal((await lost.ugk_work_context({})).canContinue, true);
  await assert.rejects(lost.ugk_work_finish(finish));
  assert.equal(await f.waitForExit(), 91);
  const committed = snapshot(f.db);
  const recovered = await f.start('owner');
  const context = await recovered.ugk_work_context({});
  assert.equal(context.status, 'completed');
  assert.equal(context.revision, active.revision + 1);
  const replay = await recovered.ugk_work_finish(finish);
  assert.equal(replay.status, 'completed');
  assert.equal(replay.revision, context.revision);
  assert.deepEqual(snapshot(f.db), committed);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM handoff_receipts').get().n, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM write_leases').get().n, 0);
});
