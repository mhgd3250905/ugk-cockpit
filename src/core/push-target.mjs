import { beginCommand, readCommand, requestDigest } from './command-journal.mjs';
import { withImmediateTransaction } from './database.mjs';
import { assertSafePushTarget } from '../git/delivery-ops.mjs';
import { choosePushRemote, listGitRemotes } from '../git/submit-ops.mjs';

const TARGET_KIND = 'git.push_target';
const targetId = (commandId) => `push_target:${commandId}`;
const TARGET_ERRORS = new Set([
  'PUSH_TARGET_CHANGED', 'PUSH_TARGET_UNVERIFIED', 'PUSH_REMOTE_MISSING', 'PUSH_REMOTE_AMBIGUOUS',
  'UNSAFE_REMOTE_NAME', 'UNSAFE_REMOTE_URL', 'CREDENTIALS_IN_REMOTE_URL',
  'GIT_BUFFER_LIMIT_EXCEEDED', 'GIT_COMMAND_TIMEOUT', 'GIT_FILTER_UNSUPPORTED',
]);

// A git error can include both the destination and raw command output. Neither
// is suitable for durable attempts, public responses or command replays.
export function pushFailure(error, fallback) {
  const code = TARGET_ERRORS.has(error?.code) ? error.code : fallback;
  return { ok: false, code, message: code };
}

export async function preparePushTarget(worktreePath, options) {
  const remotes = await (options.listGitRemotes ?? listGitRemotes)(worktreePath);
  const remoteName = choosePushRemote(remotes);
  const { fingerprint } = await assertSafePushTarget(worktreePath, remoteName);
  return { remoteName, fingerprint };
}

// Keep the original idempotency payload stable. The destination receipt and
// its attempt either both commit or neither does, before the first Git write.
export function insertPushAttempt(db, commandId, target, insertAttempt) {
  withImmediateTransaction(db, () => {
    const id = targetId(commandId);
    beginCommand(db, {
      commandId: id, kind: TARGET_KIND, request: { commandId, ...target }, inTransaction: true,
    });
    db.prepare(`UPDATE commands SET state = 'committed', response_json = '{"ok":true}'
                WHERE id = ? AND state = 'received'`).run(id);
    insertAttempt();
  });
}

export function readPushFingerprint(db, attempt) {
  const { commandId, remoteName } = attempt;
  const row = readCommand(db, targetId(commandId));
  if (row?.kind !== TARGET_KIND || row.state !== 'committed') return null;
  let fingerprint;
  try { ({ fingerprint } = JSON.parse(row.request_json)); } catch { return null; }
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) return null;
  if (row.request_digest !== requestDigest({ commandId, remoteName, fingerprint })) return null;
  return fingerprint;
}
