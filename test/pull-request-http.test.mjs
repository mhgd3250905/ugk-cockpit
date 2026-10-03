import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCockpitDatabase } from '../src/core/database.mjs';
import { probeFolder } from '../src/core/folder-observation.mjs';
import { registerProject } from '../src/core/projects.mjs';
import { createCockpitHttpServer } from '../src/service/http-server.mjs';

const TOKEN = 'pull-request-http-fixture-token-over-32-characters';
const empty = {
  state: 'checking', hasOpenPullRequests: null, openCount: null,
  repository: null, remote: null, pullRequests: [], truncated: false,
  checkedAt: null, stale: false, nextCheckAt: null, code: null,
  message: null, requiredAction: null,
};
const open = {
  ...empty, state: 'open', hasOpenPullRequests: true, openCount: 1,
  repository: 'fixture/project', remote: 'origin',
  checkedAt: '2026-10-03T12:00:00.000Z',
  pullRequests: [{ number: 7, url: 'https://github.com/fixture/project/pull/7',
    baseRefName: 'release', headRefName: 'feature', isDraft: true }],
};

async function fixture(t, monitor) {
  const tempRoot = realpathSync(os.tmpdir());
  const container = mkdtempSync(path.join(tempRoot, 'ugk-pr-http-'));
  const projectRoot = path.join(container, 'project');
  mkdirSync(projectRoot);
  const dbPath = path.join(container, 'cockpit.db');
  const db = openCockpitDatabase(dbPath);
  const registered = registerProject(db, {
    commandId: 'register-pr-http', name: 'PR Reminder Project',
    authorizedRoot: projectRoot, observation: await probeFolder(projectRoot),
  });
  assert.equal(registered.ok, true);
  db.close();
  const service = await createCockpitHttpServer({
    dbPath, token: TOKEN, pullRequestMonitorFactory: () => monitor,
  });
  const origin = `http://${service.host}:${service.port}`;
  const shell = await fetch(origin);
  const cookie = shell.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  await shell.arrayBuffer();
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(path.resolve(container)), tempRoot);
    rmSync(container, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return {
    projectId: registered.projectId, dbPath, service,
    async get(route, kind = 'browser') {
      const headers = kind === 'browser' ? { cookie }
        : kind === 'bearer' ? { authorization: `Bearer ${TOKEN}` } : {};
      const response = await fetch(`${origin}${route}`, { headers, signal: AbortSignal.timeout(5000) });
      return { status: response.status, body: await response.json() };
    },
  };
}

test('browser dashboard and detail expose a PR snapshot without awaiting the remote query', async (t) => {
  let snapshot = empty;
  let resolveQuery;
  const pending = new Promise((resolve) => { resolveQuery = resolve; });
  const reads = [];
  const f = await fixture(t, {
    peek: () => snapshot,
    read(id, options) { reads.push({ id, options }); return pending; },
    close() { resolveQuery(snapshot); },
  });
  const dashboard = await f.get('/api/v1/dashboard');
  assert.equal(dashboard.status, 200);
  assert.deepEqual(dashboard.body.projects[0].pullRequests, empty);
  assert.equal(dashboard.body.projects[0].status, 'ready');
  assert.equal(reads[0].id, f.projectId);
  snapshot = open;
  const detail = await f.get(`/api/v1/projects/${f.projectId}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.project.pullRequests, open);
  assert.equal(detail.body.project.status, 'ready', 'a PR must not replace the work-session state');
  resolveQuery(open);
});

test('copy refresh is scoped to a registered project and explicitly bypasses the TTL', async (t) => {
  const reads = [];
  const f = await fixture(t, {
    peek: () => empty,
    async read(id, options) { reads.push({ id, options }); return open; },
    close() {},
  });
  const route = `/api/v1/projects/${f.projectId}/pull-requests`;
  const result = await f.get(`${route}?refresh=1`);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, projectId: f.projectId, pullRequests: open });
  assert.deepEqual(reads, [{ id: f.projectId, options: { force: true } }]);
  const unknown = await f.get('/api/v1/projects/unknown/pull-requests?refresh=1');
  assert.equal(unknown.status, 404);
  assert.equal(reads.length, 1, 'unregistered paths cannot reach the monitor');
  const db = openCockpitDatabase(f.dbPath, { migrate: false });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM commands').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM assignments').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM runs').get().count, 0);
  db.close();
});

test('PR refresh requires the workbench browser session and bearer reads do not schedule checks', async (t) => {
  let reads = 0;
  const f = await fixture(t, {
    peek: () => empty,
    async read() { reads++; return open; },
    close() {},
  });
  const route = `/api/v1/projects/${f.projectId}/pull-requests?refresh=1`;
  for (const kind of ['anonymous', 'bearer']) {
    assert.equal((await f.get(route, kind)).status, 401);
  }
  assert.equal((await f.get('/api/v1/dashboard', 'bearer')).status, 200);
  assert.equal((await f.get(`/api/v1/projects/${f.projectId}`, 'bearer')).status, 200);
  assert.equal(reads, 0);
});

test('a failed refresh preserves a stale positive observation instead of clearing the reminder', async (t) => {
  const stale = { ...open, state: 'unavailable', stale: true, code: 'NETWORK_ERROR',
    message: '暂时无法检查 PR。', requiredAction: '请检查网络后重试。' };
  const f = await fixture(t, { peek: () => stale, read: async () => stale, close() {} });
  const result = await f.get(`/api/v1/projects/${f.projectId}/pull-requests?refresh=1`);
  assert.equal(result.status, 200);
  assert.equal(result.body.pullRequests.hasOpenPullRequests, true);
  assert.equal(result.body.pullRequests.stale, true);
  assert.equal(result.body.pullRequests.code, 'NETWORK_ERROR');
});

test('archived projects do not schedule background PR queries', async (t) => {
  let reads = 0;
  const f = await fixture(t, { peek: () => empty, read: async () => { reads++; return open; }, close() {} });
  const db = openCockpitDatabase(f.dbPath, { migrate: false });
  db.prepare('UPDATE projects SET archived_at = ? WHERE id = ?').run('2026-10-03T12:00:00.000Z', f.projectId);
  db.close();
  const dashboard = await f.get('/api/v1/dashboard');
  assert.equal(dashboard.body.projects.length, 0);
  assert.equal(dashboard.body.archivedProjects.length, 1);
  assert.equal((await f.get(`/api/v1/projects/${f.projectId}`)).status, 200);
  assert.equal(reads, 0);
});

test('service shutdown drains cancelled PR observations before returning', async (t) => {
  let release;
  let cancellationStarted = false;
  const cancelled = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, {
    peek: () => empty, read: async () => empty,
    close() { cancellationStarted = true; return cancelled; },
  });
  let finished = false;
  const closing = f.service.close().then(() => { finished = true; });
  try {
    await new Promise(setImmediate);
    assert.equal(cancellationStarted, true);
    assert.equal(finished, false, 'the database must remain open until observations settle');
  } finally {
    release();
    await closing;
  }
  assert.equal(finished, true);
});
