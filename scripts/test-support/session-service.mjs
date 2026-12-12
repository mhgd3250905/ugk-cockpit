import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAssignment } from '../../src/core/assignments.mjs';
import { openCockpitDatabase } from '../../src/core/database.mjs';
import { probeFolder } from '../../src/core/folder-observation.mjs';
import { registerProject } from '../../src/core/projects.mjs';
import { createServiceHandlers } from '../../src/mcp/service-client.mjs';

const worker = fileURLToPath(new URL('../service-worker.mjs', import.meta.url));

// Each test owns a separate service process, project folder and SQLite file.
// Keeping the observer open lets tests inspect durable state even after a crash.
export async function createSessionService(t) {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'ugk-session-service-'));
  const folder = path.join(root, 'project');
  const dbPath = path.join(root, 'cockpit.db');
  let db, child, exited, baseUrl;
  async function stop() {
    if (!child) return;
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exited;
    child = null;
  }
  t.after(async () => {
    await stop();
    db?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(folder);
  db = openCockpitDatabase(dbPath);
  const project = registerProject(db, {
    commandId: 'register', name: 'Session fixture', observation: await probeFolder(folder),
  });
  assert.equal(project.ok, true);

  function invite(mode, id) {
    const result = createAssignment(db, {
      commandId: `invite-${id}`, projectId: project.projectId, agentId: 'Codex', taskId: id, scope: { mode },
    });
    assert.equal(result.ok, true, result.code);
    return result.dispatchCode;
  }

  const chat = (id) => createServiceHandlers({
    baseUrl, workingDirectory: folder, conversationIdentity: { host: 'codex', id },
  });
  async function start(id, faultPoint = null) {
    await stop();
    const config = Buffer.from(JSON.stringify({
      dbPath, token: 'isolated-session-fixture-service-only-000000', authorizedRoots: [folder], faultPoint,
    })).toString('base64url');
    child = spawn(process.execPath, [worker, config], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL',
    });
    exited = new Promise((resolve) => child.once('close', resolve));
    const port = await new Promise((resolve, reject) => {
      let stdout = '', stderr = '';
      child.once('error', reject);
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1024); });
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (!stdout.includes('\n')) return;
        try { resolve(JSON.parse(stdout).port); } catch (error) { reject(error); }
      });
      exited.then((code) => reject(new Error(`Service exited before ready (${code}): ${stderr}`)));
    });
    baseUrl = `http://127.0.0.1:${port}`;
    return chat(id);
  }

  return { db, invite, chat, start, stop, waitForExit: () => exited };
}
