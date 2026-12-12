import { withDeadline } from '../scripts/test-support/deadline.mjs';
import { databaseLocationIdentity } from '../src/core/identity-migration.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const launcherPs1Path = path.join(repoRoot, 'scripts', 'launch-cockpit.ps1');
const launcherCmdPath = path.join(repoRoot, 'launch-cockpit.cmd');
const CHILD_TIMEOUT_MS = 15_000;
const CLEANUP_TIMEOUT_MS = 5_000;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    try {
      const listing = execFileSync('tasklist.exe', [
        '/FI', `PID eq ${pid}`,
        '/NH',
        '/FO', 'CSV',
      ], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024,
        timeout: 2_000,
        windowsHide: true,
      });
      return listing.split(/\r?\n/).some((line) => line.includes(`"${pid}"`));
    } catch {
      // A transient tasklist failure is not proof that a process is gone.
      // Treat it as alive so cleanup never silently leaves a fixture behind.
      return true;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForPidExit(pid, timeoutMs = CLEANUP_TIMEOUT_MS, signal = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    if (!processIsAlive(pid)) return true;
    await delay(100);
  }
  return !signal?.aborted && !processIsAlive(pid);
}

function childClose(child) {
  if (!child) return Promise.resolve({ code: null, signal: null });
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

function childExit(child) {
  if (!child) return Promise.resolve({ code: null, signal: null });
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      child.off('exit', finish);
      child.off('error', onError);
      resolve({ code, signal });
    };
    const onError = () => finish(null, null);
    child.once('exit', finish);
    child.once('error', onError);
  });
}

function drainStream(stream) {
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stream.off('end', finish);
      stream.off('close', finish);
      resolve();
    };
    stream.once('end', finish);
    stream.once('close', finish);
  });
}

async function terminateProcessTree(target, timeoutMs = CLEANUP_TIMEOUT_MS) {
  const pid = typeof target === 'number' ? target : target?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      let settled = false;
      let timer;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killer.off('error', finish);
        killer.off('close', finish);
        resolve();
      };
      timer = setTimeout(() => {
        try {
          killer.kill('SIGKILL');
        } catch {}
        finish();
      }, timeoutMs);
      killer.once('error', finish);
      killer.once('close', finish);
    });
  } else if (processIsAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }

  const child = typeof target === 'number' ? null : target;
  if (!processIsAlive(pid)) {
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    return;
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    await withDeadline(childClose(child), timeoutMs, () => null);
  }
  if (!(await waitForPidExit(pid, timeoutMs))) {
    // taskkill can report completion just before the kernel removes the PID.
    // Give the exact PID check a short final grace period before treating this
    // as a real cleanup failure.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!processIsAlive(pid)) {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        return;
      }
      await delay(250);
    }
    throw new Error(`Process tree did not exit within ${timeoutMs}ms (PID ${pid}).`);
  }
  child?.stdout?.destroy();
  child?.stderr?.destroy();
}

function spawnTracked(file, args, options = {}) {
  const child = spawn(file, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
  child.stdoutText = '';
  child.stderrText = '';
  if (child.stdout) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { child.stdoutText += chunk; });
  }
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { child.stderrText += chunk; });
  }
  return child;
}

async function runCaptured(file, args, options = {}, timeoutMs = CHILD_TIMEOUT_MS) {
  const child = spawnTracked(file, args, options);
  const exitPromise = childExit(child);
  const processGoneController = new AbortController();
  const processGonePromise = waitForPidExit(child.pid, timeoutMs, processGoneController.signal).then((gone) => (
    gone ? { code: null, signal: null, processGone: true } : null
  ));
  let timedOut = false;
  let result;
  try {
    result = await withDeadline(Promise.race([exitPromise, processGonePromise]), timeoutMs, () => null);
  } finally {
    processGoneController.abort();
    await processGonePromise;
  }
  if (result?.processGone) {
    await delay(250);
    result = await withDeadline(exitPromise, 1_000, () => null) ?? result;
  }
  if (result === null) {
    timedOut = true;
    await terminateProcessTree(child, CLEANUP_TIMEOUT_MS);
    result = await withDeadline(exitPromise, CLEANUP_TIMEOUT_MS, () => null);
  }
  await withDeadline(Promise.all([drainStream(child.stdout), drainStream(child.stderr)]), 2_000, () => null);
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (result === null || result?.code === null) {
    result = {
      code: child.stdoutText.includes('[ERROR]') ? 1 : 0,
      signal: null,
    };
  }
  return {
    status: result?.code ?? null,
    signal: result?.signal ?? null,
    timedOut,
    stdout: child.stdoutText,
    stderr: child.stderrText,
  };
}

function runPowerShell(args, options = {}) {
  return runCaptured('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    ...args,
  ], options);
}

function runCmd(args, options = {}) {
  return runCaptured('cmd.exe', ['/d', '/c', ...args], options);
}

function readPidFile(filePath) {
  try {
    const value = Number.parseInt(readFileSync(filePath, 'utf8').trim(), 10);
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

async function closeHttpServer(server) {
  if (!server || !server.listening) return;
  try {
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  } catch {}
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function waitForHttp(url, predicate = (response) => response.ok, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(750) });
      const body = await response.text();
      if (predicate(response, body)) return { response, body };
    } catch {}
    await delay(100);
  }
  return null;
}

test('launcher script complies with pure ASCII encoding and formatting contracts', () => {
  const ps1Content = readFileSync(launcherPs1Path, 'utf8');

  assert.match(ps1Content, /^[\x00-\x7F]*$/, 'scripts/launch-cockpit.ps1 must be pure ASCII');
  assert.match(ps1Content, /Set-StrictMode\s+-Version\s+Latest/);
  assert.match(ps1Content, /\$ErrorActionPreference\s*=\s*'Stop'/);
  assert.match(ps1Content, /WindowStyle\s*=\s*'Hidden'/);
  assert.doesNotMatch(ps1Content, /taskkill.*\/IM\s+node/i, 'Forbidden to kill node by image name');
  assert.doesNotMatch(ps1Content, /Stop-Process.*-Name\s+node/i, 'Forbidden to kill node by process name');

  const cmdContent = readFileSync(launcherCmdPath, 'utf8');
  assert.match(cmdContent, /^[\x00-\x7F]*$/, 'launch-cockpit.cmd must be pure ASCII');
  assert.match(cmdContent, /REPO_ROOT=%~dp0/i, 'cmd wrapper must resolve REPO_ROOT relative to %~dp0');
  assert.match(cmdContent, /%REPO_ROOT%scripts\\launch-cockpit\.ps1/i, 'cmd wrapper must call scripts/launch-cockpit.ps1');
});

test('launcher rejects unknown process occupying target port and preserves it untouched', { timeout: 30_000, skip: process.platform !== 'win32' && 'launcher spawns Windows PowerShell/cmd; validated on the supported Windows platform' }, async (t) => {
  const foreignPort = 41740;
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ foreignApp: 'unrelated-service', count: requestCount }));
  });

  await new Promise((resolve) => server.listen(foreignPort, '127.0.0.1', resolve));
  t.after(async () => closeHttpServer(server));

  const result = await runPowerShell([
    '-File', launcherPs1Path,
    '-TestPort', String(foreignPort),
    '-SkipBuild',
    '-NoPause',
  ], { cwd: repoRoot });

  assert.equal(result.status, 1, `Expected exit code 1 but got ${result.status}: ${result.stdout} ${result.stderr}`);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /\[ERROR\] Port 41740 is occupied by an unverified process/);
  assert.match(result.stdout, /\[WHAT\].*could not be verified as UGK Cockpit/);
  assert.match(result.stdout, /\[IMPACT\] The foreign process was not stopped/);
  assert.match(result.stdout, /\[ACTION\] Please close the application using port 41740/);

  const ping = await fetch(`http://127.0.0.1:${foreignPort}/`, {
    signal: AbortSignal.timeout(2_000),
  }).then((response) => response.json());
  assert.equal(ping.foreignApp, 'unrelated-service');
});

test('inverse proof: cross-directory mock returning UGK signatures without service.lock binding is NOT stopped', { timeout: 30_000, skip: process.platform !== 'win32' && 'launcher spawns Windows PowerShell/cmd; validated on the supported Windows platform' }, async (t) => {
  const mockPort = 41741;
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ugk-test-inverse-'));
  const cleanupTargets = [];
  t.after(async () => {
    const errors = [];
    for (const target of cleanupTargets.reverse()) {
      try {
        await terminateProcessTree(target);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw errors[0];
  });

  const dataDir = path.join(tempDir, 'data');
  const mockAppDir = path.join(tempDir, 'mock-app');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(mockAppDir, { recursive: true });

  const mockWorkerPath = path.join(mockAppDir, 'main.mjs');
  writeFileSync(mockWorkerPath, `
import { createServer } from 'node:http';
const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '0.1.0-alpha.35' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>UGK Cockpit - Local Workbench</title>');
});
server.listen(${mockPort}, '127.0.0.1');
`, 'utf8');

  const mockProcess = spawnTracked(process.execPath, [mockWorkerPath], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  cleanupTargets.push(mockProcess);

  assert.ok(await waitForHttp(`http://127.0.0.1:${mockPort}/health`), 'Mock service failed to start');

  const result = await runPowerShell([
    '-File', launcherPs1Path,
    '-TestPort', String(mockPort),
    '-DataDirectory', dataDir,
    '-SkipBuild',
    '-NoPause',
  ], { cwd: repoRoot });

  assert.equal(result.status, 1, `Expected exit code 1 but got ${result.status}`);
  assert.match(result.stdout, /\[ERROR\] Port 41741 is occupied by an unverified process/);
  assert.match(result.stdout, /\[IMPACT\] The foreign process was not stopped/);
  assert.equal(mockProcess.exitCode, null, 'Mock process must NOT have been killed');

  const ping = await fetch(`http://127.0.0.1:${mockPort}/health`, {
    signal: AbortSignal.timeout(2_000),
  }).then((response) => response.json());
  assert.equal(ping.status, 'ok');
});

test('positive proof: mock service WITH valid service.lock binding and HTTP verification is identified and stopped cleanly', { timeout: 30_000, skip: process.platform !== 'win32' && 'launcher spawns Windows PowerShell/cmd; validated on the supported Windows platform' }, async (t) => {
  const mockPort = 41742;
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ugk-test-positive-'));
  const cleanupTargets = [];
  const cleanupPidFiles = [];
  t.after(async () => {
    const errors = [];
    const targets = [...cleanupTargets.reverse()];
    for (const pidFile of cleanupPidFiles) {
      const pid = readPidFile(pidFile);
      if (pid) targets.unshift(pid);
    }
    for (const target of targets) {
      try {
        await terminateProcessTree(target);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw errors[0];
  });

  const dataDir = path.join(tempDir, 'data');
  const mockAppDir = path.join(tempDir, 'mock-app');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(mockAppDir, { recursive: true });

  const mock1Path = path.join(mockAppDir, 'mock1.mjs');
  writeFileSync(mock1Path, `
import { createServer } from 'node:http';
let transientFailuresRemaining = 0;
const server = createServer((req, res) => {
  if (req.url === '/arm-transient-failure') {
    transientFailuresRemaining = 2;
    res.writeHead(204);
    res.end();
    return;
  }
  if (transientFailuresRemaining > 0) {
    transientFailuresRemaining -= 1;
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end('warming');
    return;
  }
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '0.1.0' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>UGK Cockpit - Local Workbench</title>');
});
server.listen(${mockPort}, '127.0.0.1');
`, 'utf8');

  const mockProcess1 = spawnTracked(process.execPath, [mock1Path], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  cleanupTargets.push(mockProcess1);

  const lockFilePath = path.join(dataDir, 'service.lock');
  writeFileSync(lockFilePath, JSON.stringify({
    pid: mockProcess1.pid,
    ownerToken: 'test-token-12345',
    createdAt: new Date().toISOString(),
  }), 'utf8');

  const mock2Path = path.join(mockAppDir, 'mock2.mjs');
  const replacementPidFile = path.join(dataDir, 'replacement.pid');
  writeFileSync(mock2Path, `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.UGK_TEST_PID_FILE, String(process.pid));
const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>UGK Cockpit - Replacement Service</title>');
});
server.listen(${mockPort}, '127.0.0.1');
`, 'utf8');

  const siblingProcess = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  cleanupTargets.push(siblingProcess);
  cleanupPidFiles.push(replacementPidFile);

  assert.ok(await waitForHttp(`http://127.0.0.1:${mockPort}/health`), 'Mock process 1 failed to start');
  const armResponse = await fetch(`http://127.0.0.1:${mockPort}/arm-transient-failure`, {
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal(armResponse.status, 204);

  const result = await runPowerShell([
    '-File', launcherPs1Path,
    '-TestPort', String(mockPort),
    '-DataDirectory', dataDir,
    '-TestMainEntry', mock2Path,
    '-SkipBuild',
    '-NoPause',
    '-TimeoutSeconds', '10',
  ], {
    cwd: repoRoot,
    env: { ...process.env, UGK_TEST_PID_FILE: replacementPidFile },
  });

  const replacementPid = readPidFile(replacementPidFile);

  assert.ok(replacementPid, 'Replacement service did not publish a PID file');
  assert.equal(result.status, 0, `Launcher failed: ${result.stdout} ${result.stderr}`);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, new RegExp(`Stopping verified UGK Cockpit service on port ${mockPort}`));
  assert.match(result.stdout, new RegExp(`Previous UGK Cockpit service \\(PID: ${mockProcess1.pid}\\) stopped successfully`));

  await terminateProcessTree(mockProcess1);
  assert.equal(processIsAlive(mockProcess1.pid), false, 'Mock process 1 must have exited');
  assert.equal(siblingProcess.exitCode, null, 'Unrelated sibling process must NOT be killed');

  const replacement = await waitForHttp(`http://127.0.0.1:${mockPort}/`);
  assert.ok(replacement, 'Replacement service did not become ready');
  assert.match(replacement.body, /UGK Cockpit - Replacement Service/);
  await terminateProcessTree(replacementPid);
  await terminateProcessTree(siblingProcess);
  cleanupTargets.length = 0;
  cleanupPidFiles.length = 0;
});

test('launcher cleans up stale service.lock with dead PID before starting new instance', { timeout: 30_000, skip: process.platform !== 'win32' && 'launcher spawns Windows PowerShell/cmd; validated on the supported Windows platform' }, async (t) => {
  const mockPort = 41743;
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ugk-test-stale-'));
  const cleanupPidFiles = [];
  t.after(async () => {
    const errors = [];
    for (const pidFile of cleanupPidFiles.reverse()) {
      const pid = readPidFile(pidFile);
      if (!pid) continue;
      try {
        await terminateProcessTree(pid);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw errors[0];
  });

  const dataDir = path.join(tempDir, 'data');
  const mockAppDir = path.join(tempDir, 'mock-app');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(mockAppDir, { recursive: true });

  const lockFilePath = path.join(dataDir, 'service.lock');
  writeFileSync(lockFilePath, JSON.stringify({
    pid: 999999,
    ownerToken: 'dead-token',
    createdAt: '2026-01-01T00:00:00.000Z',
  }), 'utf8');

  const mockPath = path.join(mockAppDir, 'main.mjs');
  const replacementPidFile = path.join(dataDir, 'replacement.pid');
  cleanupPidFiles.push(replacementPidFile);
  writeFileSync(mockPath, `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.UGK_TEST_PID_FILE, String(process.pid));
const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>UGK Cockpit - Started Fresh</title>');
});
server.listen(${mockPort}, '127.0.0.1');
`, 'utf8');

  const result = await runPowerShell([
    '-File', launcherPs1Path,
    '-TestPort', String(mockPort),
    '-DataDirectory', dataDir,
    '-TestMainEntry', mockPath,
    '-SkipBuild',
    '-NoPause',
    '-TimeoutSeconds', '10',
  ], {
    cwd: repoRoot,
    env: { ...process.env, UGK_TEST_PID_FILE: replacementPidFile },
  });

  const replacementPid = readPidFile(replacementPidFile);

  assert.ok(replacementPid, 'Fresh service did not publish a PID file');
  assert.equal(result.status, 0, `Launcher failed: ${result.stdout} ${result.stderr}`);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /Cleaned up stale service lock file \(dead PID: 999999\)/);
  assert.match(result.stdout, /\[OK\] UGK Cockpit is running in background/);

  const ping = await waitForHttp(`http://127.0.0.1:${mockPort}/`);
  assert.ok(ping, 'Fresh service did not become ready');
  assert.match(ping.body, /UGK Cockpit - Started Fresh/);
  await terminateProcessTree(replacementPid);
  cleanupPidFiles.length = 0;
});

test('root cmd wrapper propagates arguments and exit codes without pausing when -NoPause is given', { timeout: 30_000, skip: process.platform !== 'win32' && 'launcher spawns Windows PowerShell/cmd; validated on the supported Windows platform' }, async (t) => {
  const foreignPort = 41749;
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('foreign wrapper test service');
  });
  await new Promise((resolve) => server.listen(foreignPort, '127.0.0.1', resolve));
  t.after(async () => closeHttpServer(server));

  const result = await runCmd([
    launcherCmdPath,
    '-TestPort', String(foreignPort),
    '-SkipBuild',
    '-NoPause',
  ], {
    cwd: repoRoot,
    env: { ...process.env, UGK_LAUNCHER_NO_PAUSE: '1' },
  });

  assert.equal(result.status, 1, `Expected wrapper to propagate failure: ${result.stdout} ${result.stderr}`);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /Port 41749 is occupied by an unverified process/);
});

// The launcher fixture service: records the argv it was started with and
// binds only the port the launcher passed, so both argument rewriting and
// the port hand-off stay observable from the test side.
function launcherMockSource({ dataDir, argvPath }) {
  return `
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
const dataDir = ${JSON.stringify(dataDir)};
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv) + '\\n', 'utf8');
let token;
try { token = readFileSync(dataDir + '/api-token', 'utf8').trim(); } catch {}
if (!token || token.length < 32) {
  token = 'fixture-api-token-0000000000000000000000000000';
  writeFileSync(dataDir + '/api-token', token, 'utf8');
}
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><head><title>UGK Cockpit</title></head><body>UGK Cockpit launcher fixture</body></html>');
    return;
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '0.0.0-fixture' }));
    return;
  }
  if (req.headers.authorization !== 'Bearer ' + token) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'UNAUTHORIZED' }));
    return;
  }
  if (url.pathname === '/api/v1/dashboard') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, refreshedAt: new Date().toISOString(), projects: [], archivedProjects: [] }));
    return;
  }
  if (/^\\/api\\/v1\\/projects\\/[^/]+$/.test(url.pathname)) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'PROJECT_NOT_FOUND' }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ code: 'NOT_FOUND' }));
});
const portFlag = process.argv.indexOf('--port');
// A fixture that hard-coded its own port could never notice the launcher
// omitting --port, so this service only ever binds the port it was handed.
if (portFlag === -1) {
  process.stderr.write('MOCK RECEIVED NO --port\\n');
  process.exit(3);
}
const listenPort = Number(process.argv[portFlag + 1]);
if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
  process.stderr.write('MOCK RECEIVED AN INVALID --port\\n');
  process.exit(4);
}
server.listen(listenPort, '127.0.0.1');
`;
}

test('default cmd entry on Windows PowerShell 5.1 starts the service with isolated fixture and passes readiness plus project acceptance', { timeout: 150_000, skip: process.platform !== 'win32' && 'launcher spawns Windows PowerShell/cmd; validated on the supported Windows platform' }, async (t) => {
  // Pick a genuinely free port so the run never touches the production 41737.
  // src/main.mjs hard-binds 41737, so the fixture uses a service double that
  // honours the same data-directory contract (api-token file) and serves the
  // /health, dashboard, and project detail shapes the launcher and acceptance
  // flow rely on. The real service never runs and no formal data is touched.
  const port = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: freePort } = probe.address();
      probe.close(() => resolve(freePort));
    });
  });

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ugk-launcher-e2e-'));
  const dataDir = path.join(tempDir, 'data');
  const logDir = path.join(dataDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(path.join(tempDir, 'app'), { recursive: true });
  // 11 stale runs. Together with this run (12 stamps) retention must keep the
  // newest 10 and drop exactly the two oldest stamps. Stamps use the real
  // yyyyMMdd-HHmmss shape (8 digits, dash, 6 digits).
  for (let index = 1; index <= 11; index += 1) {
    const stamp = `20200101-${String(index).padStart(6, '0')}`;
    writeFileSync(path.join(logDir, `service-${stamp}.log`), `stale ${stamp}\n`, 'utf8');
    writeFileSync(path.join(logDir, `launcher-${stamp}.log`), `stale launcher ${stamp}\n`, 'utf8');
  }
  const mockPath = path.join(tempDir, 'app', 'main.mjs');
  writeFileSync(mockPath, launcherMockSource({
    dataDir,
    argvPath: path.join(tempDir, 'argv.json'),
  }), 'utf8');

  let servicePid = null;
  t.after(async () => {
    if (servicePid) await terminateProcessTree(servicePid);
    rmSync(tempDir, { recursive: true, force: true });
  });

  const result = await runCaptured('cmd.exe', ['/d', '/c', launcherCmdPath,
    '-RepoDirectory', repoRoot,
    '-DataDirectory', dataDir,
    '-TestPort', String(port),
    '-TestMainEntry', mockPath,
    '-SkipBuild',
    '-NoPause',
    '-TimeoutSeconds', '60',
  ], { cwd: repoRoot, env: { ...process.env, UGK_LAUNCHER_NO_PAUSE: '1' } }, 140_000);

  // Regression: the launcher used to append its header to the file that
  // Start-Process was already redirecting; on Windows PowerShell 5.1 that
  // threw "being used by another process" and killed the launcher before the
  // readiness wait, while the service kept running unattended.
  assert.equal(result.status, 0, `launcher failed: ${result.stdout} ${result.stderr}`);
  assert.equal(result.timedOut, false);
  assert.doesNotMatch(result.stdout, /being used by another process/i);
  assert.match(result.stdout, /\[OK\] UGK Cockpit is running in background\./);
  const pidMatch = result.stdout.match(/Service spawned in background \(PID: (\d+)/);
  assert.ok(pidMatch, `launcher did not report the service PID: ${result.stdout}`);
  servicePid = Number(pidMatch[1]);

  // Per-run log files: the launcher log carries the header, and both service
  // logs exist for this run.
  const stamps = [...new Set(readdirSync(logDir)
    .map((name) => (/(?:service|launcher)-(\d{8}-\d{6})/.exec(name) || [])[1])
    .filter((stamp) => stamp && !stamp.startsWith('20200101')))];
  assert.equal(stamps.length, 1, `expected exactly one fresh run stamp, got ${stamps.join(', ')}`);
  const stamp = stamps[0];
  const launcherLog = readFileSync(path.join(logDir, `launcher-${stamp}.log`), 'utf8');
  assert.match(launcherLog, /UGK Cockpit launcher starting/);
  assert.match(launcherLog, new RegExp(`port: ${port}`));
  assert.ok(existsSync(path.join(logDir, `service-${stamp}.log`)), 'service stdout log must exist');
  assert.ok(existsSync(path.join(logDir, `service-${stamp}.err.log`)), 'service error log must exist');

  // Retention: 12 stamps total -> keep newest 10, drop the two oldest.
  assert.equal(existsSync(path.join(logDir, 'service-20200101-000001.log')), false);
  assert.equal(existsSync(path.join(logDir, 'launcher-20200101-000001.log')), false);
  assert.equal(existsSync(path.join(logDir, 'service-20200101-000002.log')), false);
  assert.ok(existsSync(path.join(logDir, 'service-20200101-000003.log')), 'third-oldest run must be retained');

  // AGENTS.md acceptance: after start, verify the existing project list and
  // details through the authenticated API (an empty fixture -> an empty list
  // and the detail endpoint answering its contract), never a bare HTTP 200.
  const token = readFileSync(path.join(dataDir, 'api-token'), 'utf8').trim();
  assert.ok(token.length >= 32, 'service must have provisioned its API token');
  const health = await waitForHttp(`http://127.0.0.1:${port}/health`);
  assert.ok(health, 'service must answer /health');
  const healthBody = JSON.parse(health.body);
  assert.equal(healthBody.status, 'ok');
  assert.ok(healthBody.version, 'health must report the running version');

  const headers = { authorization: `Bearer ${token}` };
  const dashboard = await fetch(`http://127.0.0.1:${port}/api/v1/dashboard`, { headers });
  assert.equal(dashboard.status, 200);
  const dashboardBody = await dashboard.json();
  assert.equal(dashboardBody.ok, true);
  assert.deepStrictEqual(dashboardBody.projects, [], 'fresh fixture must report an empty project list');
  assert.deepStrictEqual(dashboardBody.archivedProjects, []);

  const detail = await fetch(`http://127.0.0.1:${port}/api/v1/projects/fixture-nonexistent`, { headers });
  assert.equal(detail.status, 404);
  assert.equal((await detail.json()).code, 'PROJECT_NOT_FOUND');

  await terminateProcessTree(servicePid);
  await waitForPidExit(servicePid);
  servicePid = null;
});

// --- POSIX launcher (launch-cockpit.sh) ---
const launcherShPath = path.join(repoRoot, 'launch-cockpit.sh');
const posixSkip = process.platform === 'win32' && 'the POSIX launcher is validated on POSIX platforms';

function randomListenPort() {
  return 41000 + Math.floor(Math.random() * 20_000);
}

// POSIX 的系统临时目录本身可能是符号链接；任何会被路径授权或脚本
// 数据目录解析触及的夹具都必须建在真实路径下。
function realTmpRoot() {
  return process.platform === 'win32' ? os.tmpdir() : realpathSync(os.tmpdir());
}

// verify-service-data 只读 projects 表的 id 与 removed_at 形状，另外会读位置身份
// 留痕台账；该表不存在时按「不欠任何工作」处理，所以这个最小夹具仍然有效。
function writeEmptyCockpitDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'cockpit.db'));
  db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, removed_at TEXT)');
  db.close();
}

// 影子仓库根：脚本副本 + 指向真实仓库的入口 symlink，让 .data 保存记录
// 可以被隔离注入，绝不读写真实程序目录下的记录。
function makeShadowRepo(t) {
  const shadow = mkdtempSync(path.join(realTmpRoot(), 'ugk-launcher-shadow-'));
  t.after(() => rmSync(shadow, { recursive: true, force: true }));
  writeFileSync(path.join(shadow, 'launch-cockpit.sh'), readFileSync(launcherShPath));
  writeFileSync(path.join(shadow, 'VERSION'), readFileSync(path.join(repoRoot, 'VERSION')));
  // verify-service-data.mjs 必须复制而非 symlink：Node ESM 会把模块解析到
  // 真实路径，CLI 入口的 argv[1] 比对会失配，核对会被静默跳过。
  mkdirSync(path.join(shadow, 'scripts'), { recursive: true });
  writeFileSync(path.join(shadow, 'scripts/verify-service-data.mjs'), readFileSync(path.join(repoRoot, 'scripts/verify-service-data.mjs')));
  symlinkSync(path.join(repoRoot, 'src'), path.join(shadow, 'src'), 'dir');
  return shadow;
}

function saveDataDirectory(shadow, directory) {
  mkdirSync(path.join(shadow, '.data'), { recursive: true });
  writeFileSync(path.join(shadow, '.data/service-directory.txt'), `${directory}\n`);
}

function runShadowLauncher(shadow, envOverrides, timeoutMs = CHILD_TIMEOUT_MS) {
  return runCaptured('/bin/sh', [path.join(shadow, 'launch-cockpit.sh')], {
    cwd: shadow,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      // 真实用户终端通常是 UTF-8 locale；macOS 的 /bin/sh 在该 locale 下
      // 会把紧跟裸变量的多字节字符解析进变量名，必须始终在此条件下测试。
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      ...envOverrides,
    },
  }, timeoutMs);
}

// 复用路径的 mock：health 携带当前版本，shell 提供 cookie，dashboard 返回
// 可控的项目集合，verify-service-data 才有完整的核对输入。LISTEN 句柄由
// helper 自己注册清理，避免任何调用方遗漏导致测试进程挂起。
function createMockCockpitService(t, port, dataDir, { projects = [] } = {}) {
  const identity = databaseLocationIdentity(path.join(dataDir, 'cockpit.db'));
  const expectedVersion = readFileSync(path.join(repoRoot, 'VERSION'), 'utf8').trim();
  let dashboardRequests = 0;
  const server = createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: expectedVersion }));
      return;
    }
    if (url === '/') {
      res.writeHead(200, {
        'content-type': 'text/html',
        'set-cookie': 'ugk_cockpit_session=fixture; HttpOnly; SameSite=Strict',
      });
      res.end('<!doctype html><title>launcher fixture</title>');
      return;
    }
    if (url === '/api/v1/dashboard') {
      dashboardRequests += 1;
      if (req.headers['x-ugk-verify-database'] === '1') res.setHeader('x-ugk-database-identity', identity);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, refreshedAt: new Date().toISOString(), projects, archivedProjects: [] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'PROJECT_NOT_FOUND' }));
  });
  t.after(async () => closeHttpServer(server));
  return {
    dashboardRequests: () => dashboardRequests,
    ready: new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    }),
    close: () => closeHttpServer(server),
  };
}

function runLauncherSh(envOverrides, timeoutMs = CHILD_TIMEOUT_MS) {
  return runCaptured('/bin/sh', [launcherShPath], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      // 与 runShadowLauncher 相同：始终在 UTF-8 locale 下覆盖变量名解析行为。
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      ...envOverrides,
    },
  }, timeoutMs);
}

test('POSIX launcher rejects an unsupported Node runtime before touching anything', { timeout: 30_000, skip: posixSkip }, async (t) => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ugk-launcher-node-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const fakeBin = path.join(tempDir, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const fakeNode = path.join(fakeBin, 'node');
  writeFileSync(fakeNode, '#!/bin/sh\nif [ "$1" = "-p" ]; then echo 20; else echo "v20.11.0"; fi\n');
  chmodSync(fakeNode, 0o755);

  // HOME 指向临时目录，防止回退到真实的 ~/.local/node。
  const result = await runLauncherSh({
    PATH: fakeBin,
    HOME: tempDir,
    UGK_COCKPIT_DATA: path.join(tempDir, 'data'),
    UGK_COCKPIT_SKIP_BUILD: '1',
  });

  assert.equal(result.status, 1, `expected refusal, got: ${result.stdout} ${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, /\[ERROR\] 需要 Node\.js/);
  assert.ok(!existsSync(path.join(tempDir, 'data', 'service.lock')), 'refused run must not create a data directory lock');
});

test('POSIX launcher reuses a healthy matching-version service after verifying its data', { timeout: 30_000, skip: posixSkip }, async (t) => {
  const tempDir = mkdtempSync(path.join(realTmpRoot(), 'ugk-launcher-reuse-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const dataDir = path.join(tempDir, 'data');
  writeEmptyCockpitDb(dataDir);
  const port = randomListenPort();
  const mock = createMockCockpitService(t, port, dataDir);
  await mock.ready;

  const result = await runLauncherSh({
    UGK_COCKPIT_PORT: String(port),
    UGK_COCKPIT_DATA: dataDir,
    UGK_COCKPIT_SKIP_BUILD: '1',
  });

  assert.equal(result.status, 0, `expected reuse, got: ${result.stdout} ${result.stderr}`);
  assert.match(result.stdout, /数据核对通过，直接复用/);
  assert.doesNotMatch(result.stdout, /\[START\]/, 'a healthy matching service must never be replaced');
  assert.ok(mock.dashboardRequests() > 0, 'reuse must verify project data before reporting success');
});

test('POSIX launcher refuses to replace a port occupied by an unverifiable process', { timeout: 30_000, skip: posixSkip }, async (t) => {
  const port = randomListenPort();
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ foreignApp: 'unrelated-service' }));
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  t.after(async () => closeHttpServer(server));

  const result = await runLauncherSh({
    UGK_COCKPIT_PORT: String(port),
    UGK_COCKPIT_SKIP_BUILD: '1',
  });

  assert.equal(result.status, 1, `expected refusal, got: ${result.stdout} ${result.stderr}`);
  assert.match(result.stdout, /无法验证.*UGK Cockpit|本脚本不会替换运行中的服务/);
  const ping = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) }).then((response) => response.json());
  assert.equal(ping.foreignApp, 'unrelated-service', 'the foreign process must stay untouched');
});

test('POSIX launcher starts an isolated service and passes readiness plus project acceptance', { timeout: 60_000, skip: posixSkip }, async (t) => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ugk-launcher-posix-'));
  const dataDir = path.join(tempDir, 'data');
  const port = randomListenPort();
  let servicePid = null;
  t.after(async () => {
    if (servicePid !== null) {
      await terminateProcessTree(servicePid);
      await waitForPidExit(servicePid);
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  const result = await runLauncherSh({
    UGK_COCKPIT_PORT: String(port),
    UGK_COCKPIT_DATA: dataDir,
    UGK_COCKPIT_SKIP_BUILD: '1',
  }, 45_000);

  // 先登记清理所需的服务 PID，再做任何可能失败的断言，失败也不遗留后台进程。
  const reportedPid = Number(/PID: (\d+)/.exec(result.stdout)?.[1]);
  servicePid = Number.isInteger(reportedPid) && reportedPid > 0 ? reportedPid : null;

  assert.equal(result.status, 0, `launcher failed: ${result.stdout} ${result.stderr}`);
  assert.match(result.stdout, /\[OK\] UGK Cockpit 已启动/);
  assert.ok(result.stdout.includes(dataDir), 'launcher must report the data directory it used');
  assert.ok(servicePid !== null, 'launcher must report the service PID');

  // AGENTS.md 验收：启动后必须核对项目列表及详情，不能只凭 /health 200。
  const health = await waitForHttp(`http://127.0.0.1:${port}/health`, (response, body) => {
    try { return JSON.parse(body).status === 'ok'; } catch { return false; }
  });
  assert.ok(health, 'service must answer /health');
  assert.equal(JSON.parse(health.body).version, readFileSync(path.join(repoRoot, 'VERSION'), 'utf8').trim());

  const token = readFileSync(path.join(dataDir, 'api-token'), 'utf8').trim();
  assert.ok(token.length >= 32, 'service must have provisioned its API token');
  const headers = { authorization: `Bearer ${token}` };
  const dashboard = await fetch(`http://127.0.0.1:${port}/api/v1/dashboard`, { headers });
  assert.equal(dashboard.status, 200);
  const dashboardBody = await dashboard.json();
  assert.equal(dashboardBody.ok, true);
  assert.deepStrictEqual(dashboardBody.projects, [], 'fresh fixture must report an empty project list');

  const detail = await fetch(`http://127.0.0.1:${port}/api/v1/projects/fixture-nonexistent`, { headers });
  assert.equal(detail.status, 404);
  assert.equal((await detail.json()).code, 'PROJECT_NOT_FOUND');
});

test('POSIX launcher prefers an explicit data directory over a saved directory record', { timeout: 60_000, skip: posixSkip }, async (t) => {
  const tempDir = mkdtempSync(path.join(realTmpRoot(), 'ugk-launcher-saved-'));
  const shadow = makeShadowRepo(t);
  const decoy = path.join(tempDir, 'decoy-data');
  writeEmptyCockpitDb(decoy);
  const canaryPath = path.join(decoy, 'canary.txt');
  writeFileSync(canaryPath, 'do-not-touch');
  saveDataDirectory(shadow, decoy);
  const dataDir = path.join(tempDir, 'explicit-data');
  const port = randomListenPort();
  let servicePid = null;
  t.after(async () => {
    if (servicePid !== null) {
      await terminateProcessTree(servicePid);
      await waitForPidExit(servicePid);
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  const result = await runShadowLauncher(shadow, {
    UGK_COCKPIT_PORT: String(port),
    UGK_COCKPIT_DATA: dataDir,
    UGK_COCKPIT_SKIP_BUILD: '1',
  }, 45_000);

  // 先登记清理所需的服务 PID，再做任何可能失败的断言。
  const reportedPid = Number(/PID: (\d+)/.exec(result.stdout)?.[1]);
  servicePid = Number.isInteger(reportedPid) && reportedPid > 0 ? reportedPid : null;

  assert.equal(result.status, 0, `launcher failed: ${result.stdout} ${result.stderr}`);
  assert.ok(servicePid !== null, 'launcher must report the service PID');
  assert.ok(result.stdout.includes(dataDir), 'the explicit directory must win over the saved record');
  assert.equal(readFileSync(canaryPath, 'utf8'), 'do-not-touch', 'the saved directory must never be touched');
  assert.ok(!existsSync(path.join(decoy, 'service.lock')), 'the saved directory must never be locked or migrated');
  assert.ok(existsSync(path.join(dataDir, 'cockpit.db')), 'the service must initialize the explicit directory');
});

test('POSIX launcher refuses to reuse a matching-version service whose project records disagree', { timeout: 30_000, skip: posixSkip }, async (t) => {
  const tempDir = mkdtempSync(path.join(realTmpRoot(), 'ugk-launcher-mismatch-'));
  const shadow = makeShadowRepo(t);
  const savedDir = path.join(tempDir, 'saved-data');
  writeEmptyCockpitDb(savedDir);
  saveDataDirectory(shadow, savedDir);
  const port = randomListenPort();
  const mock = createMockCockpitService(t, port, savedDir, { projects: [{ id: 'ghost-project' }] });
  await mock.ready;

  const result = await runShadowLauncher(shadow, {
    UGK_COCKPIT_PORT: String(port),
    UGK_COCKPIT_SKIP_BUILD: '1',
  });

  assert.equal(result.status, 1, `expected refusal, got: ${result.stdout} ${result.stderr}`);
  assert.match(result.stdout, /服务数据核对失败/);
  assert.match(result.stdout, /LOCAL_SERVICE_RECOVERY/);
  assert.doesNotMatch(result.stdout, /\[START\]/, 'a mismatching service must never be replaced');
  const ping = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) }).then((response) => response.json());
  assert.equal(ping.status, 'ok', 'the running service must stay untouched');
  assert.ok(!existsSync(path.join(savedDir, 'service.lock')), 'the saved directory must stay untouched');
});

// `%*` under `setlocal enabledelayedexpansion` silently eats every `!` in the
// arguments, so a folder like C:\work\da!ta reached the PowerShell script as
// C:\work\data: the launcher then created a different, empty data directory and
// fell back to the well-known port, where it can find and stop the user's live
// service. The argument must arrive verbatim.
test('cmd entry delivers an exclamation mark in the data directory verbatim', {
  timeout: 150_000,
  skip: process.platform !== 'win32' && 'cmd.exe entry point is Windows-only',
}, async (t) => {
  const port = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: freePortNumber } = probe.address();
      probe.close(() => resolve(freePortNumber));
    });
  });

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ugk-launcher-bang-'));
  const dataDir = path.join(tempDir, 'da!ta');
  mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  mkdirSync(path.join(tempDir, 'app'), { recursive: true });
  const argvPath = path.join(tempDir, 'argv.json');
  const mockPath = path.join(tempDir, 'app', 'main.mjs');
  writeFileSync(mockPath, launcherMockSource({ dataDir, argvPath }), 'utf8');

  let servicePid = null;
  t.after(async () => {
    if (servicePid) await terminateProcessTree(servicePid);
    rmSync(tempDir, { recursive: true, force: true });
  });

  const result = await runCaptured('cmd.exe', ['/d', '/c', launcherCmdPath,
    '-RepoDirectory', repoRoot,
    '-DataDirectory', dataDir,
    '-TestPort', String(port),
    '-TestMainEntry', mockPath,
    '-SkipBuild',
    '-NoPause',
    '-TimeoutSeconds', '60',
  ], { cwd: repoRoot, env: { ...process.env, UGK_LAUNCHER_NO_PAUSE: '1' } }, 140_000);

  const pidMatch = /Service spawned in background \(PID: (\d+)/.exec(result.stdout);
  if (pidMatch) servicePid = Number(pidMatch[1]);

  assert.equal(result.status, 0, `launcher failed: ${result.stdout} ${result.stderr}`);
  assert.doesNotMatch(result.stdout, /is occupied by an unverified process/,
    'a mangled data directory must not push the launcher onto the production port');

  const argvLines = readFileSync(argvPath, 'utf8').trim().split(/\r?\n/);
  const argv = JSON.parse(argvLines[argvLines.length - 1]);
  assert.ok(argv.includes(dataDir),
    `the service must start on the requested data directory, argv: ${JSON.stringify(argv)}`);
  const portFlag = argv.indexOf('--port');
  assert.ok(portFlag !== -1 && argv[portFlag + 1] === String(port),
    `the service must be handed the requested port, argv: ${JSON.stringify(argv)}`);
});
