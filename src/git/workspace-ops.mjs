import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git, safeGitEnvironment, SAFE_GIT_PREFIX, GIT_OBJECT_ID_PATTERN } from './probe.mjs';
import { DELIVERY_CONFIG_ERROR_CODES } from './delivery-ops.mjs';
import { findHostileRepositoryConfiguration, repositoryConfigurationError } from './repository-policy.mjs';

const execFileAsync = promisify(execFile);

// `worktree add` and `switch` both check files out, so a repository-local
// smudge filter — or a filter bound by `.git/info/attributes`, which no working
// tree scan can see — would run with the user's privileges. Creating or reusing
// a managed workspace must therefore fail closed before touching Git.
async function assertWorkspaceRepositoryAllowed(repoPath, overrides = {}) {
  const hostile = await findHostileRepositoryConfiguration(repoPath, overrides);
  if (hostile) throw repositoryConfigurationError(hostile.kind, { messages: DELIVERY_CONFIG_ERROR_CODES, reason: hostile.reason });
}

export function generateStableBranchName(opaqueOrProjectId, maybeCommandId) {
  if (typeof opaqueOrProjectId === 'object' && opaqueOrProjectId !== null) {
    const { projectId = '', commandId = '' } = opaqueOrProjectId;
    const opaque = createHash('sha256').update(`${projectId}\0${commandId}`).digest('hex').slice(0, 16);
    return `cockpit/work/${opaque}`;
  }
  if (typeof opaqueOrProjectId === 'string' && typeof maybeCommandId === 'string') {
    const opaque = createHash('sha256').update(`${opaqueOrProjectId}\0${maybeCommandId}`).digest('hex').slice(0, 16);
    return `cockpit/work/${opaque}`;
  }
  if (typeof opaqueOrProjectId === 'string') {
    if (opaqueOrProjectId.startsWith('cockpit/work/')) {
      return opaqueOrProjectId;
    }
    return `cockpit/work/${opaqueOrProjectId}`;
  }
  const seed = randomBytes(8).toString('hex');
  return `cockpit/work/${seed}`;
}

export function isStableWorkspaceBranch(branch) {
  return typeof branch === 'string' && /^cockpit\/work\/[a-zA-Z0-9_-]+$/.test(branch);
}

// baseCommit sits in the trailing revision position of `git worktree add` /
// `git switch`, where git still parses leading-dash tokens as OPTIONS (e.g. a
// "--force" there would be consumed as a flag, not a revision). The callers
// always mean a full object id reported by `git rev-parse HEAD`, so accept
// exactly that and nothing else. The pattern itself lives in probe.mjs.
export { GIT_OBJECT_ID_PATTERN };

function assertGitObjectId(baseCommit) {
  if (typeof baseCommit !== 'string' || !GIT_OBJECT_ID_PATTERN.test(baseCommit)) {
    const error = new Error('baseCommit must be a full git object id (40 or 64 hex characters).');
    error.code = 'INVALID_BASE_COMMIT';
    throw error;
  }
}

export async function checkBranchExists(repoPath, branchName, { timeoutMs = 5000, maxBuffer = 1024 * 1024 } = {}) {
  const result = await git(
    repoPath,
    ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`],
    { timeoutMs, maxBuffer, acceptExitCodes: [0, 1] },
  );
  if (result.exitCode === 0) {
    return result.stdout.length > 0;
  }
  if (result.exitCode === 1) {
    return false;
  }
  const error = new Error(`Git rev-parse exited with code ${result.exitCode}`);
  error.code = 'GIT_ERROR';
  throw error;
}

export async function listGitWorktrees(repoPath, { timeoutMs = 5000, maxBuffer = 2 * 1024 * 1024 } = {}) {
  const result = await git(repoPath, ['worktree', 'list', '--porcelain'], { timeoutMs, maxBuffer });
  const raw = result.stdout;
  const blocks = raw.split(/\r?\n\r?\n/).map((b) => b.trim()).filter(Boolean);
  const worktrees = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const entry = {};
    for (const line of lines) {
      if (line.startsWith('worktree ')) entry.worktree = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) entry.branch = line.slice('branch '.length).trim();
      else if (line === 'bare') entry.bare = true;
      else if (line === 'detached') entry.detached = true;
    }
    if (entry.worktree) worktrees.push(entry);
  }
  return worktrees;
}

export async function createGitWorktree(repoPath, {
  targetPath,
  branch,
  baseCommit,
  timeoutMs = 15000,
  maxBuffer = 2 * 1024 * 1024,
}) {
  if (!targetPath) {
    const error = new Error('targetPath is required.');
    error.code = 'INVALID_REQUEST';
    throw error;
  }
  if (!branch) {
    const error = new Error('branch is required.');
    error.code = 'INVALID_REQUEST';
    throw error;
  }
  if (!baseCommit) {
    const error = new Error('baseCommit is required.');
    error.code = 'INVALID_REQUEST';
    throw error;
  }
  assertGitObjectId(baseCommit);

  await assertWorkspaceRepositoryAllowed(repoPath);
  try {
    const result = await execFileAsync(
      'git',
      [...SAFE_GIT_PREFIX, 'worktree', 'add', '-b', branch, targetPath, baseCommit],
      {
        cwd: repoPath,
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        env: safeGitEnvironment(),
      },
    );
    return { ok: true, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
  } catch (error) {
    const gitError = new Error(`Failed to create git worktree: ${error.message}`, { cause: error });
    gitError.code = 'GIT_WORKTREE_ADD_FAILED';
    gitError.stderr = error.stderr;
    gitError.stdout = error.stdout;
    gitError.exitCode = error.code;
    throw gitError;
  }
}

export async function switchGitWorktreeToNewBranch(worktreePath, {
  branch,
  baseCommit,
  timeoutMs = 15_000,
  maxBuffer = 2 * 1024 * 1024,
}) {
  if (!branch) {
    const error = new Error('branch is required.');
    error.code = 'INVALID_REQUEST';
    throw error;
  }
  if (!baseCommit) {
    const error = new Error('baseCommit is required.');
    error.code = 'INVALID_REQUEST';
    throw error;
  }
  assertGitObjectId(baseCommit);

  await assertWorkspaceRepositoryAllowed(worktreePath);
  try {
    const result = await execFileAsync(
      'git',
      // New commits may start tracking an ignored, local-only file. Let Git
      // reject collisions at checkout while preserving unrelated ignored data.
      [...SAFE_GIT_PREFIX, 'switch', '--no-overwrite-ignore', '-c', branch, baseCommit],
      {
        cwd: worktreePath,
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        env: safeGitEnvironment(),
      },
    );
    return { ok: true, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
  } catch (error) {
    const gitError = new Error(`Failed to start a fresh workspace branch: ${error.message}`, { cause: error });
    gitError.code = 'GIT_WORKTREE_SWITCH_FAILED';
    gitError.stderr = error.stderr;
    gitError.stdout = error.stdout;
    gitError.exitCode = error.code;
    throw gitError;
  }
}

// Neither status nor worktree remove reliably sees edits hidden by these
// index flags. With -v, S marks skip-worktree and lowercase tags mark
// assume-unchanged (including s when both are set). Never clear user flags.
export async function hasHiddenTrackedEntries(targetPath) {
  const { stdout } = await git(targetPath, ['ls-files', '-v', '-z'], { raw: true });
  return /(?:^|\0)[Sa-z] /.test(stdout);
}

// The product's dirty gate reads `status --porcelain=v1 -z --untracked-files=normal`,
// which never lists git-IGNORED paths, and `git worktree remove` (no `--force`)
// deletes them with the directory anyway. Measured on git 2.50.0.windows.2: with
// only `ignored/only-copy.md` present the dirty口径 is empty, `worktree remove`
// exits 0 and the file is gone; making the same file merely untracked makes git
// refuse (exit 128) and keep it. So ignored content needs its own gate: it is
// user data that Git cannot bring back.
//
// `--untracked-files=normal` keeps the output bounded: an ignored dependency
// tree collapses into one directory record instead of one per file.
const IGNORED_STATUS_ARGS = [
  'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching',
];

export async function countIgnoredWorktreeEntries(targetPath, {
  timeoutMs = 5_000,
  maxBuffer = 4 * 1024 * 1024,
} = {}) {
  const result = await git(targetPath, IGNORED_STATUS_ARGS, { timeoutMs, maxBuffer });
  // Only `!!` records name ignored content; the count is what the caller needs.
  return { count: result.stdout.split('\0').filter((entry) => entry.startsWith('!!')).length };
}

export async function removeGitWorktree(repoPath, {
  targetPath,
  timeoutMs = 15_000,
  maxBuffer = 2 * 1024 * 1024,
}) {
  if (!targetPath) {
    const error = new Error('targetPath is required.');
    error.code = 'INVALID_REQUEST';
    throw error;
  }

  try {
    const result = await execFileAsync(
      'git',
      [...SAFE_GIT_PREFIX, 'worktree', 'remove', '--', targetPath],
      {
        cwd: repoPath,
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        env: safeGitEnvironment(),
      },
    );
    return { ok: true, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
  } catch (error) {
    const gitError = new Error(`Failed to remove development workspace: ${error.message}`, { cause: error });
    gitError.code = 'GIT_WORKTREE_REMOVE_FAILED';
    gitError.stderr = error.stderr;
    gitError.stdout = error.stdout;
    gitError.exitCode = error.code;
    throw gitError;
  }
}
