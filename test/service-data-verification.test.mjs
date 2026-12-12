import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { copyFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { verifyServiceData } from '../scripts/verify-service-data.mjs';
import { databaseLocationIdentity } from '../src/core/identity-migration.mjs';

test('startup rejects an empty service over existing data and verifies project details', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ugk-startup-data-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'cockpit.db');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE projects (id TEXT); INSERT INTO projects VALUES ('existing');");
  db.close();
  let projects = [];
  let detailOk = true;
  let detailId = 'existing';
  let reportIdentity = true;
  let replaceBeforeDetail = false;
  const identity = databaseLocationIdentity(dbPath);
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/') {
      response.setHeader('set-cookie', 'session=test; HttpOnly');
      return response.end('{}');
    }
    assert.equal(request.headers.cookie, 'session=test');
    if (request.url === '/api/v1/dashboard') {
      if (reportIdentity && request.headers['x-ugk-verify-database'] === '1') {
        response.setHeader('x-ugk-database-identity', identity);
      }
      return response.end(JSON.stringify({ ok: true, projects }));
    }
    if (replaceBeforeDetail) {
      // The fixture is closed; simulate switching the path mid-check.
      renameSync(dbPath, dbPath + '.old');
      copyFileSync(dbPath + '.old', dbPath);
    }
    response.statusCode = detailOk ? 200 : 500;
    response.end(JSON.stringify({ ok: detailOk, project: { id: detailId } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  await assert.rejects(verifyServiceData(root, url), /Database\/service project mismatch/);
  projects = [{ id: 'existing' }];
  assert.equal(await verifyServiceData(root, url), 1);
  await t.test('an older listener cannot prove database identity', async (child) => {
    child.after(() => { reportIdentity = true; });
    reportIdentity = false;
    await assert.rejects(verifyServiceData(root, url), /did not report.*database identity/);
  });
  await t.test('a repeated project id is not a matching dashboard', async (child) => {
    child.after(() => projects.pop());
    projects.push({ id: 'existing' });
    await assert.rejects(verifyServiceData(root, url), /Database\/service project mismatch/);
  });
  const updated = new DatabaseSync(path.join(root, 'cockpit.db'));
  updated.exec(`
    ALTER TABLE projects ADD COLUMN removed_at TEXT;
    ALTER TABLE projects ADD COLUMN archived_at TEXT;
    INSERT INTO projects VALUES ('removed', '2026-09-12', NULL), ('archived', NULL, '2026-09-12');
  `);
  updated.close();
  assert.equal(await verifyServiceData(root, url), 1);
  detailOk = false;
  await assert.rejects(verifyServiceData(root, url), /Project detail failed/);
  detailOk = true;
  await t.test('a successful detail for a different project fails verification', async (child) => {
    child.after(() => { detailId = 'existing'; });
    detailId = 'some-other-project';
    await assert.rejects(verifyServiceData(root, url), /Project detail failed/);
  });
  await t.test('a database file replaced mid-verification is rejected', async () => {
    replaceBeforeDetail = true;
    await assert.rejects(verifyServiceData(root, url), /Database\/service file mismatch/);
  });
});
