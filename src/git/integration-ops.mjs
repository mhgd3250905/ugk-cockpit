import { git, GIT_OBJECT_ID_PATTERN } from './probe.mjs';
import { DELIVERY_CONFIG_ERROR_CODES } from './delivery-ops.mjs';
export { pushSubmissionBranch as pushIntegratedMain } from './submit-ops.mjs';
import { findHostileRepositoryConfiguration, repositoryConfigurationError } from './repository-policy.mjs';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
const EMPTY_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

function options(overrides = {}) {
  return {
    timeoutMs: overrides.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: overrides.maxBuffer ?? DEFAULT_MAX_BUFFER,
  };
}

export async function fastForwardMain(worktreePath, sourceCommit, overrides = {}) {
  // sourceCommit sits in the trailing revision position of `merge --ff-only`,
  // where git still parses leading-dash tokens as OPTIONS. Callers always mean
  // a full object id reported by `git rev-parse`, so accept exactly that.
  if (typeof sourceCommit !== 'string' || !GIT_OBJECT_ID_PATTERN.test(sourceCommit)) {
    const error = new Error('sourceCommit must be a full git object id (40 or 64 hex characters).');
    error.code = 'INVALID_SOURCE_COMMIT';
    throw error;
  }
  // A fast-forward updates the working tree, so repository-local smudge filters
  // would run here before any remote is contacted. Fail closed first.
  const hostile = await findHostileRepositoryConfiguration(worktreePath, overrides);
  if (hostile) throw repositoryConfigurationError(hostile.kind, { messages: DELIVERY_CONFIG_ERROR_CODES, reason: hostile.reason });
  // The delivery import and ancestry check may have taken long enough for a
  // user to switch branches, even to another branch at the same commit.
  if (overrides.expectedBranch !== undefined || overrides.expectedHead !== undefined) {
    const { stdout } = await git(
      worktreePath, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'],
      { ...options(overrides), raw: true },
    );
    const records = stdout.split('\0').filter(Boolean);
    if (!records.includes(`# branch.head ${overrides.expectedBranch}`)) {
      throw Object.assign(new Error('The checked out branch changed.'), { code: 'MAIN_BRANCH_CHANGED' });
    }
    if (!records.includes(`# branch.oid ${overrides.expectedHead}`)) {
      throw Object.assign(new Error('The main commit changed.'), { code: 'TARGET_HEAD_STALE' });
    }
    if (records.some((record) => !record.startsWith('# '))) {
      throw Object.assign(new Error('Main has local changes.'), { code: 'MAIN_HAS_CHANGES' });
    }
  }
  try {
    await git(
      worktreePath,
      ['-c', `core.hooksPath=${EMPTY_HOOKS_PATH}`, 'merge', '--ff-only', '--no-overwrite-ignore', sourceCommit],
      { ...options(overrides), beforeWrite: overrides.beforeWrite },
    );
  } catch (cause) {
    if (typeof cause.code !== 'number') throw cause;
    throw Object.assign(new Error('Git could not fast-forward the main project.', { cause }), {
      code: 'MAIN_FAST_FORWARD_FAILED',
    });
  }
}
