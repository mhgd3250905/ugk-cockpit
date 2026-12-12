import {
  beginCommand,
  canonicalJson,
  parseCommandResponse,
} from './command-journal.mjs';
import { singleFlight } from './single-flight.mjs';
import { readSessionContext } from './assignments.mjs';
import { insertPushAttempt, preparePushTarget, pushFailure, readPushFingerprint } from './push-target.mjs';
import { verifyReviewDelivery, importReviewedDelivery } from './delivery-review.mjs';
import { discardDeliveryCache } from './delivery-cache.mjs';
import {
  acquireRepositoryLock,
  claimSubmission,
  nowMillis,
  readIntegrationClaim,
  readSubmission,
  recordIntegrationReceipt,
  recordIntegrationReview,
  releaseRepositoryLock,
} from './integrations.mjs';
import {
  readDevelopmentSpace,
  updateDevelopmentSpaceStatus,
} from './spaces.mjs';
import { probeGitWorktree } from '../git/probe.mjs';
import { assertRepositoryAllowed } from '../git/repository-policy.mjs';
import { isCommitDescendant } from '../git/submit-ops.mjs';
import {
  fastForwardMain,
  pushIntegratedMain,
} from '../git/integration-ops.mjs';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function timestamp(options = {}) {
  const value = typeof options.clock === 'function' ? options.clock() : Date.now();
  return new Date(value).toISOString();
}

function samePath(left, right) {
  if (!left || !right) return false;
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function failCommand(db, commandId, response, options = {}) {
  db.prepare(`
    UPDATE commands SET state = 'failed', response_json = ?, updated_at = ?
    WHERE id = ? AND state = 'received'
  `).run(canonicalJson(response), timestamp(options), commandId);
  return response;
}

function commitCommand(db, commandId, response, options = {}) {
  db.prepare(`
    UPDATE commands SET state = 'committed', response_json = ?, updated_at = ?
    WHERE id = ? AND state = 'received'
  `).run(canonicalJson(response), timestamp(options), commandId);
  return response;
}

function readMainBinding(db, sessionId, expectedRevision, { recovering = false } = {}) {
  const context = readSessionContext(db, sessionId);
  if (!context.ok) return context;
  if (context.status !== 'active' || context.run?.lifecycle !== 'active') {
    return { ok: false, code: 'SESSION_NOT_ACTIVE', sessionId };
  }
  if (!recovering && context.revision !== expectedRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      sessionId,
      expectedRevision,
      currentRevision: context.revision,
      currentSessionRevision: context.revision,
      expectedSessionRevision: expectedRevision,
    };
  }
  const project = db.prepare(`
    SELECT projects.id, projects.worktree_id, projects.repository_identity,
           worktrees.canonical_path, worktrees.identity_fingerprint
    FROM projects
    JOIN worktrees ON worktrees.id = projects.worktree_id
    WHERE projects.id = ?
  `).get(context.projectId);
  if (!project || context.worktreeId !== project.worktree_id) {
    return { ok: false, code: 'MAIN_SESSION_REQUIRED', sessionId };
  }
  if (recovering) {
    const lease = db.prepare('SELECT * FROM write_leases WHERE worktree_id = ?').get(context.worktreeId);
    const transferred = db.prepare(`SELECT id FROM relays WHERE session_id = ?
      AND ((state = 'active' AND expires_at > ?) OR accepted_revision > ?) LIMIT 1`).get(sessionId, Date.now(), expectedRevision);
    if (!lease || lease.run_id !== sessionId || lease.generation !== context.run.leaseGeneration || transferred) {
      return { ok: false, code: 'INTEGRATION_BINDING_MISMATCH', sessionId };
    }
  }
  return { ok: true, context, project };
}

function validateMainObservation(observation, project) {
  return observation
    && observation.coherence === 'coherent'
    && samePath(observation.canonicalPath, project.canonical_path)
    && observation.repositoryIdentity === project.repository_identity
    && observation.worktreeIdentity === project.identity_fingerprint;
}

// `git status` triggers clean filters, so the repository configuration is
// validated before the very first probe of a code location — after probing, the
// attacker's command has already run.
async function assertMainAllowed(project, options = {}) {
  await assertRepositoryAllowed(project.canonical_path, options);
}

async function probeMain(project, options = {}) {
  const observation = await (options.probe ?? probeGitWorktree)(project.canonical_path);
  if (!validateMainObservation(observation, project)) {
    const error = new Error('The main code location no longer matches its platform record.');
    error.code = 'MAIN_WORKTREE_CHANGED';
    throw error;
  }
  return observation;
}

function validateTextList(value, limit = 20) {
  return Array.isArray(value)
    && value.length <= limit
    && value.every((item) => typeof item === 'string' && item.trim() && item.length <= 500);
}

function reviewResponseForSession(response, request) {
  if (!response || response.ok !== true) return response;
  // The core journal stores its durable response without session-only
  // presentation fields.  Reconstruct the same high-level response on a
  // replay so a successful retry is the original review receipt, not a new
  // authorization or a second verdict write.
  return {
    ok: true,
    sessionId: request.sessionId,
    revision: request.expectedRevision,
    submissionId: request.submissionId,
    submissionRevision: response.submissionRevision ?? response.submission?.revision ?? null,
    claimId: request.claimId,
    claimRevision: response.claimRevision ?? response.revision,
    verdict: response.verdict,
    summary: response.summary,
    findings: request.findings,
    checks: request.checks,
    status: response.verdict,
  };
}

// Only merge-base exit 1 proves non-ancestry. A failed probe must neither
// reject a review nor turn a resumable plan into a permanent refusal.
async function checkAncestry(cwd, target, source, options) {
  try {
    return await (options.isCommitDescendant ?? isCommitDescendant)(cwd, target, source);
  } catch (error) {
    const code = ['GIT_COMMAND_TIMEOUT', 'GIT_BUFFER_LIMIT_EXCEEDED', 'ABORT_ERR'].includes(error?.code)
      ? error.code : 'INTEGRATION_PROBE_FAILED';
    throw Object.assign(new Error('Git could not verify the commit relationship.'), { code });
  }
}

export async function beginIntegrationReview(db, request = {}, options = {}) {
  const { commandId, sessionId, submissionId, expectedRevision, expectedSubmissionRevision } = request;
  if (![commandId, sessionId, submissionId].every(isNonEmptyString)
    || !Number.isInteger(expectedRevision) || expectedRevision < 1
    || !Number.isInteger(expectedSubmissionRevision) || expectedSubmissionRevision < 0) {
    return { ok: false, code: 'INVALID_REQUEST' };
  }
  const binding = readMainBinding(db, sessionId, expectedRevision);
  if (!binding.ok) return binding;
  const submission = readSubmission(db, submissionId);
  if (!submission) return { ok: false, code: 'SUBMISSION_NOT_FOUND', submissionId };
  if (submission.projectId !== binding.context.projectId) {
    return { ok: false, code: 'SUBMISSION_PROJECT_MISMATCH' };
  }
  if (!['pending', 'claimed', 'conflict'].includes(submission.status)) {
    return { ok: false, code: 'SUBMISSION_NOT_REVIEWABLE', status: submission.status };
  }
  let main;
  try {
    // 探测会执行 clean 过滤器，因此必须先核对仓库配置。
    await assertMainAllowed(binding.project, options);
    main = await probeMain(binding.project, options);
  } catch (error) {
    return { ok: false, code: error.code ?? 'INTEGRATION_PROBE_FAILED' };
  }
  let deliveryReview = null;
  if (submission.delivery?.sourceId) {
    try { deliveryReview = await verifyReviewDelivery(submission, binding.project); }
    catch (error) { return { ok: false, code: error.code ?? 'DELIVERY_CHECK_FAILED' }; }
  }
  if (!deliveryReview && main.after.hasChanges) return { ok: false, code: 'MAIN_HAS_CHANGES' };
  if (!deliveryReview) {
    if (main.after.branch !== submission.targetBranch) return { ok: false, code: 'MAIN_BRANCH_CHANGED' };
    if (main.after.head !== submission.targetHead) {
      return { ok: false, code: 'TARGET_HEAD_STALE', currentHead: main.after.head };
    }
    try {
      const descendant = await checkAncestry(
        binding.project.canonical_path, submission.targetHead, submission.sourceCommit, options,
      );
      if (!descendant) return { ok: false, code: 'SOURCE_NOT_FAST_FORWARD' };
    } catch (error) {
      return { ok: false, code: error.code, retryable: true };
    }
  }

  options.assertSessionWrite?.(sessionId);
  const claimed = claimSubmission(db, {
    commandId,
    submissionId,
    claimant: `session:${sessionId}`,
    expectedSubmissionRevision,
    sessionId,
    expectedSessionRevision: expectedRevision,
  }, options);
  if (!claimed.ok) return claimed;
  const refreshed = readSubmission(db, submissionId);
  if (deliveryReview) {
    try {
      deliveryReview = await verifyReviewDelivery(refreshed, binding.project, { prepare: true });
      options.assertSessionWrite?.(sessionId);
      db.prepare('UPDATE submissions SET delivery_json = ? WHERE id = ?').run(
        JSON.stringify({ ...refreshed.delivery, reviewCache: deliveryReview.cache }), submissionId);
    } catch (error) { return { ok: false, code: error.code ?? 'DELIVERY_CHECK_FAILED', claimId: claimed.claimId }; }
  }
  return {
    ok: true,
    sessionId,
    revision: expectedRevision,
    submissionId,
    submissionRevision: refreshed.revision,
    claimId: claimed.claimId,
    claimRevision: claimed.revision,
    expiresAt: claimed.expiresAt,
    sourceCommit: submission.sourceCommit,
    targetHead: submission.targetHead,
    sourceBranch: submission.sourceBranch,
    targetBranch: submission.targetBranch,
    title: submission.title,
    description: submission.description,
    status: 'reviewing',
    ...(deliveryReview ? { reviewRepository: deliveryReview.repository,
      mergeConflict: submission.delivery.relation === 'conflict',
      conflicts: submission.delivery.conflicts,
      warning: '只在此独立代码副本审查固定版本；它不是安全沙箱，未经授权不要执行外部脚本或注入凭据。' } : {}),
  };
}

export async function recordSessionIntegrationReview(db, request = {}, options = {}) {
  const {
    commandId, sessionId, submissionId, claimId, expectedRevision,
    expectedClaimRevision, verdict,
  } = request;
  const summary = typeof request.summary === 'string' ? request.summary.trim() : '';
  const findings = request.findings ?? [];
  const checks = request.checks ?? [];
  if (![commandId, sessionId, submissionId, claimId].every(isNonEmptyString)
    || !Number.isInteger(expectedRevision) || expectedRevision < 1
    || !Number.isInteger(expectedClaimRevision) || expectedClaimRevision < 0
    || !['approved', 'changes_requested', 'rejected'].includes(verdict)
    || !summary || summary.length > 1000
    || !validateTextList(findings) || !validateTextList(checks)) {
    return { ok: false, code: 'INVALID_REQUEST' };
  }

  // Journal the exact review payload before any potentially long probe.  This
  // makes a retry with the same clientRequestId return the original result
  // even if the session/repository has since moved; a changed payload still
  // raises COMMAND_CONFLICT through beginCommand.  The claim's immutable
  // bindings reproduce the historical core journal request and avoid putting
  // a wall-clock value into its digest.
  const claimForJournal = db.prepare(`
    SELECT source_commit, target_head, target_worktree_id
    FROM integration_claims WHERE id = ?
  `).get(claimId);
  const existingReviewCommand = db.prepare('SELECT * FROM commands WHERE id = ?').get(commandId);
  let existingReviewRequest = null;
  if (existingReviewCommand?.kind === 'integration.review' && existingReviewCommand.request_json) {
    try { existingReviewRequest = JSON.parse(existingReviewCommand.request_json); } catch { existingReviewRequest = null; }
  }
  // Commands written before the high-level binding fields were added must be
  // replayed through the old core shape only after the current request passes
  // session/submission checks.  Never treat such a legacy row as proof that a
  // different session or submission is the same request.
  const legacyReviewCommand = Boolean(existingReviewCommand?.kind === 'integration.review'
    && existingReviewRequest
    && (existingReviewRequest.sessionId === undefined
      || existingReviewRequest.submissionId === undefined
      || existingReviewRequest.expectedSessionRevision === undefined));
  const reviewJournalRequest = {
    commandId,
    claimId,
    expectedClaimRevision,
    verdict,
    summary,
    payload: { findings, checks, reviewedBySessionId: sessionId },
    sessionId,
    submissionId,
    expectedSessionRevision: expectedRevision,
    ...(claimForJournal ? {
      sourceCommit: claimForJournal.source_commit,
      targetHead: claimForJournal.target_head,
      targetWorktreeId: claimForJournal.target_worktree_id,
    } : {}),
  };
  if (!legacyReviewCommand) {
    const begun = beginCommand(db, {
      commandId,
      kind: 'integration.review',
      request: reviewJournalRequest,
    });
    if (begun.command.state === 'committed' || begun.command.state === 'failed') {
      return reviewResponseForSession(parseCommandResponse(begun.command), {
        sessionId, submissionId, claimId, expectedRevision, findings, checks,
      });
    }
  }

  const binding = readMainBinding(db, sessionId, expectedRevision);
  if (!binding.ok) return failCommand(db, commandId, binding, options);
  const submission = readSubmission(db, submissionId);
  const claim = readIntegrationClaim(db, claimId);
  if (!submission) return failCommand(db, commandId, { ok: false, code: 'SUBMISSION_NOT_FOUND' }, options);
  if (!claim) return failCommand(db, commandId, { ok: false, code: 'CLAIM_NOT_FOUND' }, options);
  if (submission.projectId !== binding.context.projectId || claim.submissionId !== submissionId) {
    return failCommand(db, commandId, { ok: false, code: 'INTEGRATION_BINDING_MISMATCH' }, options);
  }
  if (claim.claimant !== `session:${sessionId}`) {
    return failCommand(db, commandId, { ok: false, code: 'CLAIMANT_MISMATCH' }, options);
  }
  if (claim.status !== 'active') {
    return failCommand(db, commandId, { ok: false, code: 'CLAIM_NOT_ACTIVE' }, options);
  }
  let main;
  try {
    // 探测会执行 clean 过滤器，因此必须先核对仓库配置。
    await assertMainAllowed(binding.project, options);
    main = await probeMain(binding.project, options);
  } catch (error) {
    return failCommand(db, commandId, { ok: false, code: error.code ?? 'INTEGRATION_PROBE_FAILED' }, options);
  }
  if (submission.delivery?.sourceId) {
    if (verdict === 'approved' && submission.delivery.relation === 'conflict') {
      return failCommand(db, commandId, { ok: false, code: 'DELIVERY_MERGE_CONFLICT' }, options);
    }
    try { await verifyReviewDelivery(submission, binding.project); }
    catch (error) {
      return failCommand(db, commandId, { ok: false, code: error.code ?? 'DELIVERY_CHECK_FAILED' }, options);
    }
  } else {
    if (main.after.branch !== submission.targetBranch) {
      return failCommand(db, commandId, { ok: false, code: 'MAIN_BRANCH_CHANGED' }, options);
    }
    if (main.after.head !== submission.targetHead) {
      return failCommand(db, commandId, { ok: false, code: 'TARGET_HEAD_STALE' }, options);
    }
  }

  options.assertSessionWrite?.(sessionId);
  const result = recordIntegrationReview(db, {
    commandId,
    claimId,
    ...(!legacyReviewCommand ? {
      sessionId,
      submissionId,
      expectedSessionRevision: expectedRevision,
    } : {}),
    expectedClaimRevision,
    verdict,
    summary,
    sourceCommit: submission.sourceCommit,
    targetHead: submission.targetHead,
    targetWorktreeId: submission.targetWorktreeId,
    payload: { findings, checks, reviewedBySessionId: sessionId },
  }, options);
  if (!result.ok) return result;
  if (submission.delivery?.reviewCache) discardDeliveryCache(submission.delivery.reviewCache);
  return reviewResponseForSession(result, {
    sessionId, submissionId, claimId, expectedRevision, findings, checks,
  });
}

function mapAttempt(row) {
  if (!row) return null;
  return {
    commandId: row.command_id,
    sessionId: row.session_id,
    sessionRevision: row.session_revision,
    projectId: row.project_id,
    spaceId: row.space_id,
    submissionId: row.submission_id,
    submissionRevision: row.submission_revision,
    claimId: row.claim_id,
    claimRevision: row.claim_revision,
    targetWorktreeId: row.target_worktree_id,
    targetBranch: row.target_branch,
    targetHead: row.target_head,
    sourceCommit: row.source_commit,
    remoteName: row.remote_name,
    summary: row.summary,
    state: row.state,
    integratedCommit: row.integrated_commit ?? null,
    externalIntegration: row.external_integration === 1,
    receiptId: row.receipt_id ?? null,
    lastErrorCode: row.last_error_code ?? null,
    lastErrorMessage: row.last_error_message ?? null,
  };
}

export function readIntegrationAttempt(db, commandId) {
  return mapAttempt(db.prepare('SELECT * FROM integration_attempts WHERE command_id = ?').get(commandId));
}

function updateAttempt(db, commandId, values, options = {}) {
  const fields = [];
  const params = [];
  for (const [key, value] of Object.entries(values)) {
    fields.push(`${key} = ?`);
    params.push(value);
  }
  fields.push('updated_at = ?');
  params.push(timestamp(options), commandId);
  db.prepare(`UPDATE integration_attempts SET ${fields.join(', ')} WHERE command_id = ?`).run(...params);
  return readIntegrationAttempt(db, commandId);
}

function retryableMergeError(db, attempt, code, message, options = {}) {
  updateAttempt(db, attempt.commandId, {
    last_error_code: code,
    last_error_message: message,
  }, options);
  return {
    ok: false,
    code,
    message,
    retryable: true,
    localIntegrated: ['local_integrated', 'pushed', 'completed'].includes(attempt.state),
    pushed: ['pushed', 'completed'].includes(attempt.state),
    integratedCommit: attempt.integratedCommit,
  };
}

export async function mergeApprovedSubmission(db, request = {}, options = {}) {
  return singleFlight(db, request, () => mergeApprovedSubmissionOnce(db, request, options));
}

async function mergeApprovedSubmissionOnce(db, request = {}, options = {}) {
  const {
    commandId, sessionId, submissionId, claimId, expectedRevision,
    expectedSubmissionRevision, expectedClaimRevision,
  } = request;
  const summary = typeof request.summary === 'string' ? request.summary.trim() : '';
  if (![commandId, sessionId, submissionId, claimId].every(isNonEmptyString)
    || !Number.isInteger(expectedRevision) || expectedRevision < 1
    || !Number.isInteger(expectedSubmissionRevision) || expectedSubmissionRevision < 0
    || !Number.isInteger(expectedClaimRevision) || expectedClaimRevision < 0
    || !summary || summary.length > 1000) {
    return { ok: false, code: 'INVALID_REQUEST' };
  }
  const frozenRequest = {
    commandId, sessionId, submissionId, claimId, expectedRevision,
    expectedSubmissionRevision, expectedClaimRevision, summary,
  };
  const begun = beginCommand(db, { commandId, kind: 'integration.merge', request: frozenRequest });
  if (['committed', 'failed'].includes(begun.command.state)) return parseCommandResponse(begun.command);

  let attempt = readIntegrationAttempt(db, commandId);
  // The original request remains the idempotency key after a partial Git write.
  // Ordinary progress may advance its revision, but a transferred write owner may not resume it.
  const binding = readMainBinding(db, sessionId, expectedRevision, { recovering: Boolean(attempt) });
  if (!binding.ok) return attempt ? binding : failCommand(db, commandId, binding, options);
  const assertApproval = () => {
    const submission = readSubmission(db, submissionId);
    const claim = readIntegrationClaim(db, claimId);
    if (submission?.status !== 'approved' || submission.revision !== expectedSubmissionRevision
      || claim?.status !== 'active' || claim.reviewVerdict !== 'approved' || claim.revision !== expectedClaimRevision
      || submission.sourceCommit !== attempt.sourceCommit || submission.targetHead !== attempt.targetHead
      || submission.targetWorktreeId !== attempt.targetWorktreeId || submission.targetBranch !== attempt.targetBranch) {
      throw Object.assign(new Error('The approval changed during integration.'), {
        code: 'INTEGRATION_REVISION_CONFLICT',
        conflict: {
          submissionId, claimId, expectedSubmissionRevision, expectedClaimRevision,
          currentSubmissionRevision: submission?.revision ?? null,
          currentClaimRevision: claim?.revision ?? null,
          status: submission?.status ?? null,
        },
      });
    }
    return { submission, claim };
  };
  const assertWriteOwner = () => {
    options.assertSessionWrite?.(sessionId);
    const current = readMainBinding(db, sessionId, expectedRevision, { recovering: true });
    const { claim } = assertApproval();
    if (!current.ok || current.context.worktreeId !== binding.context.worktreeId
      || !claim || claim.submissionId !== submissionId || claim.claimant !== `session:${sessionId}`
      || claim.status !== 'active') {
      throw Object.assign(new Error('Integration write ownership changed.'), {
        code: current.ok ? 'INTEGRATION_BINDING_MISMATCH' : current.code,
      });
    }
  };
  if (!attempt) {
    const submission = readSubmission(db, submissionId);
    const claim = readIntegrationClaim(db, claimId);
    if (!submission) return failCommand(db, commandId, { ok: false, code: 'SUBMISSION_NOT_FOUND' }, options);
    if (!claim) return failCommand(db, commandId, { ok: false, code: 'CLAIM_NOT_FOUND' }, options);
    if (submission.projectId !== binding.context.projectId || claim.submissionId !== submissionId) {
      return failCommand(db, commandId, { ok: false, code: 'INTEGRATION_BINDING_MISMATCH' }, options);
    }
    if (submission.status !== 'approved' || claim.reviewVerdict !== 'approved') {
      return failCommand(db, commandId, { ok: false, code: 'REVIEW_APPROVAL_REQUIRED' }, options);
    }
    if (submission.revision !== expectedSubmissionRevision || claim.revision !== expectedClaimRevision) {
      return failCommand(db, commandId, {
        ok: false,
        code: 'INTEGRATION_REVISION_CONFLICT',
        submissionId,
        claimId,
        currentSubmissionRevision: submission.revision,
        expectedSubmissionRevision,
        currentClaimRevision: claim.revision,
        expectedClaimRevision,
      }, options);
    }
    if (claim.claimant !== `session:${sessionId}` || claim.status !== 'active') {
      return failCommand(db, commandId, { ok: false, code: 'CLAIM_NOT_ACTIVE' }, options);
    }
    let target;
    try {
      target = await preparePushTarget(binding.project.canonical_path, options);
    } catch (error) {
      return failCommand(db, commandId, pushFailure(error, 'PUSH_TARGET_UNVERIFIED'), options);
    }
    const createdAt = timestamp(options);
    insertPushAttempt(db, commandId, target, () => db.prepare(`
      INSERT INTO integration_attempts (
        command_id, session_id, session_revision, project_id, space_id,
        submission_id, submission_revision, claim_id, claim_revision,
        target_worktree_id, target_branch, target_head, source_commit,
        remote_name, summary, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)
    `).run(
      commandId, sessionId, expectedRevision, submission.projectId, submission.spaceId,
      submissionId, expectedSubmissionRevision, claimId, expectedClaimRevision,
      submission.targetWorktreeId, submission.targetBranch, submission.targetHead,
      submission.sourceCommit, target.remoteName, summary, createdAt, createdAt,
    ));
    attempt = readIntegrationAttempt(db, commandId);
    await options.faultInjector?.('after_integration_attempt_prepared', attempt);
  }

  // The holder deliberately names the idempotency key, so a sequential replay
  // after a partial write renews the lock it already owns instead of being
  // denied by itself. That design depends on singleFlight: without it two
  // concurrent same-commandId drivers would share this one lock row, and the
  // first to reach its finally block would release the lock the other is
  // still working under. singleFlight only serialises within this process and
  // for this database handle, which is the whole scope today because the
  // instance lock allows a single service process.
  const lockHolder = `integrate:${commandId}`;
  const lock = acquireRepositoryLock(db, {
    repositoryIdentity: binding.project.repository_identity,
    holder: lockHolder,
    operation: 'integrate_submission',
    ttlMs: options.lockTtlMs ?? 60_000,
  }, options);
  if (!lock.ok) return { ok: false, code: 'REPOSITORY_LOCKED', retryable: true };
  // The acquire is not re-checked by anything below, so ownership is
  // re-asserted immediately before each write into the main repository
  // instead of trusting a result captured before several awaits. The deadline
  // is compared on the same injected clock acquireRepositoryLock used to
  // compute expires_at, never on wall time, or a caller that supplies a clock
  // would see a lock that has not expired.
  const assertLockHeld = () => {
    const current = db.prepare('SELECT holder, lock_id, expires_at FROM repository_locks WHERE repository_identity = ?')
      .get(binding.project.repository_identity);
    if (!current || current.holder !== lockHolder || current.lock_id !== lock.lockId
      || current.expires_at <= nowMillis(options)) {
      throw Object.assign(new Error('Integration repository lock was lost.'), { code: 'REPOSITORY_LOCKED' });
    }
  };

  const beforeWrite = () => {
    assertWriteOwner();
    assertLockHeld();
  };

  try {
    if (attempt.state === 'attention') {
      return {
        ok: false, code: attempt.lastErrorCode, humanActionRequired: true,
        localIntegrated: Boolean(attempt.integratedCommit), integratedCommit: attempt.integratedCommit, pushed: false,
      };
    }
    const targetFingerprint = readPushFingerprint(db, attempt);
    if (['prepared', 'local_integrated'].includes(attempt.state) && !targetFingerprint) {
      return {
        ok: false, code: 'PUSH_TARGET_UNVERIFIED', humanActionRequired: true,
        localIntegrated: Boolean(attempt.integratedCommit), integratedCommit: attempt.integratedCommit, pushed: false,
      };
    }
    if (attempt.state === 'prepared') {
      // 探测会执行 clean 过滤器，因此必须先核对仓库配置。
      await assertMainAllowed(binding.project, options);
      const main = await probeMain(binding.project, options);
      if (main.after.hasChanges) return retryableMergeError(db, attempt, 'MAIN_HAS_CHANGES', 'Main has local changes.', options);
      // A prepared attempt may be retried long after its first pass.  The
      // submission and claim must be re-derived on every re-entry so a verdict
      // or version that changed in the meantime can never be merged by the
      // frozen plan; the git checks below never re-approve anything.
      const { submission: latestSubmission } = assertApproval();
      // Recovery may observe our fast-forward before its journal update. A
      // descendant can include unrelated work and is never covered by approval.
      if (main.after.branch !== attempt.targetBranch) {
        updateAttempt(db, commandId, { state: 'attention', last_error_code: 'MAIN_BRANCH_CHANGED' }, options);
        return { ok: false, code: 'MAIN_BRANCH_CHANGED', humanActionRequired: true };
      }
      if (main.after.head !== attempt.targetHead && main.after.head !== attempt.sourceCommit) {
        updateAttempt(db, commandId, { state: 'attention', last_error_code: 'TARGET_HEAD_STALE' }, options);
        return { ok: false, code: 'TARGET_HEAD_STALE', humanActionRequired: true };
      }
      if (latestSubmission.delivery?.sourceId) {
        assertWriteOwner();
        // The import fetches objects into the main repository's object store,
        // so it is a write into that repository and needs the same fence as
        // the fast-forward and the push.
        assertLockHeld();
        try { await (options.importReviewedDelivery ?? importReviewedDelivery)(latestSubmission, binding.project); }
        catch (error) { return { ok: false, code: error.code ?? 'DELIVERY_CHECK_FAILED' }; }
      }
      const ff = await checkAncestry(binding.project.canonical_path, attempt.targetHead, attempt.sourceCommit, options);
      if (!ff) {
        updateAttempt(db, commandId, { state: 'attention', last_error_code: 'SOURCE_NOT_FAST_FORWARD' }, options);
        return { ok: false, code: 'SOURCE_NOT_FAST_FORWARD', humanActionRequired: true };
      }
      if (main.after.head === attempt.targetHead) {
        beforeWrite();
        await (options.fastForwardMain ?? fastForwardMain)(binding.project.canonical_path, attempt.sourceCommit, {
          expectedBranch: attempt.targetBranch, expectedHead: attempt.targetHead, beforeWrite,
        });
        await options.faultInjector?.('after_fast_forward_before_persist', attempt);
        const after = await probeMain(binding.project, options);
        if (after.after.branch !== attempt.targetBranch || after.after.head !== attempt.sourceCommit || after.after.hasChanges) {
          throw Object.assign(new Error('Fast-forward result could not be verified.'), { code: 'MERGE_UNVERIFIED' });
        }
      }
      attempt = updateAttempt(db, commandId, {
        state: 'local_integrated',
        integrated_commit: attempt.sourceCommit,
        external_integration: 0,
        last_error_code: null,
        last_error_message: null,
      }, options);
    }

    if (attempt.state === 'local_integrated') {
      // 探测会执行 clean 过滤器，因此必须先核对仓库配置。
      await assertMainAllowed(binding.project, options);
      const main = await probeMain(binding.project, options);
      // Older local_integrated rows could hold an unreviewed descendant.
      if (attempt.integratedCommit !== attempt.sourceCommit || main.after.branch !== attempt.targetBranch
        || main.after.head !== attempt.integratedCommit || main.after.hasChanges) {
        updateAttempt(db, commandId, { state: 'attention', last_error_code: 'MAIN_CHANGED_AFTER_INTEGRATION' }, options);
        return {
          ok: false, code: 'MAIN_CHANGED_AFTER_INTEGRATION', humanActionRequired: true,
          localIntegrated: true, integratedCommit: attempt.integratedCommit, pushed: false,
        };
      }
      beforeWrite();
      try {
        await (options.pushIntegratedMain ?? pushIntegratedMain)(binding.project.canonical_path, {
          beforeWrite,
          remote: attempt.remoteName,
          targetFingerprint,
          branch: attempt.targetBranch,
          commit: attempt.integratedCommit,
        });
      } catch (error) {
        if (error?.beforeWriteRefused) throw error;
        const failure = pushFailure(error, 'INTEGRATION_PUSH_FAILED');
        return retryableMergeError(db, attempt, failure.code, failure.message, options);
      }
      await options.faultInjector?.('after_integration_push_before_persist', attempt);
      attempt = updateAttempt(db, commandId, {
        state: 'pushed', last_error_code: null, last_error_message: null,
      }, options);
    }

    if (attempt.state === 'pushed') {
      options.assertSessionWrite?.(sessionId);
      const receipt = recordIntegrationReceipt(db, {
        commandId: `integration_receipt:${commandId}`,
        submissionId,
        claimId,
        outcome: 'integrated',
        summary,
        integratedCommit: attempt.integratedCommit,
        payload: {
          strategy: attempt.externalIntegration ? 'externally_observed' : 'fast_forward',
          remote: attempt.remoteName,
          pushed: true,
          mergedBySessionId: sessionId,
        },
      }, { ...options, assertApproval: beforeWrite });
      if (!receipt.ok) return retryableMergeError(db, attempt, receipt.code, 'Could not record integration receipt.', options);
      if (attempt.spaceId) {
        const space = readDevelopmentSpace(db, attempt.spaceId);
        if (space && space.status !== 'cleanup_ready') {
          const updated = updateDevelopmentSpaceStatus(db, {
            commandId: `space_cleanup_ready:${commandId}:${space.revision}`,
            spaceId: attempt.spaceId,
            expectedRevision: space.revision,
            status: 'cleanup_ready',
            statusReason: 'integration_completed',
          }, options);
          if (!updated.ok) return retryableMergeError(db, attempt, updated.code, 'Integration completed but space status was not updated.', options);
        }
      }
      attempt = updateAttempt(db, commandId, {
        state: 'completed', receipt_id: receipt.receiptId,
        last_error_code: null, last_error_message: null,
      }, options);
    }

    return commitCommand(db, commandId, {
      ok: true,
      sessionId,
      revision: expectedRevision,
      submissionId,
      claimId,
      receiptId: attempt.receiptId,
      integratedCommit: attempt.integratedCommit,
      localIntegrated: true,
      pushed: true,
      externalIntegration: attempt.externalIntegration,
      status: 'integrated',
      message: '审核通过的功能已安全合入主项目并推送。',
    }, options);
  } catch (error) {
    if (error?.simulateCrash) throw error;
    if (error.conflict) {
      return {
        ok: false, code: error.code, ...error.conflict, humanActionRequired: true,
        localIntegrated: Boolean(attempt.integratedCommit), integratedCommit: attempt.integratedCommit,
        pushed: attempt.state === 'pushed',
      };
    }
    return retryableMergeError(db, readIntegrationAttempt(db, commandId), error.code ?? 'INTEGRATION_FAILED', error.message, options);
  } finally {
    releaseRepositoryLock(db, {
      repositoryIdentity: binding.project.repository_identity,
      holder: lockHolder,
      lockId: lock.lockId,
    }, options);
  }
}
