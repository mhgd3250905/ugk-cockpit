import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  beginCommand,
  canonicalJson,
  parseCommandResponse,
  readCommand,
  requestDigest,
} from './command-journal.mjs';
import { cancelPendingInvitations } from './manual-records.mjs';
import { withImmediateTransaction } from './database.mjs';
import { statIdentityPair } from './identity-migration.mjs';
import { resolveProjectAvatar } from './project-avatars.mjs';

function now() {
  return new Date().toISOString();
}

export function projectIdFor(worktreeIdentity) {
  return `project_${createHash('sha256').update(worktreeIdentity).digest('hex').slice(0, 24)}`;
}

export function worktreeIdFor(worktreeIdentity) {
  return `worktree_${createHash('sha256').update(worktreeIdentity).digest('hex').slice(0, 24)}`;
}

/**
 * Resolve the durable worktree row for a fresh observation.
 *
 * `worktrees.id` is a hash of the identity fingerprint captured when the row was
 * first created, while `canonical_path` is the unique key. The schema 30
 * migration and `confirm-location` both rewrite that fingerprint in place — a
 * rebound folder is the same row with a new fingerprint — so recomputing the id
 * from a later observation legitimately differs from the stored one. Callers
 * must still reject a genuine identity change; this only stops a rewrite from
 * turning into a dangling foreign key.
 */
export function resolveWorktreeId(db, observation) {
  const byPath = db.prepare('SELECT id FROM worktrees WHERE canonical_path = ?')
    .get(observation.canonicalPath);
  return byPath?.id ?? worktreeIdFor(observation.worktreeIdentity);
}

/**
 * The project of a worktree row. Registration keys a project by the same
 * fingerprint-derived id, so a rebound location must keep its existing project
 * rather than open a second one on the same worktree.
 */
export function resolveProjectId(db, worktreeId, observation) {
  const byWorktree = db.prepare('SELECT id FROM projects WHERE worktree_id = ?').get(worktreeId);
  return byWorktree?.id ?? projectIdFor(observation.worktreeIdentity);
}

export function readProjectContext(db, projectId) {
  return db.prepare(`
    SELECT projects.id, projects.name, projects.stage, projects.authorized_root,
           projects.repository_identity, projects.avatar_path,
           projects.archived_at, projects.archive_revision,
           projects.worktree_id, worktrees.canonical_path,
           worktrees.repository_identity AS worktree_repository_identity,
           worktrees.identity_fingerprint
    FROM projects
    JOIN worktrees ON worktrees.id = projects.worktree_id
    WHERE projects.id = ?
  `).get(projectId) ?? null;
}

function failCommand(db, commandId, response) {
  db.prepare(`
    UPDATE commands SET state = 'failed', response_json = ?, updated_at = ?
    WHERE id = ? AND state = 'received'
  `).run(canonicalJson(response), now(), commandId);
  return response;
}

export function registerProject(db, request) {
  const {
    commandId,
    name,
    stage = 'development',
    observation,
    authorizedRoot = observation.canonicalPath,
    grantId,
  } = request;
  const frozenRequest = {
    commandId,
    name,
    stage,
    canonicalPath: observation.canonicalPath,
    repositoryIdentity: observation.repositoryIdentity,
    worktreeIdentity: observation.worktreeIdentity,
    ...(grantId ? { grantId } : {}),
  };
  const begun = beginCommand(db, {
    commandId,
    kind: 'project.register',
    request: frozenRequest,
  });
  if (begun.command.state === 'committed' || begun.command.state === 'failed') {
    return parseCommandResponse(begun.command);
  }

  return withImmediateTransaction(db, () => {
    const command = readCommand(db, commandId);
    if (command.state === 'committed' || command.state === 'failed') {
      return parseCommandResponse(command);
    }
    const byPath = db.prepare(`
      SELECT id, repository_identity, identity_fingerprint
      FROM worktrees WHERE canonical_path = ?
    `).get(observation.canonicalPath);
    if (byPath && (
      byPath.repository_identity !== observation.repositoryIdentity
      || byPath.identity_fingerprint !== observation.worktreeIdentity
    )) {
      return failCommand(db, commandId, {
        ok: false,
        code: 'WORKTREE_IDENTITY_CHANGED',
        projectId: null,
      });
    }

    const byIdentity = db.prepare(`
      SELECT id, canonical_path FROM worktrees WHERE identity_fingerprint = ?
    `).get(observation.worktreeIdentity);
    if (byIdentity && byIdentity.canonical_path !== observation.canonicalPath) {
      return failCommand(db, commandId, {
        ok: false,
        code: 'PROJECT_LOCATION_CHANGED',
        projectId: null,
      });
    }

    // Resolved after the identity checks above: a rebound location is the same
    // durable row with a rewritten fingerprint, so its stored ids win over
    // recomputed ones and the registration cannot dangle a foreign key.
    const worktreeId = resolveWorktreeId(db, observation);
    const projectId = resolveProjectId(db, worktreeId, observation);

    const timestamp = now();
    db.prepare(`
      INSERT OR IGNORE INTO worktrees (
        id, canonical_path, repository_identity, identity_fingerprint, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(
      worktreeId,
      observation.canonicalPath,
      observation.repositoryIdentity,
      observation.worktreeIdentity,
      timestamp,
    );
    const folderProject = observation.repositoryIdentity.startsWith('folder:');
    const status = stage === 'paused'
      ? 'paused'
      : (observation.after.hasChanges ? 'attention' : 'ready');
    const statusReason = stage === 'paused'
      ? 'user_paused'
      : (folderProject ? 'folder_ready' : (observation.after.hasChanges ? 'preexisting_changes' : 'ready_to_start'));
    const projectInsert = db.prepare(`
      INSERT OR IGNORE INTO projects (
        id, name, stage, worktree_id, status, status_reason,
        last_observed_at, created_at, updated_at, authorized_root, repository_identity
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      projectId,
      name,
      stage,
      worktreeId,
      status,
      statusReason,
      observation.observedAt,
      timestamp,
      timestamp,
      authorizedRoot,
      observation.repositoryIdentity,
    );
    db.prepare(`
      INSERT OR IGNORE INTO project_observations (
        id, project_id, head, branch, index_fingerprint, worktree_fingerprint,
        has_changes, coherence, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `project_observation_${commandId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      projectId,
      observation.after.head ?? null,
      observation.after.branch ?? null,
      observation.after.indexFingerprint ?? null,
      observation.after.worktreeFingerprint ?? null,
      observation.after.hasChanges ? 1 : 0,
      observation.coherence ?? 'unknown',
      observation.observedAt,
    );
    // A fresh explicit registration restores dashboard membership. Replayed
    // registration commands return above and cannot resurrect a removed item.
    const restored = db.prepare(`
      UPDATE projects SET removed_at = NULL, archived_at = NULL,
        archive_revision = archive_revision + 1, updated_at = ?
      WHERE id = ? AND removed_at IS NOT NULL
    `).run(timestamp, projectId);
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
    const response = {
      ok: true,
      commandId,
      projectId,
      name: project.name,
      stage: project.stage,
      status: project.status,
      statusReason: project.status_reason,
      alreadyExists: projectInsert.changes === 0,
      restored: restored.changes === 1,
    };
    db.prepare(`
      UPDATE commands SET state = 'committed', response_json = ?, updated_at = ?
      WHERE id = ? AND state = 'received'
    `).run(canonicalJson(response), timestamp, commandId);
    return response;
  });
}

export function refreshProject(db, request) {
  const { commandId, projectId, observation } = request;
  const frozenRequest = {
    commandId,
    projectId,
    canonicalPath: observation.canonicalPath,
    repositoryIdentity: observation.repositoryIdentity,
    worktreeIdentity: observation.worktreeIdentity,
  };
  const begun = beginCommand(db, {
    commandId,
    kind: 'project.refresh',
    request: frozenRequest,
  });
  if (begun.command.state === 'committed' || begun.command.state === 'failed') {
    return parseCommandResponse(begun.command);
  }

  return withImmediateTransaction(db, () => {
    const command = readCommand(db, commandId);
    if (command.state === 'committed' || command.state === 'failed') {
      return parseCommandResponse(command);
    }
    const project = readProjectContext(db, projectId);
    if (!project) {
      return failCommand(db, commandId, { ok: false, code: 'PROJECT_NOT_FOUND' });
    }
    if (
      project.canonical_path !== observation.canonicalPath
      || project.repository_identity !== observation.repositoryIdentity
      || project.identity_fingerprint !== observation.worktreeIdentity
    ) {
      return failCommand(db, commandId, {
        ok: false,
        code: 'WORKTREE_IDENTITY_CHANGED',
        projectId,
      });
    }

    const folderProject = observation.repositoryIdentity.startsWith('folder:');
    const hasChanges = observation.after.hasChanges ? 1 : 0;
    const status = project.stage === 'paused'
      ? 'paused'
      : (!folderProject && (observation.coherence !== 'coherent' || hasChanges) ? 'attention' : 'ready');
    const statusReason = project.stage === 'paused'
      ? 'user_paused'
      : (folderProject ? 'folder_ready' : (observation.coherence !== 'coherent'
        ? 'status_check_incomplete'
        : (hasChanges ? 'preexisting_changes' : 'ready_to_start')));
    const timestamp = now();
    db.prepare(`
      INSERT INTO project_observations (
        id, project_id, head, branch, index_fingerprint, worktree_fingerprint,
        has_changes, coherence, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `project_observation_${commandId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      projectId,
      observation.after.head ?? null,
      observation.after.branch ?? null,
      observation.after.indexFingerprint ?? null,
      observation.after.worktreeFingerprint ?? null,
      hasChanges,
      observation.coherence ?? 'unknown',
      observation.observedAt,
    );
    db.prepare(`
      UPDATE projects
      SET status = ?, status_reason = ?, last_observed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(status, statusReason, observation.observedAt, timestamp, projectId);
    const response = {
      ok: true,
      commandId,
      projectId,
      status,
      statusReason,
      observedAt: observation.observedAt,
      git: {
        head: observation.after.head ?? null,
        branch: observation.after.branch ?? null,
        available: !folderProject,
        hasChanges: folderProject ? null : Boolean(observation.after.hasChanges),
        coherence: observation.coherence ?? 'unknown',
      },
    };
    db.prepare(`
      UPDATE commands SET state = 'committed', response_json = ?, updated_at = ?
      WHERE id = ? AND state = 'received'
    `).run(canonicalJson(response), timestamp, commandId);
    return response;
  });
}

function readRebindConflict(db, projectId, scopeWorktreeIds, oldRepositoryIdentity, pendingIds) {
  const placeholders = scopeWorktreeIds.map(() => '?').join(', ');
  // 转交冻结窗口：签发了转交授权但尚未被接手（pending，含已过期——过期只
  // 让接手码失效，冻结保留）的会话没有任何可写持有者：原聊天已被冻结，
  // 新聊天未取得写权限。设备身份漂移后的接手恢复正卡在这里——takeover
  // 被身份预检拒绝，重绑若再被冻结会话挡住就互相死锁，因此守卫对这些
  // 工作副本放行。consumed/superseded/cancelled 不豁免：那时会话要么已被
  // 新持有者接手（可写），要么转交已被替代取消（原持有者可写）。
  const frozenWorktreeIds = new Set(db.prepare(`
    SELECT DISTINCT worktree_id FROM conversation_transfers
    WHERE worktree_id IN (${placeholders}) AND state = 'pending'
  `).all(...scopeWorktreeIds).map((row) => row.worktree_id));
  const liveWorktreeIds = scopeWorktreeIds.filter((id) => !frozenWorktreeIds.has(id));
  const livePlaceholders = liveWorktreeIds.map(() => '?').join(', ');
  if (liveWorktreeIds.length > 0) {
    const activeRun = db.prepare(`
      SELECT id FROM runs WHERE worktree_id IN (${livePlaceholders}) AND lifecycle = 'active' LIMIT 1
    `).get(...liveWorktreeIds);
    if (activeRun) return { blockingRunId: activeRun.id };
    const lease = db.prepare(`
      SELECT worktree_id FROM write_leases WHERE worktree_id IN (${livePlaceholders}) LIMIT 1
    `).get(...liveWorktreeIds);
    if (lease) return { blockingWorktreeId: lease.worktree_id };
    const assignment = db.prepare(`
      SELECT id, status, worktree_id FROM assignments
      WHERE (project_id = ? OR worktree_id IN (${livePlaceholders}))
        AND status IN ('pending', 'accepted', 'active')
    `).all(projectId, ...liveWorktreeIds)
      .find((row) => !frozenWorktreeIds.has(row.worktree_id) && !pendingIds.has(row.id));
    if (assignment) return { blockingAssignmentId: assignment.id, assignmentStatus: assignment.status };
  }
  if (oldRepositoryIdentity) {
    const lock = db.prepare(
      'SELECT lock_id FROM repository_locks WHERE repository_identity = ? AND expires_at > ? LIMIT 1',
    ).get(oldRepositoryIdentity, Date.now());
    if (lock) return { blockingLockId: lock.lock_id };
    const reservation = db.prepare(
      'SELECT command_id FROM workspace_lifecycle_reservations WHERE repository_identity = ? LIMIT 1',
    ).get(oldRepositoryIdentity);
    if (reservation) return { blockingCommandId: reservation.command_id };
  }
  return null;
}

export function confirmProjectLocation(db, request) {
  const { commandId, projectId, observation, grantId } = request;
  const frozenRequest = {
    commandId,
    projectId,
    canonicalPath: observation.canonicalPath,
    repositoryIdentity: observation.repositoryIdentity,
    worktreeIdentity: observation.worktreeIdentity,
    ...(grantId ? { grantId } : {}),
    ...(request.cancelPendingDigest ? { cancelPendingDigest: request.cancelPendingDigest } : {}),
  };
  const begun = beginCommand(db, {
    commandId,
    kind: 'project.confirm-location',
    request: frozenRequest,
  });
  if (begun.command.state === 'committed' || begun.command.state === 'failed') {
    return parseCommandResponse(begun.command);
  }

  return withImmediateTransaction(db, () => {
    const command = readCommand(db, commandId);
    if (command.state === 'committed' || command.state === 'failed') {
      return parseCommandResponse(command);
    }
    const project = readProjectContext(db, projectId);
    if (!project) {
      return failCommand(db, commandId, { ok: false, code: 'PROJECT_NOT_FOUND' });
    }
    // The user re-selected a folder through the system picker; rebinding is
    // only sanctioned for the exact same path. A different path keeps the
    // original project untouched.
    if (project.canonical_path !== observation.canonicalPath) {
      return failCommand(db, commandId, {
        ok: false,
        code: 'PROJECT_LOCATION_CHANGED',
        projectId,
      });
    }
    const oldRepositoryIdentity = project.worktree_repository_identity || null;
    const oldWorktreeIdentity = project.identity_fingerprint || null;
    const siblings = oldRepositoryIdentity
      ? db.prepare('SELECT id FROM worktrees WHERE repository_identity = ?').all(oldRepositoryIdentity)
      : [];
    const scopeWorktreeIds = siblings.length
      ? siblings.map((row) => row.id)
      : [project.worktree_id];

    // An in-flight work chain must never have the ground pulled out from
    // under it: its snapshots would no longer reconcile with the rebound
    // identities and the run could never finish. The user has to end or
    // take over first, in the workbench.
    // An invitation bound to the old location cannot be accepted or reissued
    // after the location changes. Only never-accepted invitations to this
    // project's primary folder are eligible for explicit retirement.
    const changed = oldWorktreeIdentity !== observation.worktreeIdentity
      || oldRepositoryIdentity !== observation.repositoryIdentity;
    const invitations = changed ? db.prepare(`
      SELECT a.id, a.revision, g.id AS grantId, g.state FROM assignments a
      LEFT JOIN dispatch_grants g ON g.assignment_id = a.id
      WHERE a.project_id = ? AND a.worktree_id = ? AND a.status = 'pending'
        AND a.session_id IS NULL AND a.accepted_grant_id IS NULL AND a.accepted_at IS NULL
      ORDER BY a.id, g.id
    `).all(projectId, project.worktree_id) : [];
    const pendingIds = new Set(invitations.map((item) => item.id));
    if (invitations.some((item) => !item.grantId || item.state === 'accepted')) pendingIds.clear();
    const conflict = readRebindConflict(db, projectId, scopeWorktreeIds, oldRepositoryIdentity, pendingIds);
    if (conflict) {
      return failCommand(db, commandId, {
        ok: false,
        code: 'PROJECT_LOCATION_CONFIRMATION_BUSY',
        projectId,
        ...conflict,
      });
    }

    let cancelledInvitations = 0;
    if (pendingIds.size) {
      const pendingDigest = requestDigest({
        projectId, oldWorktreeIdentity, oldRepositoryIdentity, invitations,
        worktreeIdentity: observation.worktreeIdentity, repositoryIdentity: observation.repositoryIdentity,
      });
      if (pendingDigest !== request.cancelPendingDigest) {
        return failCommand(db, commandId, {
          ok: false, code: 'PROJECT_LOCATION_PENDING_INVITATIONS', projectId,
          pendingCount: pendingIds.size, pendingDigest,
        });
      }
      cancelledInvitations = cancelPendingInvitations(db, projectId, project.worktree_id);
      if (cancelledInvitations !== pendingIds.size) throw new Error('Pending invitation set changed.');
    } else if (request.cancelPendingDigest !== undefined) {
      return failCommand(db, commandId, { ok: false, code: 'PROJECT_LOCATION_CONFIRMATION_STALE', projectId });
    }
    const hasChanges = observation.after.hasChanges ? 1 : 0;
    const folderProject = observation.repositoryIdentity.startsWith('folder:');
    const status = project.stage === 'paused'
      ? 'paused'
      : (!folderProject && (observation.coherence !== 'coherent' || hasChanges) ? 'attention' : 'ready');
    const statusReason = project.stage === 'paused'
      ? 'user_paused'
      : (folderProject
        ? 'folder_ready'
        : (observation.coherence !== 'coherent'
          ? 'status_check_incomplete'
          : (hasChanges ? 'preexisting_changes' : 'ready_to_start')));
    const timestamp = now();
    db.prepare(`
      INSERT INTO project_observations (
        id, project_id, head, branch, index_fingerprint, worktree_fingerprint,
        has_changes, coherence, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `project_observation_${commandId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      projectId,
      observation.after.head ?? null,
      observation.after.branch ?? null,
      observation.after.indexFingerprint ?? null,
      observation.after.worktreeFingerprint ?? null,
      hasChanges,
      observation.coherence ?? 'unknown',
      observation.observedAt,
    );

    // Every worktree row that shares this repository's identity belongs to the
    // same physical code family (spaces, delivery sources): rebind them all,
    // each to its own current recomputed fingerprint, so no row keeps a
    // stale legacy identity the next probe can never match again.
    const reboundWorktreeIds = [];
    for (const worktreeId of scopeWorktreeIds) {
      let identityFingerprint = observation.worktreeIdentity;
      if (worktreeId !== project.worktree_id) {
        const sibling = db.prepare('SELECT canonical_path FROM worktrees WHERE id = ?').get(worktreeId);
        try {
          identityFingerprint = sibling && statIdentityPair(sibling.canonical_path).current;
        } catch {
          continue; // Gone or unreadable: the row keeps its old identity.
        }
      }
      db.prepare(`
        UPDATE worktrees SET repository_identity = ?, identity_fingerprint = ?
        WHERE id = ?
      `).run(observation.repositoryIdentity, identityFingerprint, worktreeId);
      reboundWorktreeIds.push(worktreeId);
    }

    // Retire the old keys instead of orphaning them: locks and lifecycle
    // reservations addressed by the legacy repository identity are moved onto
    // the new one. Expired collisions are deleted outright.
    if (oldRepositoryIdentity && oldRepositoryIdentity !== observation.repositoryIdentity) {
      try {
        db.prepare('UPDATE repository_locks SET repository_identity = ? WHERE repository_identity = ?')
          .run(observation.repositoryIdentity, oldRepositoryIdentity);
      } catch {
        db.prepare('DELETE FROM repository_locks WHERE repository_identity = ? AND expires_at <= ?')
          .run(oldRepositoryIdentity, Date.now());
      }
      try {
        db.prepare('UPDATE workspace_lifecycle_reservations SET repository_identity = ? WHERE repository_identity = ?')
          .run(observation.repositoryIdentity, oldRepositoryIdentity);
      } catch {
        // A live colliding reservation stays: dropping it would un-fence an
        // operation that is still executing.
      }
    }

    // Historical evidence follows the rebind so finished runs, projects and
    // snapshots keep reconciling against the same identity domain.
    if (oldRepositoryIdentity) {
      db.prepare('UPDATE snapshots SET repository_identity = ? WHERE repository_identity = ?')
        .run(observation.repositoryIdentity, oldRepositoryIdentity);
      db.prepare('UPDATE projects SET repository_identity = ? WHERE repository_identity = ?')
        .run(observation.repositoryIdentity, oldRepositoryIdentity);
    }
    if (oldWorktreeIdentity && oldWorktreeIdentity !== observation.worktreeIdentity) {
      db.prepare('UPDATE snapshots SET worktree_identity = ? WHERE worktree_identity = ?')
        .run(observation.worktreeIdentity, oldWorktreeIdentity);
    }

    db.prepare(`
      UPDATE projects
      SET repository_identity = ?, status = ?, status_reason = ?,
          last_observed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      observation.repositoryIdentity, status, statusReason,
      observation.observedAt, timestamp, projectId,
    );
    const response = {
      ok: true,
      commandId,
      projectId,
      name: project.name,
      status,
      statusReason,
      observedAt: observation.observedAt,
      locationConfirmed: true,
      cancelledInvitations,
      reboundWorktreeIds,
      git: {
        head: observation.after.head ?? null,
        branch: observation.after.branch ?? null,
        available: !folderProject,
        hasChanges: folderProject ? null : Boolean(observation.after.hasChanges),
        coherence: observation.coherence ?? 'unknown',
      },
    };
    db.prepare(`
      UPDATE commands SET state = 'committed', response_json = ?, updated_at = ?
      WHERE id = ? AND state = 'received'
    `).run(canonicalJson(response), timestamp, commandId);
    return response;
  });
}

export function readDashboard(db, { archived = false } = {}) {
  const rows = db.prepare(`
    SELECT projects.id, projects.name, projects.stage, projects.avatar_path,
           projects.archived_at, projects.archive_revision,
           projects.last_observed_at, observations.has_changes,
           observations.coherence,
           worktrees.canonical_path, worktrees.repository_identity,
           runs.id AS active_run_id, runs.agent_claim, runs.goal,
           runs.health AS run_health, runs.last_heartbeat_at,
           runs.revision AS run_revision, runs.lease_generation,
           runs.created_at AS run_started_at,
           last_runs.id AS last_run_id,
           last_runs.agent_claim AS last_agent_claim,
           last_runs.goal AS last_goal,
           last_runs.lifecycle AS last_outcome,
           last_runs.finished_at,
           receipts.summary AS last_summary,
           receipts.next_step AS last_next_step
    FROM projects
    JOIN worktrees ON worktrees.id = projects.worktree_id
    LEFT JOIN project_observations AS observations
      ON observations.id = (
        SELECT id FROM project_observations
        WHERE project_id = projects.id
        ORDER BY observed_at DESC, id DESC LIMIT 1
      )
    LEFT JOIN runs ON runs.worktree_id = worktrees.id AND runs.lifecycle = 'active'
    LEFT JOIN runs AS last_runs ON last_runs.id = (
      SELECT id FROM runs AS history
      WHERE history.worktree_id = worktrees.id
        AND history.lifecycle IN ('completed', 'blocked', 'abandoned')
      ORDER BY history.finished_at DESC, history.id DESC LIMIT 1
    )
    LEFT JOIN handoff_receipts AS receipts ON receipts.run_id = last_runs.id
    WHERE projects.removed_at IS NULL
      AND projects.archived_at IS ${archived === true ? 'NOT NULL' : 'NULL'}
    ORDER BY
      CASE
        WHEN worktrees.repository_identity NOT LIKE 'folder:%'
          AND (observations.coherence != 'coherent' OR observations.has_changes = 1) THEN 0
        WHEN runs.id IS NOT NULL THEN 1
        WHEN projects.stage != 'paused' THEN 2 ELSE 3
      END,
      projects.updated_at DESC
  `).all();
  const activeAssignmentQuery = db.prepare(`
    SELECT * FROM assignments
    WHERE project_id = ? AND status IN ('pending', 'accepted', 'active')
    ORDER BY updated_at DESC, id DESC LIMIT 1
  `);
  const lastProgressQuery = db.prepare(`
    SELECT status, note, revision, created_at FROM progress_events
    WHERE assignment_id = ? ORDER BY revision DESC, id DESC LIMIT 1
  `);
  const latestHandoffQuery = db.prepare(`
    SELECT id, summary, next_session_focus, body_markdown, created_at
    FROM handoffs
    WHERE project_id = ?
    ORDER BY created_at DESC, sequence DESC, id DESC
    LIMIT 1
  `);
  const activeRelayQuery = db.prepare(`
    SELECT id, session_id, revision, next_session_focus,
           summary, expires_at, created_at
    FROM relays
    WHERE session_id = ? AND state = 'active' AND expires_at > ?
    ORDER BY created_at DESC, sequence DESC, id DESC
    LIMIT 1
  `);
  const nowAt = Date.now();
  return rows.map((row) => {
    const folderProject = row.repository_identity.startsWith('folder:');
    const assignment = activeAssignmentQuery.get(row.id) ?? null;
    const lastProgress = assignment ? lastProgressQuery.get(assignment.id) ?? null : null;
    const latestHandoff = latestHandoffQuery.get(row.id) ?? null;
    const activeRelay = assignment?.session_id
      ? activeRelayQuery.get(assignment.session_id, nowAt) ?? null
      : null;
    const isWaiting = assignment?.status === 'accepted' && !row.active_run_id;
    const isWorking = Boolean(row.active_run_id || assignment?.status === 'active');
    const isRelayWaiting = Boolean(isWorking && activeRelay);
    const lastWork = row.last_run_id ? {
      runId: row.last_run_id,
      agentClaim: row.last_agent_claim,
      goal: row.last_goal,
      outcome: row.last_outcome,
      summary: row.last_summary,
      nextStep: row.last_next_step,
      finishedAt: row.finished_at,
    } : null;
    return {
      id: row.id,
      name: row.name,
      stage: row.stage,
      avatarPath: row.avatar_path || null,
      archivedAt: row.archived_at ?? null,
      archiveRevision: row.archive_revision,
      status: isWorking
        ? 'active'
        : (row.stage === 'paused'
          ? 'paused'
          : (!folderProject && (row.coherence !== 'coherent' || row.has_changes) ? 'attention' : 'ready')),
      statusReason: isWorking
        ? (isRelayWaiting
          ? 'relay_waiting'
          : 'active_work')
        : (isWaiting
          ? 'agent_waiting'
          : (assignment?.status === 'pending'
          ? 'assignment_waiting'
          : (folderProject ? 'folder_ready' : (row.coherence !== 'coherent'
            ? 'status_check_incomplete'
            : (row.has_changes ? 'preexisting_changes' : 'ready_to_start'))))),
      lastObservedAt: row.last_observed_at,
      path: row.canonical_path,
      git: {
        available: !folderProject,
        hasChanges: folderProject ? null : Boolean(row.has_changes),
        coherence: row.coherence ?? 'unknown',
      },
      lastHandoffManual: latestHandoff ? {
        id: latestHandoff.id,
        summary: latestHandoff.summary,
        nextSessionFocus: latestHandoff.next_session_focus,
        markdown: latestHandoff.body_markdown,
        createdAt: latestHandoff.created_at,
      } : null,
      pendingAssignment: assignment?.status === 'pending' ? {
        id: assignment.id,
        agent: assignment.agent_id,
        task: assignment.task_id,
        mode: (() => {
          try {
            return JSON.parse(assignment.scope_json).mode ?? null;
          } catch {
            return null;
          }
        })(),
        expiresAt: db.prepare(`
          SELECT expires_at FROM dispatch_grants
          WHERE assignment_id = ? AND state = 'active'
          ORDER BY created_at DESC, id DESC LIMIT 1
        `).get(assignment.id)?.expires_at ?? null,
      } : null,
      waitingAgent: isWaiting ? {
        assignmentId: assignment.id,
        sessionId: assignment.session_id,
        agent: assignment.agent_id,
        task: assignment.task_id,
        revision: assignment.revision,
        acceptedAt: assignment.accepted_at,
      } : null,
      activeWork: isWorking && assignment ? {
        assignmentId: assignment.id,
        sessionId: assignment.session_id,
        agent: assignment.agent_id,
        task: assignment.task_id,
        revision: assignment.revision,
        lastActivityAt: assignment.last_heartbeat_at ?? assignment.accepted_at,
        lastProgress: lastProgress ? {
          status: lastProgress.status,
          note: lastProgress.note,
          revision: lastProgress.revision,
          createdAt: lastProgress.created_at,
        } : null,
      } : null,
      activeRun: row.active_run_id ? {
        id: row.active_run_id,
        agentClaim: row.agent_claim,
        goal: row.goal,
        health: row.run_health,
        lastActivityAt: row.last_heartbeat_at,
        revision: row.run_revision,
        leaseGeneration: row.lease_generation,
        startedAt: row.run_started_at,
      } : null,
      activeRelay: activeRelay ? {
        relayId: activeRelay.id,
        sessionId: activeRelay.session_id,
        revision: activeRelay.revision,
        nextSessionFocus: activeRelay.next_session_focus,
        summary: activeRelay.summary,
        expiresAt: activeRelay.expires_at,
        createdAt: activeRelay.created_at,
      } : null,
      lastHandoff: lastWork,
      lastWork,
    };
  });
}

export function updateProject(db, request, { avatarStorageRoot } = {}) {
  const { commandId, projectId, name, avatarPath } = request;
  if (!commandId || typeof commandId !== 'string') {
    return { ok: false, code: 'INVALID_REQUEST', message: '缺少 commandId。' };
  }

  const trimmedName = typeof name === 'string' ? name.trim() : name;
  const normalizedAvatarPath = avatarPath === null ? '' : avatarPath;
  const frozenRequest = {
    commandId,
    projectId,
    ...(name !== undefined ? { name: trimmedName } : {}),
    ...(avatarPath !== undefined ? { avatarPath: normalizedAvatarPath } : {}),
  };

  const begun = beginCommand(db, {
    commandId,
    kind: 'project.update',
    request: frozenRequest,
  });
  if (begun.command.state === 'committed' || begun.command.state === 'failed') {
    return parseCommandResponse(begun.command);
  }

  const project = readProjectContext(db, projectId);
  if (!project) {
    return failCommand(db, commandId, { ok: false, code: 'PROJECT_NOT_FOUND', projectId });
  }

  if (name !== undefined) {
    if (typeof name !== 'string' || trimmedName.length === 0) {
      return failCommand(db, commandId, {
        ok: false,
        code: 'PROJECT_NAME_REQUIRED',
        message: '项目显示名称不能为空。',
      });
    }
  }

  let validatedAvatarPath = project.avatar_path || '';
  if (avatarPath !== undefined) {
    if (avatarPath === null || avatarPath === '') {
      validatedAvatarPath = '';
    } else if (typeof avatarPath !== 'string') {
      return failCommand(db, commandId, {
        ok: false,
        code: 'INVALID_IMAGE_PATH',
        message: '头像路径格式不正确。',
      });
    } else {
      let storageRoot = avatarStorageRoot;
      if (!storageRoot && db) {
        try {
          const mainFile = db.prepare('PRAGMA database_list').all().find((d) => d.name === 'main')?.file;
          if (mainFile) {
            storageRoot = path.join(path.dirname(mainFile), 'project-avatars');
          }
        } catch {
          // ignore
        }
      }
      try {
        const resolved = resolveProjectAvatar({
          storageRoot,
          projectId,
          avatarPath,
        });
        validatedAvatarPath = resolved.avatarPath;
      } catch (err) {
        return failCommand(db, commandId, {
          ok: false,
          code: err.code || 'INVALID_IMAGE_PATH',
          message: err.message,
        });
      }
    }
  }

  return withImmediateTransaction(db, () => {
    const command = readCommand(db, commandId);
    if (command.state === 'committed' || command.state === 'failed') {
      return parseCommandResponse(command);
    }

    const timestamp = now();
    const updatedName = name !== undefined ? trimmedName : project.name;
    db.prepare(`
      UPDATE projects
      SET name = ?, avatar_path = ?, updated_at = ?
      WHERE id = ?
    `).run(updatedName, validatedAvatarPath, timestamp, projectId);

    const updated = readProjectContext(db, projectId);
    const response = {
      ok: true,
      commandId,
      projectId,
      name: updated.name,
      avatarPath: updated.avatar_path || null,
      project: {
        id: updated.id,
        name: updated.name,
        avatarPath: updated.avatar_path || null,
      },
      updatedAt: timestamp,
    };

    db.prepare(`
      UPDATE commands SET state = 'committed', response_json = ?, updated_at = ?
      WHERE id = ? AND state = 'received'
    `).run(canonicalJson(response), timestamp, commandId);

    return response;
  });
}
