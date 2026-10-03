import { execFile } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { authorizeExistingPath, isWithin, revalidateAuthorizedPath } from './path-guard.mjs';
import { assertSafeRemoteName, fileIdentity, git, safeGitEnvironment } from '../git/probe.mjs';
import { assertRepositoryAllowed } from '../git/repository-policy.mjs';

const execFileAsync = promisify(execFile);
const LIST_LIMIT = 100;
const TITLE_LIMIT = 300;
const GH_FIELDS = 'number,title,url,baseRefName,headRefName,isDraft';
const MESSAGES = {
  PROJECT_NOT_FOUND: ['项目已不在当前列表中，无法检查 PR。代码未改动。', '返回项目列表查看当前项目。'],
  PROJECT_IDENTITY_UNAVAILABLE: ['无法确认项目的代码位置，未检查 PR。代码未改动。', '在项目详情中确认代码位置后重试。'],
  PROJECT_LOCATION_CHANGED: ['项目的代码位置发生变化，已停止检查 PR。代码未改动。', '在项目详情中确认代码位置后重试。'],
  PROJECT_NOT_GIT: ['此项目尚未使用 Git，无法检查 PR。代码未改动。', '为项目配置 Git 和 GitHub 远端后重试。'],
  GITHUB_REMOTE_MISSING: ['项目尚未配置 GitHub 远端，无法检查 PR。代码未改动。', '为项目配置 GitHub 远端后重试。'],
  GITHUB_REMOTE_AMBIGUOUS: ['项目有多个远端，无法确定要检查哪个 GitHub 项目。代码未改动。', '为当前分支配置明确的跟踪远端后重试。'],
  GITHUB_REMOTE_UNSUPPORTED: ['当前远端无法用于 GitHub PR 检查。代码未改动。', '检查远端是否为 github.com 的 HTTPS 或 SSH 地址。'],
  GITHUB_REMOTE_CHANGED: ['检查期间项目的 GitHub 远端发生变化，已丢弃本次结果。代码未改动。', '确认当前远端后重新检查。'],
  GIT_CONFIGURATION_UNSUPPORTED: ['项目的 Git 配置需要确认，已停止检查 PR。代码未改动。', '在项目会话中检查 Git 配置后重试。'],
  GITHUB_CLI_MISSING: ['此电脑无法运行 GitHub CLI，暂时无法检查 PR。代码未改动。', '安装 GitHub CLI 并登录 GitHub 后重试。'],
  GITHUB_AUTHENTICATION_FAILED: ['GitHub 登录或访问权限不可用，暂时无法检查 PR。代码未改动。', '在此电脑登录 GitHub CLI，并确认拥有项目的读取权限后重试。'],
  PR_CHECK_TIMEOUT: ['PR 检查超时，暂时无法取得最新结果。代码未改动。', '检查网络连接后重试。'],
  PR_CHECK_OUTPUT_LIMIT: ['PR 检查结果超出读取上限，暂时无法取得最新结果。代码未改动。', '稍后重试，或打开 GitHub 查看。'],
  PR_CHECK_INVALID_RESPONSE: ['GitHub 返回的 PR 结果无法核对，暂时无法取得最新结果。代码未改动。', '稍后重试，或打开 GitHub 查看。'],
  PR_CHECK_FAILED: ['暂时无法检查 GitHub PR。代码未改动。', '检查网络连接和 GitHub CLI 登录状态后重试。'],
  PR_CHECK_BUSY: ['PR 检查正在处理其他项目，稍后会重试。代码未改动。', '稍后刷新项目列表。'],
  PR_MONITOR_CLOSED: ['PR 检查服务已停止。代码未改动。', '服务恢复后刷新项目列表。'],
};
const UNSUPPORTED = new Set([
  'PROJECT_NOT_GIT', 'GITHUB_REMOTE_MISSING', 'GITHUB_REMOTE_AMBIGUOUS',
  'GITHUB_REMOTE_UNSUPPORTED', 'GIT_CONFIGURATION_UNSUPPORTED',
]);
const DISCARD_HISTORY = new Set([
  'PROJECT_NOT_FOUND', 'PROJECT_LOCATION_CHANGED', 'PROJECT_NOT_GIT',
  'GITHUB_REMOTE_CHANGED', 'GITHUB_REMOTE_MISSING', 'GITHUB_REMOTE_AMBIGUOUS',
  'GITHUB_REMOTE_UNSUPPORTED', 'GIT_CONFIGURATION_UNSUPPORTED', 'PR_MONITOR_CLOSED',
]);

function failure(code) { return Object.assign(new Error(code), { code }); }
function pathFailure(error) {
  return failure(['ENOENT', 'ENOTDIR', 'PATH_CHANGED', 'PATH_NOT_AUTHORIZED', 'REPARSE_POINT'].includes(error?.code)
    ? 'PROJECT_LOCATION_CHANGED' : 'PROJECT_IDENTITY_UNAVAILABLE');
}
function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
function blank(code = null) {
  const [message, requiredAction] = MESSAGES[code] ?? ['正在检查 PR。', null];
  return {
    state: code ? (UNSUPPORTED.has(code) ? 'unsupported' : 'unavailable') : 'checking',
    hasOpenPullRequests: null, openCount: null, repository: null, remote: null,
    pullRequests: [], truncated: false, checkedAt: null, stale: false,
    nextCheckAt: null, code, message, requiredAction,
  };
}
function publicFailure(error) {
  if (MESSAGES[error?.code]) return error.code;
  if (['GIT_FILTER_UNSUPPORTED', 'UNSAFE_REMOTE_URL', 'UNSAFE_REMOTE_NAME'].includes(error?.code)) return 'GIT_CONFIGURATION_UNSUPPORTED';
  if (error?.code === 'ENOENT') return 'GITHUB_CLI_MISSING';
  if (error?.code === 'ETIMEDOUT' || error?.killed) return 'PR_CHECK_TIMEOUT';
  if (['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'GIT_BUFFER_LIMIT_EXCEEDED', 'ENOBUFS'].includes(error?.code)) return 'PR_CHECK_OUTPUT_LIMIT';
  if (error?.code === 4 || /authentication|not logged|gh auth login|HTTP (401|403)|bad credentials/i.test(error?.stderr ?? '')) return 'GITHUB_AUTHENTICATION_FAILED';
  return 'PR_CHECK_FAILED';
}

// Parse only the identity. Never return the remote URL (it can contain tokens).
export function parseGitHubRepository(value) {
  let repository;
  const scp = /^git@github\.com:([^\s?#]+)$/i.exec(value);
  if (scp) repository = scp[1];
  else {
    let url;
    try { url = new URL(value); } catch { throw failure('GITHUB_REMOTE_UNSUPPORTED'); }
    if (url.hostname.toLowerCase() !== 'github.com' || url.search || url.hash
      || !['https:', 'ssh:'].includes(url.protocol) || url.password
      || (url.protocol === 'https:' && (url.username || (url.port && url.port !== '443')))
      || (url.protocol === 'ssh:' && (url.username !== 'git' || (url.port && url.port !== '22')))) {
      throw failure('GITHUB_REMOTE_UNSUPPORTED');
    }
    repository = url.pathname.replace(/^\//, '');
  }
  repository = repository.replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)
    || ['.', '..'].includes(repository.split('/')[1])) throw failure('GITHUB_REMOTE_UNSUPPORTED');
  return repository.toLowerCase();
}

async function installedGitHubCli(cwd, signal) {
  // An absolute executable prevents Windows from finding a repository-owned
  // gh.exe in cwd before it searches PATH. Relative PATH entries are ignored.
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    signal?.throwIfAborted();
    if (!path.isAbsolute(directory)) continue;
    try {
      const candidate = await realpath(path.join(directory, process.platform === 'win32' ? 'gh.exe' : 'gh'));
      if (isWithin(cwd, candidate) || !(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      signal?.throwIfAborted();
      // Try the next installed executable.
    }
  }
  throw failure('GITHUB_CLI_MISSING');
}

async function runGitHub(args, options) {
  const executable = await installedGitHubCli(options.cwd, options.signal);
  options.signal?.throwIfAborted();
  const env = {
    ...safeGitEnvironment(), GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_DEBUG: '',
  };
  delete env.GH_REPO;
  const operation = execFileAsync(executable, args, { ...options, env });
  const exited = new Promise((resolve) => operation.child.once('close', resolve));
  try { return await operation; }
  finally { await exited; }
}

function displayTitle(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  const characters = Array.from(text);
  return characters.length > TITLE_LIMIT ? `${characters.slice(0, TITLE_LIMIT - 1).join('')}…` : text;
}

function parsePullRequests(stdout, repository) {
  let data;
  try { data = JSON.parse(stdout); } catch { throw failure('PR_CHECK_INVALID_RESPONSE'); }
  if (!Array.isArray(data) || data.length > LIST_LIMIT + 1) throw failure('PR_CHECK_INVALID_RESPONSE');
  const seen = new Set();
  for (const item of data) {
    if (!item || !Number.isSafeInteger(item.number) || item.number < 1 || seen.has(item.number)
      || typeof item.isDraft !== 'boolean'
      || typeof item.baseRefName !== 'string' || typeof item.headRefName !== 'string'
      || !item.baseRefName || !item.headRefName || item.baseRefName.length > 1024 || item.headRefName.length > 1024
      || /[\x00-\x1f\x7f]/.test(item.baseRefName + item.headRefName)
      || typeof item.url !== 'string' || item.url.toLowerCase() !== `https://github.com/${repository}/pull/${item.number}`) {
      throw failure('PR_CHECK_INVALID_RESPONSE');
    }
    seen.add(item.number);
  }
  return {
    openCount: data.length,
    truncated: data.length > LIST_LIMIT,
    pullRequests: data.slice(0, LIST_LIMIT).map((item) => ({
      number: item.number, url: `https://github.com/${repository}/pull/${item.number}`,
      title: displayTitle(item.title),
      baseRefName: item.baseRefName, headRefName: item.headRefName, isDraft: item.isDraft,
    })),
  };
}

/** A reconstructable read-only cache. No session, lease, or business revision is stored here. */
export function createPullRequestMonitor({
  db, ttlMs = 180_000, timeoutMs = 12_000, maxBuffer = 512 * 1024,
  maxConcurrency = 2, maxEntries = 256, maxQueued = 128,
  retryBaseMs = 60_000, retryMaxMs = 600_000,
  clock = Date.now, runGh = runGitHub, runGit = git,
  assertAllowed = assertRepositoryAllowed,
} = {}) {
  if (!db || !Number.isFinite(ttlMs) || ttlMs < 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0
    || !Number.isInteger(maxConcurrency) || maxConcurrency < 1
    || !Number.isInteger(maxEntries) || maxEntries < 1
    || !Number.isInteger(maxQueued) || maxQueued < 0) throw new TypeError('Invalid PR monitor options');
  const entries = new Map();
  const queue = [];
  const controllers = new Set();
  const pendingReads = new Set();
  const pendingOperations = new Set();
  let active = 0;
  let closed = false;
  const iso = (value) => new Date(value).toISOString();
  const gitOptions = { timeoutMs: Math.min(timeoutMs, 5_000), maxBuffer };

  function readBinding(projectId) {
    if (closed) throw failure('PR_MONITOR_CLOSED');
    const project = db.prepare(`
      SELECT p.id, p.authorized_root, p.repository_identity, w.repository_identity AS worktree_repository_identity,
             w.canonical_path, w.identity_fingerprint
      FROM projects p JOIN worktrees w ON w.id = p.worktree_id
      WHERE p.id = ? AND p.removed_at IS NULL
    `).get(projectId);
    if (!project) throw failure('PROJECT_NOT_FOUND');
    if (!project.authorized_root || !project.canonical_path || !project.repository_identity || !project.identity_fingerprint
      || project.repository_identity !== project.worktree_repository_identity) throw failure('PROJECT_IDENTITY_UNAVAILABLE');
    if (project.repository_identity.startsWith('folder:')) throw failure('PROJECT_NOT_GIT');
    if (!path.isAbsolute(project.canonical_path) || !path.isAbsolute(project.authorized_root)) throw failure('PROJECT_IDENTITY_UNAVAILABLE');
    return { project, key: JSON.stringify(project) };
  }

  function assertCurrent(projectId, key) {
    if (readBinding(projectId).key !== key) throw failure('PROJECT_LOCATION_CHANGED');
  }

  function assertOperation(projectId, key, controller) {
    if (controller.signal.aborted) throw controller.signal.reason;
    assertCurrent(projectId, key);
  }

  function trackOperation(promise) {
    const operation = Promise.resolve(promise);
    pendingOperations.add(operation);
    operation.then(() => pendingOperations.delete(operation), () => pendingOperations.delete(operation));
    return operation;
  }

  function waitForOperation(promise, signal) {
    promise = trackOperation(promise);
    if (signal.aborted) {
      Promise.resolve(promise).catch(() => {});
      return Promise.reject(signal.reason);
    }
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  function entryFor(projectId) {
    const binding = readBinding(projectId);
    let entry = entries.get(projectId);
    if (!entry || entry.key !== binding.key) {
      for (const [id, old] of entries) {
        if (entries.size < maxEntries) break;
        if (!old.pending) entries.delete(id);
      }
      if (entries.size >= maxEntries && !entries.has(projectId)) throw failure('PR_CHECK_BUSY');
      entry = { ...binding, result: blank(), success: null, target: null, retryAt: 0, failures: 0, pending: null };
      entries.set(projectId, entry);
    }
    return entry;
  }

  function snapshot(entry) {
    const value = { ...entry.result, pullRequests: entry.result.pullRequests.map((item) => ({ ...item })) };
    if (value.checkedAt && clock() >= entry.retryAt) value.stale = true;
    return value;
  }

  function peek(projectId) {
    try { return snapshot(entryFor(projectId)); }
    catch (error) { return blank(publicFailure(error)); }
  }

  function drain() {
    while (!closed && active < maxConcurrency && queue.length) {
      const job = queue.shift();
      job.started = true;
      active += 1;
      Promise.resolve().then(job.operation).then(job.resolve, job.reject).finally(() => { active -= 1; drain(); });
    }
  }

  function schedule(operation, entry, priority) {
    if (closed) return Promise.reject(failure('PR_MONITOR_CLOSED'));
    if (active >= maxConcurrency && queue.length >= maxQueued) return Promise.reject(failure('PR_CHECK_BUSY'));
    return new Promise((resolve, reject) => {
      const job = { operation, resolve, reject, started: false };
      entry.job = job;
      if (priority) queue.unshift(job); else queue.push(job);
      drain();
    });
  }

  async function resolveTarget(projectId, entry, controller) {
    assertOperation(projectId, entry.key, controller);
    const project = entry.project;
    const options = { ...gitOptions, signal: controller.signal };
    const wait = (promise) => waitForOperation(promise, controller.signal);
    let binding;
    try { binding = authorizeExistingPath(project.canonical_path, project.authorized_root); }
    catch (error) { throw pathFailure(error); }
    let directoryIdentity;
    try { directoryIdentity = await wait(fileIdentity(binding.candidateReal)); }
    catch (error) { if (controller.signal.aborted) throw controller.signal.reason; throw pathFailure(error); }
    if (!samePath(binding.candidateReal, project.canonical_path)
      || directoryIdentity.fingerprint !== project.identity_fingerprint) throw failure('PROJECT_LOCATION_CHANGED');
    assertOperation(projectId, entry.key, controller);
    await wait(assertAllowed(binding.candidateReal, options));
    assertOperation(projectId, entry.key, controller);
    const cwd = revalidateAuthorizedPath(binding);
    const execute = (args, overrides = {}) => {
      assertOperation(projectId, entry.key, controller);
      return trackOperation(runGit(cwd, args, { ...options, ...overrides }));
    };
    const [root, common] = await wait(Promise.all([
      execute(['rev-parse', '--show-toplevel']), execute(['rev-parse', '--git-common-dir']),
    ]));
    let rootReal;
    let commonIdentity;
    try {
      if (!root.stdout || !common.stdout) throw failure('PROJECT_IDENTITY_UNAVAILABLE');
      const resolved = await wait(Promise.all([
        realpath(path.resolve(cwd, root.stdout)), realpath(path.resolve(cwd, common.stdout)),
      ]));
      rootReal = resolved[0];
      commonIdentity = await wait(fileIdentity(resolved[1]));
    } catch (error) { if (controller.signal.aborted) throw controller.signal.reason; throw pathFailure(error); }
    if (!samePath(rootReal, cwd) || commonIdentity.fingerprint !== project.repository_identity) throw failure('PROJECT_LOCATION_CHANGED');
    const [remoteResult, branchResult] = await wait(Promise.all([
      execute(['remote']), execute(['symbolic-ref', '--quiet', '--short', 'HEAD'], { acceptExitCodes: [0, 1] }),
    ]));
    const remotes = remoteResult.stdout.split(/\r?\n/).filter(Boolean);
    if (!remotes.length) throw failure('GITHUB_REMOTE_MISSING');
    if (remotes.length > 64) throw failure('GITHUB_REMOTE_AMBIGUOUS');
    for (const name of remotes) assertSafeRemoteName(name);
    const tracking = branchResult.stdout ? await wait(execute(['config', '--get', `branch.${branchResult.stdout}.remote`], { acceptExitCodes: [0, 1] })) : null;
    const remote = remotes.includes(tracking?.stdout) ? tracking.stdout : (remotes.length === 1 ? remotes[0] : null);
    if (!remote) throw failure('GITHUB_REMOTE_AMBIGUOUS');
    const urls = await wait(execute(['config', '--get-all', `remote.${remote}.url`], { acceptExitCodes: [0, 1] }));
    const values = urls.stdout.split(/\r?\n/).filter(Boolean);
    if (values.length !== 1) throw failure(values.length ? 'GITHUB_REMOTE_AMBIGUOUS' : 'GITHUB_REMOTE_MISSING');
    const repository = parseGitHubRepository(values[0]);
    revalidateAuthorizedPath(binding);
    assertOperation(projectId, entry.key, controller);
    return { cwd, repository, remote, key: JSON.stringify([repository, remote, values[0]]) };
  }

  async function query(projectId, entry) {
    const controller = new AbortController();
    controllers.add(controller);
    const deadline = setTimeout(() => controller.abort(failure('PR_CHECK_TIMEOUT')), timeoutMs);
    let initialValidated = false;
    try {
      const target = await resolveTarget(projectId, entry, controller);
      if (entry.target?.key !== target.key) entry.success = null;
      entry.target = target;
      initialValidated = true;
      assertOperation(projectId, entry.key, controller);
      let response;
      let queryError;
      try {
        response = await waitForOperation(runGh(['pr', 'list', '--repo', `github.com/${target.repository}`, '--state', 'open', '--limit', String(LIST_LIMIT + 1), '--json', GH_FIELDS], {
          cwd: target.cwd, timeout: timeoutMs, maxBuffer, windowsHide: true, shell: false,
          encoding: 'utf8', signal: controller.signal,
        }), controller.signal);
      } catch (error) { queryError = error; }
      // Even a failed network query must prove its cached facts still belong
      // to this project and remote before preserving an earlier success.
      const after = await resolveTarget(projectId, entry, controller);
      if (after.key !== target.key) throw failure('GITHUB_REMOTE_CHANGED');
      if (queryError) throw queryError;
      const parsed = parsePullRequests(typeof response === 'string' ? response : response?.stdout, target.repository);
      const now = clock();
      entry.failures = 0;
      entry.retryAt = now + ttlMs;
      entry.success = {
        ...blank(), ...parsed, state: parsed.openCount ? 'open' : 'clear',
        hasOpenPullRequests: parsed.openCount > 0, repository: target.repository, remote: target.remote,
        checkedAt: iso(now), nextCheckAt: iso(entry.retryAt),
        message: parsed.openCount ? '有未处理 PR。' : '没有未处理 PR。',
        requiredAction: parsed.openCount ? '复制审核指令，贴到该项目会话中继续。' : null,
      };
      entry.result = entry.success;
    } catch (error) {
      let code = publicFailure(error);
      let retainHistory = initialValidated && !DISCARD_HISTORY.has(code);
      // A failed final check means the old observation is historical, not
      // that its location was proved to have changed. Preserve it as stale
      // after initial validation; a changed durable binding still invalidates it.
      if (retainHistory) {
        try { assertCurrent(projectId, entry.key); }
        catch (bindingError) { code = publicFailure(bindingError); retainHistory = false; }
      }
      if (!retainHistory) entry.success = null;
      recordFailure(entry, code);
    } finally { clearTimeout(deadline); controllers.delete(controller); }
    return snapshot(entry);
  }

  function recordFailure(entry, code) {
    entry.failures += 1;
    entry.retryAt = clock() + Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(entry.failures - 1, 10));
    entry.result = {
      ...(entry.success ?? blank()), ...blank(code),
      ...(entry.success ? {
        hasOpenPullRequests: entry.success.hasOpenPullRequests, openCount: entry.success.openCount,
        repository: entry.success.repository, remote: entry.success.remote,
        pullRequests: entry.success.pullRequests, truncated: entry.success.truncated,
        checkedAt: entry.success.checkedAt, stale: true,
      } : {}),
      nextCheckAt: iso(entry.retryAt),
    };
  }

  function read(projectId, { force = false } = {}) {
    let entry;
    try { entry = entryFor(projectId); }
    catch (error) { return Promise.resolve(blank(publicFailure(error))); }
    if (entry.pending) {
      if (force && entry.job && !entry.job.started) {
        const index = queue.indexOf(entry.job);
        if (index >= 0) { queue.splice(index, 1); queue.unshift(entry.job); }
      }
      return entry.pending;
    }
    if (!force && clock() < entry.retryAt) return Promise.resolve(snapshot(entry));
    entry.result = { ...entry.result, state: 'checking', stale: Boolean(entry.result.checkedAt), message: '正在检查 PR。' };
    entry.pending = schedule(() => query(projectId, entry), entry, force)
      .catch((error) => { entry.success = null; recordFailure(entry, publicFailure(error)); return snapshot(entry); })
      .finally(() => { pendingReads.delete(entry.pending); entry.pending = null; entry.job = null; });
    pendingReads.add(entry.pending);
    return entry.pending;
  }

  function close() {
    closed = true;
    for (const controller of controllers) controller.abort(failure('PR_MONITOR_CLOSED'));
    for (const job of queue.splice(0)) job.reject(failure('PR_MONITOR_CLOSED'));
    entries.clear();
    return Promise.allSettled([...pendingReads])
      .then(() => Promise.allSettled([...pendingOperations]))
      .then(() => {});
  }

  return { read, peek, close };
}
