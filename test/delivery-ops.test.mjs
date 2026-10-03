import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync, openSync, closeSync, ftruncateSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {

  inspectDelivery,
  normalizeRemoteIdentity,
  pushDelivery,
  readDeliveryLocation,
  saveDelivery,
  validateRemoteUrlSecurity,
  verifyDeliveryRemote,
  readCommitIdentity,
  parseConflictsFromMergeTree,
  parseStatusZ,
  validateDeliveryFiles,
} from '../src/git/delivery-ops.mjs';
import { createDeliveryCache, discardDeliveryCache } from '../src/core/delivery-cache.mjs';
import { remoteAuthArguments } from '../src/git/remote-auth.mjs';

// Fixture git must observe the same config contract as the product
// (safeGitEnvironment strips system/global git config): a runner whose
// ambient autocrlf smudges checkouts would otherwise leave phantom
// modifications that only the product's no-config git can see.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';

// POSIX 的系统临时目录（/tmp、/var）本身是符号链接；产品路径授权按契约拒绝
// 穿越链接的路径，夹具必须建立在真实路径下，否则授权在业务断言前就失败。
function fixtureTempRoot() {
  return process.platform === 'win32' ? os.tmpdir() : realpathSync(os.tmpdir());
}

test('rename scope requires both old and new paths; owned caches cannot delete other directories', async (t) => {
  const changes = parseStatusZ('R  new.txt\0old.txt\0');
  assert.throws(() => validateDeliveryFiles(['new.txt'], changes, os.tmpdir()), { code: 'INVALID_DELIVERY_FILES' });
  assert.deepEqual(validateDeliveryFiles(['old.txt','new.txt'], changes, os.tmpdir()), ['old.txt','new.txt']);
  const cache = createDeliveryCache();
  t.after(() => discardDeliveryCache(cache));
  assert.equal(discardDeliveryCache({ ...cache, cachePath: os.tmpdir() }), false);
  assert.equal(discardDeliveryCache({ ...cache, cacheOwner: 'wrong-owner' }), false);
  assert.equal(existsSync(cache.cachePath), true);
  assert.equal(discardDeliveryCache(cache), true);
  assert.deepEqual(await remoteAuthArguments(['status'], 'win32'), []);
  assert.deepEqual(await remoteAuthArguments(['push'], 'linux'), []);
  assert.notEqual(normalizeRemoteIdentity('ssh://git@example.com/Team/Repo.git'),
    normalizeRemoteIdentity('ssh://git@example.com/team/repo.git'));
});

function gitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let deliveryFixtureSeed;
after(() => {
  if (deliveryFixtureSeed) rmSync(deliveryFixtureSeed.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function createDeliveryFixtureSeed() {
  const root = mkdtempSync(path.join(fixtureTempRoot(), 'ugk-deliv-seed-'));
  const remoteGit = path.join(root, 'remote.git');
  const targetPath = path.join(root, 'target');
  const sourcePath = path.join(root, 'source');

  // 1. Bare remote
  gitSync(root, ['init', '--bare', remoteGit]);
  gitSync(remoteGit, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

  // 2. Target repo (main)
  gitSync(root, ['init', '-b', 'main', targetPath]);
  gitSync(targetPath, ['config', 'user.name', 'Target Tester']);
  gitSync(targetPath, ['config', 'user.email', 'target@test.invalid']);
  writeFileSync(path.join(targetPath, 'README.md'), '# Main Repo\nInitial line\n');
  gitSync(targetPath, ['add', 'README.md']);
  gitSync(targetPath, ['commit', '-m', 'Initial commit']);
  gitSync(targetPath, ['remote', 'add', 'origin', remoteGit]);
  gitSync(targetPath, ['push', '-u', 'origin', 'main']);

  // 3. Source repo (clone)
  gitSync(root, ['clone', '--no-hardlinks', '-b', 'main', remoteGit, sourcePath]);
  gitSync(sourcePath, ['config', 'user.name', 'Source Tester']);
  gitSync(sourcePath, ['config', 'user.email', 'source@test.invalid']);
  gitSync(sourcePath, ['checkout', '-b', 'feature/task-1']);

  return { root, remoteGit, targetPath, sourcePath };
}

function createDeliveryFixture(t, parent = fixtureTempRoot()) {
  const root = mkdtempSync(path.join(parent, 'ugk-deliv-test-'));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore Windows file lock cleanup race
    }
  });
  deliveryFixtureSeed ??= createDeliveryFixtureSeed();
  const remoteGit = path.join(root, 'remote.git');
  const targetPath = path.join(root, 'target');
  const sourcePath = path.join(root, 'source');
  // Copy independent repositories, without hardlinks or shared object stores.
  // Cases still perform every product operation against their own directories;
  // linked worktrees, unsafe configuration and crash state are created there.
  cpSync(deliveryFixtureSeed.remoteGit, remoteGit, { recursive: true });
  cpSync(deliveryFixtureSeed.targetPath, targetPath, { recursive: true });
  cpSync(deliveryFixtureSeed.sourcePath, sourcePath, { recursive: true });
  gitSync(targetPath, ['remote', 'set-url', 'origin', remoteGit]);
  gitSync(sourcePath, ['remote', 'set-url', 'origin', remoteGit]);
  return { root, remoteGit, targetPath, sourcePath };
}

test('selected index-only differences reuse the existing commit instead of making an empty commit', async (t) => {
  const f = createDeliveryFixture(t);
  writeFileSync(path.join(f.sourcePath,'feature.txt'),'feature\n');
  gitSync(f.sourcePath,['add','feature.txt']); gitSync(f.sourcePath,['commit','-m','feature']);
  const head = gitSync(f.sourcePath,['rev-parse','HEAD']);
  const original = readFileSync(path.join(f.sourcePath,'README.md'));
  writeFileSync(path.join(f.sourcePath,'README.md'),'staged-only\n');
  gitSync(f.sourcePath,['add','README.md']);
  writeFileSync(path.join(f.sourcePath,'README.md'),original);
  const inspection = await inspectDelivery({ ...f, files:['README.md'] });
  t.after(() => discardDeliveryCache(inspection));
  const result = await saveDelivery({sourcePath:f.sourcePath,inspection,commandId:'index-only',summary:'保存现有成果',authorizedRoots: [f.root]});
  assert.equal(result.sourceCommit,head);
  assert.equal(gitSync(f.sourcePath,['status','--porcelain']),'');
});

function snapshotRepo(dirPath) {
  const head = gitSync(dirPath, ['rev-parse', 'HEAD']);
  const index = gitSync(dirPath, ['ls-files', '--stage']);
  const status = gitSync(dirPath, ['status', '--porcelain=v1']);
  return { head, index, status };
}

test('inspection candidates ingest the exact guarded working-tree bytes', async (t) => {
  const f = createDeliveryFixture(t);
  const featureBytes = 'feature\r\nwith cRLF and ünïcode\n';
  // Kept uncommitted so validateDeliveryFiles accepts it as a working change.
  writeFileSync(path.join(f.sourcePath, 'feature.txt'), featureBytes);

  const inspection = await inspectDelivery({ ...f, files: ['feature.txt'] });
  t.after(() => discardDeliveryCache(inspection));
  assert.equal(inspection.files.length, 1);

  // The candidate tree must contain a blob byte-identical to the guarded read
  // (hash-object --stdin), not a re-read of the path by git itself.
  const treeLines = gitSync(inspection.cachePath, ['ls-tree', inspection.candidateTree]).split(/\r?\n/);
  const featureLine = treeLines.find((line) => /\tfeature\.txt$/.test(line));
  assert.ok(featureLine, 'candidate tree must contain feature.txt');
  const blobSha = featureLine.split(/\s+/)[2];
  const stored = execFileSync('git', ['cat-file', 'blob', blobSha], {
    cwd: inspection.cachePath,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(stored, featureBytes);
});

test('remote identity normalizes https and ssh to same repo, and handles local paths', () => {
  const httpsIdentity = normalizeRemoteIdentity('https://github.com/my-org/My-Repo.git');
  const sshIdentity = normalizeRemoteIdentity('git@github.com:my-org/My-Repo.git');
  const sshUriIdentity = normalizeRemoteIdentity('ssh://git@github.com:22/my-org/my-repo.git');
  assert.equal(httpsIdentity, 'github.com/my-org/my-repo');
  assert.equal(sshIdentity, 'github.com/my-org/my-repo');
  assert.equal(sshUriIdentity, 'github.com/my-org/my-repo');

  // Local / file paths
  const local1 = normalizeRemoteIdentity('file:///C:/test/repo.git');
  const local2 = normalizeRemoteIdentity('C:\\test\\repo.git');
  if (process.platform === 'win32') {
    assert.equal(local1, local2);
    assert.notEqual(local1, normalizeRemoteIdentity('C:\\test\\repo'));
  }

  // Reject credentials in URLs
  assert.throws(() => validateRemoteUrlSecurity('https://token:secret@github.com/org/repo.git'), {
    code: 'CREDENTIALS_IN_REMOTE_URL',
  });
  assert.throws(() => validateRemoteUrlSecurity('https://mytoken@github.com/org/repo.git'), {
    code: 'CREDENTIALS_IN_REMOTE_URL',
  });
  assert.throws(() => validateRemoteUrlSecurity('ssh://git:password@github.com/org/repo.git'), {
    code: 'CREDENTIALS_IN_REMOTE_URL',
  });
  assert.throws(() => validateRemoteUrlSecurity('ext::sh -c "echo evil"'), {
    code: 'UNSAFE_REMOTE_URL',
  });
});

test('structured conflict paths exclude explanatory text and preserve whitespace', () => {
  const hash = 'a'.repeat(40);
  assert.deepEqual(parseConflictsFromMergeTree(`${hash}\0` + `100644 ${hash} 1\t file.txt \0` +
    `100644 ${hash} 2\t file.txt \0\0` + '1\0 file.txt \0CONFLICT (modify/delete)\0Deleted in another branch.\0'), [' file.txt ']);
  for (const url of ['ftp://host/repo','gopher://host/repo','ext::whoami','--upload-pack=evil']) {
    assert.throws(() => validateRemoteUrlSecurity(url), { code: 'UNSAFE_REMOTE_URL' });
  }
});

test('author fallback reads only explicit identity keys without global includes', async (t) => {
  const root = mkdtempSync(path.join(fixtureTempRoot(), 'ugk-deliv-author-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  gitSync(root, ['init', '-b', 'main']);
  const globalConfigPath = path.join(root,'test-global-config');
  writeFileSync(globalConfigPath,'[user]\nname = Global Test\nemail = global@test.invalid\n[include]\npath = missing-include\n');
  const identity = await readCommitIdentity(root,{globalConfigPath});
  assert.equal(identity.GIT_COMMITTER_NAME,'Global Test');
  assert.equal(identity.GIT_AUTHOR_EMAIL,'global@test.invalid');
});

test('linked worktree and cross-volume save recover index after commit without changing unrelated staging', async (t) => {
  const alternateParent = path.join(process.cwd(),'.antigravity-help-me','fixtures');
  mkdirSync(alternateParent,{recursive:true});
  const { root, targetPath } = createDeliveryFixture(t,alternateParent);
  const sourcePath = path.join(root,'linked');
  gitSync(targetPath,['worktree','list','--porcelain']);
  assert.equal(gitSync(targetPath,['status','--short']),'');
  gitSync(targetPath,['worktree','add','-b','feature/linked',sourcePath,'HEAD']);
  writeFileSync(path.join(sourcePath,'feature.txt'),'feature\r\n');
  writeFileSync(path.join(sourcePath,'unrelated.txt'),'keep staged\n');
  gitSync(sourcePath,['add','unrelated.txt']);
  const inspection = await inspectDelivery({sourcePath,targetPath,files:['feature.txt']});
  t.after(()=>discardDeliveryCache(inspection));
  const request = {sourcePath,inspection,commandId:'cross-drive-crash',summary:'保存选中文件',authorizedRoots: [root] };
  await assert.rejects(saveDelivery({...request,afterRefUpdate:()=>{throw new Error('simulated crash after ref update');}}),error=>error.localSaved===true);
  const saved = gitSync(sourcePath,['rev-parse','HEAD']);
  const recovered = await saveDelivery(request);
  assert.equal(recovered.sourceCommit,saved);
  assert.equal(gitSync(sourcePath,['diff','--cached','--name-only']),'unrelated.txt');
  assert.equal(gitSync(sourcePath,['status','--porcelain','--','feature.txt']),'');
});

for (const recoveryMode of ['same command', 'new preflight command']) test(`a killed delivery process resumes its owned index lock with ${recoveryMode} while preserving unrelated staging`, { timeout: 60000 }, async (t) => {
  const { root, sourcePath, targetPath } = createDeliveryFixture(t);
  writeFileSync(path.join(sourcePath, 'feature.txt'), 'feature\n');
  writeFileSync(path.join(sourcePath, 'unrelated.txt'), 'keep staged\n');
  gitSync(sourcePath, ['add', 'unrelated.txt']);
  const inspection = await inspectDelivery({ sourcePath, targetPath, files: ['feature.txt'] });
  t.after(() => discardDeliveryCache(inspection));
  const request = { sourcePath, inspection, commandId: 'real-process-kill', summary: '保存选中文件', authorizedRoots: [root] };
  const script = `
    import { readFileSync } from 'node:fs';
    const { saveDelivery } = await import(process.argv[1]);
    const request = JSON.parse(readFileSync(0, 'utf8'));
    await saveDelivery({ ...request, afterRefUpdate: async () => {
      process.send({ ready: true });
      await new Promise(resolve => process.on('message', resolve));
    }});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script,
    new URL('../src/git/delivery-ops.mjs', import.meta.url).href], {
    windowsHide: true, stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  const ready = once(child, 'message');
  child.stdin.end(JSON.stringify(request));
  const [message] = await Promise.race([ready, exited.then(() => { throw new Error(stderr || 'Worker exited before crash point'); })]);
  assert.deepEqual(message, { ready: true });
  const indexPath = path.resolve(sourcePath, gitSync(sourcePath, ['rev-parse', '--git-path', 'index']));
  const lockPath = `${indexPath}.lock`;
  const lockBytes = readFileSync(lockPath, 'utf8');
  const committedHead = gitSync(sourcePath, ['rev-parse', 'HEAD']);
  await assert.rejects(saveDelivery(request), { code: 'DELIVERY_INDEX_LOCKED' });
  child.kill('SIGKILL');
  await exited;
  assert.equal(readFileSync(lockPath, 'utf8'), lockBytes, 'process termination must leave the real lock');

  // PID reuse or an unknown Git lock never authorizes automatic removal.
  writeFileSync(lockPath, JSON.stringify({ ...JSON.parse(lockBytes), pid: process.pid }));
  await assert.rejects(saveDelivery(request), { code: 'DELIVERY_INDEX_LOCKED' });
  writeFileSync(lockPath, 'unowned Git lock');
  await assert.rejects(saveDelivery(request), { code: 'DELIVERY_INDEX_LOCKED' });
  assert.equal(readFileSync(lockPath, 'utf8'), 'unowned Git lock');
  writeFileSync(lockPath, lockBytes);
  const original = `${lockPath}.test-original`;
  renameSync(lockPath, original);
  writeFileSync(lockPath, lockBytes);
  await assert.rejects(saveDelivery(request), { code: 'DELIVERY_INDEX_LOCKED' });
  assert.equal(readFileSync(lockPath, 'utf8'), lockBytes, 'copied ownership text does not prove file identity');
  rmSync(lockPath);
  renameSync(original, lockPath);

  let retry = request;
  if (recoveryMode === 'new preflight command') {
    const refreshed = await inspectDelivery({ sourcePath, targetPath, files: ['feature.txt'] });
    t.after(() => discardDeliveryCache(refreshed));
    retry = { ...request, inspection: refreshed, commandId: 'new-command-after-expired-preflight' };
  }
  const recovered = await saveDelivery(retry);
  assert.equal(recovered.sourceCommit, committedHead);
  assert.equal(existsSync(lockPath), false);
  assert.equal(gitSync(sourcePath, ['diff', '--cached', '--name-only']), 'unrelated.txt');
  assert.equal(gitSync(sourcePath, ['status', '--porcelain', '--', 'feature.txt']), '');
});

test('readDeliveryLocation returns head, branch, changes and content fingerprint', async (t) => {
  const { sourcePath } = createDeliveryFixture(t);
  writeFileSync(path.join(sourcePath, 'file1.txt'), 'content 1\n');
  gitSync(sourcePath, ['add', 'file1.txt']);
  writeFileSync(path.join(sourcePath, 'file2.txt'), 'content 2\n');

  const loc = await readDeliveryLocation(sourcePath);
  assert.ok(loc.head);
  assert.equal(loc.branch, 'feature/task-1');
  assert.equal(loc.changes.length, 2);
  assert.ok(loc.remotes.some((r) => r.name === 'origin'));
  assert.match(loc.fingerprint, /^[0-9a-f]{64}$/);
});

test('源/目标HEAD/index/工作文件预检前后不变', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);

  // Add dirty working files in source
  writeFileSync(path.join(sourcePath, 'staged.txt'), 'staged\n');
  gitSync(sourcePath, ['add', 'staged.txt']);
  writeFileSync(path.join(sourcePath, 'unstaged.txt'), 'unstaged\n');

  const sourceBefore = snapshotRepo(sourcePath);
  const targetBefore = snapshotRepo(targetPath);

  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['unstaged.txt'],
    targetBranch: 'main',
  });

  const sourceAfter = snapshotRepo(sourcePath);
  const targetAfter = snapshotRepo(targetPath);

  assert.deepEqual(sourceBefore, sourceAfter, 'Source HEAD, index, and worktree must be unchanged');
  assert.deepEqual(targetBefore, targetAfter, 'Target HEAD, index, and worktree must be unchanged');
  assert.ok(inspection.cachePath);
});

test('clean旧分支非ff但无冲突', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);

  // Target main advances with an independent file
  writeFileSync(path.join(targetPath, 'main_update.txt'), 'main update\n');
  gitSync(targetPath, ['add', 'main_update.txt']);
  gitSync(targetPath, ['commit', '-m', 'Main update']);
  gitSync(targetPath, ['push', 'origin', 'main']);

  // Source feature branch modifies a different file
  writeFileSync(path.join(sourcePath, 'feature_file.txt'), 'feature content\n');
  gitSync(sourcePath, ['add', 'feature_file.txt']);
  gitSync(sourcePath, ['commit', '-m', 'Feature commit']);

  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: [],
    targetBranch: 'main',
  });

  assert.equal(inspection.relation, 'clean');
  assert.equal(inspection.fastForward, false);
  assert.deepEqual(inspection.conflicts, []);
});

test('真实冲突', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);

  // Target main modifies README.md
  writeFileSync(path.join(targetPath, 'README.md'), '# Main Repo\nConflict from main\n');
  gitSync(targetPath, ['commit', '-am', 'Main conflicting commit']);
  gitSync(targetPath, ['push', 'origin', 'main']);

  // Source modifies same file with different content
  writeFileSync(path.join(sourcePath, 'README.md'), '# Main Repo\nConflict from feature\n');
  gitSync(sourcePath, ['commit', '-am', 'Feature conflicting commit']);

  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: [],
    targetBranch: 'main',
  });

  assert.equal(inspection.relation, 'conflict');
  assert.ok(inspection.conflicts.includes('README.md'));
  assert.equal(inspection.fastForward, false);
});

test('未提交内容纳入冲突检查', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);

  // Target main modifies README.md
  writeFileSync(path.join(targetPath, 'README.md'), '# Main Repo\nTarget main edit\n');
  gitSync(targetPath, ['commit', '-am', 'Target main edit']);
  gitSync(targetPath, ['push', 'origin', 'main']);

  // Source modifies README.md in working directory WITHOUT committing
  writeFileSync(path.join(sourcePath, 'README.md'), '# Main Repo\nUncommitted source edit\n');

  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['README.md'],
    targetBranch: 'main',
  });

  assert.equal(inspection.relation, 'conflict');
  assert.ok(inspection.conflicts.includes('README.md'));

  // Ensure source repository itself still has uncommitted change and wasn't committed
  const status = gitSync(sourcePath, ['status', '--porcelain=v1']);
  assert.ok(status.includes('README.md'));
});

test('范围外staged/unstaged保留', async (t) => {
  const { root, sourcePath, targetPath } = createDeliveryFixture(t);

  // 3 files:
  // 1. selected.txt (in delivery files)
  // 2. staged_other.txt (staged, not in delivery files)
  // 3. unstaged_other.txt (unstaged, not in delivery files)
  writeFileSync(path.join(sourcePath, 'selected.txt'), 'selected content\n');
  writeFileSync(path.join(sourcePath, 'staged_other.txt'), 'staged other\n');
  gitSync(sourcePath, ['add', 'staged_other.txt']);
  writeFileSync(path.join(sourcePath, 'unstaged_other.txt'), 'unstaged other\n');

  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['selected.txt'],
    targetBranch: 'main',
  });

  const saved = await saveDelivery({
    sourcePath,
    inspection,
    commandId: 'cmd-scope-1',
    summary: 'Save selected file',
    authorizedRoots: [root],
  });

  assert.ok(saved.localSaved);
  assert.ok(saved.sourceCommit);

  const statusAfter = gitSync(sourcePath, ['status', '--porcelain=v1']);
  assert.ok(statusAfter.includes('A  staged_other.txt'), 'staged_other.txt must remain staged');
  assert.ok(statusAfter.includes('?? unstaged_other.txt'), 'unstaged_other.txt must remain untracked');
  assert.ok(!statusAfter.includes('selected.txt'), 'selected.txt must be committed cleanly');

  // Verify committed tree contains selected.txt but neither other file
  const treeFiles = gitSync(sourcePath, ['ls-tree', '--name-only', 'HEAD']).split(/\r?\n/);
  assert.ok(treeFiles.includes('selected.txt'));
  assert.ok(!treeFiles.includes('staged_other.txt'));
  assert.ok(!treeFiles.includes('unstaged_other.txt'));
});

test('提交后恢复幂等', async (t) => {
  const { root, sourcePath, targetPath } = createDeliveryFixture(t);

  writeFileSync(path.join(sourcePath, 'feature.txt'), 'feature content\n');
  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['feature.txt'],
    targetBranch: 'main',
  });

  const firstSave = await saveDelivery({
    sourcePath,
    inspection,
    commandId: 'cmd-idempotent-2',
    summary: 'Idempotent test',
    authorizedRoots: [root],
  });

  // Second save with same commandId
  const secondSave = await saveDelivery({
    sourcePath,
    inspection,
    commandId: 'cmd-idempotent-2',
    summary: 'Idempotent test',
    authorizedRoots: [root],
  });

  assert.equal(firstSave.sourceCommit, secondSave.sourceCommit);
  assert.equal(firstSave.localSaved, true);
  assert.equal(secondSave.localSaved, true);
});

test('main/detached拒绝', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);

  // Test source on main
  gitSync(sourcePath, ['checkout', 'main']);
  writeFileSync(path.join(sourcePath, 'temp.txt'), 'temp\n');
  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: ['temp.txt'], targetBranch: 'main' }),
    { code: 'SOURCE_BRANCH_MAIN' },
  );

  // Test source detached HEAD
  gitSync(sourcePath, ['checkout', '--detach']);
  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: ['temp.txt'], targetBranch: 'main' }),
    { code: 'SOURCE_BRANCH_DETACHED' },
  );
});

test('重复/已合入', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);

  // Feature branch has no net changes compared to main
  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: [],
    targetBranch: 'main',
  });

  assert.equal(inspection.relation, 'already_integrated');
  assert.deepEqual(inspection.conflicts, []);
});

test('源远端领先/分叉', async (t) => {
  const { root, remoteGit, sourcePath, targetPath } = createDeliveryFixture(t);

  // First push current feature branch to remote
  gitSync(sourcePath, ['push', '-u', 'origin', 'feature/task-1']);

  // Second clone pushes an extra commit to feature/task-1
  const secondClone = path.join(root, 'secondClone');
  gitSync(root, ['clone', '-b', 'feature/task-1', remoteGit, secondClone]);
  gitSync(secondClone, ['config', 'user.name', 'Second Tester']);
  gitSync(secondClone, ['config', 'user.email', 'second@test.invalid']);
  writeFileSync(path.join(secondClone, 'extra.txt'), 'remote extra\n');
  gitSync(secondClone, ['add', 'extra.txt']);
  gitSync(secondClone, ['commit', '-m', 'Remote extra commit']);
  gitSync(secondClone, ['push', 'origin', 'feature/task-1']);

  // Source has not pulled remote commit: remote is ahead
  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: [], targetBranch: 'main' }),
    { code: 'REMOTE_SOURCE_AHEAD' },
  );
});

test('敏感文件', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);

  writeFileSync(path.join(sourcePath, '.env'), 'SECRET=123\n');
  writeFileSync(path.join(sourcePath, 'id_rsa'), 'PRIVATE KEY\n');
  writeFileSync(path.join(sourcePath, 'server.key'), 'KEY\n');

  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: ['.env'], targetBranch: 'main' }),
    { code: 'SENSITIVE_FILE_REJECTED' },
  );
  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: ['id_rsa'], targetBranch: 'main' }),
    { code: 'SENSITIVE_FILE_REJECTED' },
  );
  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: ['server.key'], targetBranch: 'main' }),
    { code: 'SENSITIVE_FILE_REJECTED' },
  );
});

test('内容变但status相同', async (t) => {
  const { root, sourcePath, targetPath } = createDeliveryFixture(t);

  writeFileSync(path.join(sourcePath, 'work.txt'), 'initial version\n');
  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['work.txt'],
    targetBranch: 'main',
  });

  // Mutate file content while status remains modified
  writeFileSync(path.join(sourcePath, 'work.txt'), 'tampered version\n');

  await assert.rejects(
    () => saveDelivery({ sourcePath, inspection, commandId: 'cmd-tamper', summary: 'Tampered', authorizedRoots: [root] }),
    { code: 'SOURCE_CONTENT_CHANGED' },
  );
});

test('目标前进', async (t) => {
  const { root, sourcePath, targetPath } = createDeliveryFixture(t);

  writeFileSync(path.join(sourcePath, 'feature.txt'), 'feature\n');
  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['feature.txt'],
    targetBranch: 'main',
  });

  const saved = await saveDelivery({
    sourcePath,
    inspection,
    commandId: 'cmd-target-advance',
    summary: 'Target advance feature',
    authorizedRoots: [root],
  });

  await pushDelivery({
    sourcePath,
    inspection,
    sourceCommit: saved.sourceCommit,
  });

  // Target main pushes a new commit
  writeFileSync(path.join(targetPath, 'main_adv.txt'), 'advanced\n');
  gitSync(targetPath, ['add', 'main_adv.txt']);
  gitSync(targetPath, ['commit', '-m', 'Main advanced']);
  gitSync(targetPath, ['push', 'origin', 'main']);

  // verifyDeliveryRemote should detect that remote target HEAD has changed
  await assert.rejects(
    () => verifyDeliveryRemote({ sourcePath, inspection, sourceCommit: saved.sourceCommit }),
    { code: 'REMOTE_TARGET_CHANGED' },
  );
});

test('pushDelivery and verifyDeliveryRemote succeed and tolerate local main dirty changes', async (t) => {
  const { root, sourcePath, targetPath } = createDeliveryFixture(t);

  writeFileSync(path.join(sourcePath, 'delivery.txt'), 'delivery content\n');
  const inspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['delivery.txt'],
    targetBranch: 'main',
  });

  const saved = await saveDelivery({
    sourcePath,
    inspection,
    commandId: 'cmd-push-test',
    summary: 'Push test',
    authorizedRoots: [root],
  });

  const pushed = await pushDelivery({
    sourcePath,
    inspection,
    sourceCommit: saved.sourceCommit,
  });
  assert.equal(pushed.pushed, true);

  // Calling pushDelivery again reuses remote
  const pushedAgain = await pushDelivery({
    sourcePath,
    inspection,
    sourceCommit: saved.sourceCommit,
  });
  assert.equal(pushedAgain.pushed, true);

  // Remote verification succeeds
  const verified = await verifyDeliveryRemote({
    sourcePath,
    inspection,
    sourceCommit: saved.sourceCommit,
  });
  assert.equal(verified.ok, true);

  // Dirty uncommitted changes on target local main do NOT block delivery verification
  writeFileSync(path.join(targetPath, 'local_dirty.txt'), 'dirty on main\n');
  const verifiedWithDirtyMain = await verifyDeliveryRemote({
    sourcePath,
    inspection,
    sourceCommit: saved.sourceCommit,
  });
  assert.equal(verifiedWithDirtyMain.ok, true);
});

test('files parameter rejects invalid inputs, traversal, pathspec magic, and non-change paths', (t) => {
  const sourcePath = mkdtempSync(path.join(fixtureTempRoot(), 'ugk-delivery-files-'));
  t.after(() => rmSync(sourcePath, { recursive: true, force: true }));
  writeFileSync(path.join(sourcePath, 'valid.txt'), 'valid\n');
  const changes = [{ path: 'valid.txt' }];
  // Keep real filesystem resolution, without probing two Git repositories for
  // every rejected input. A positive control proves the change list is valid.
  assert.deepEqual(validateDeliveryFiles(['valid.txt'], changes, sourcePath), ['valid.txt']);
  for (const files of [
    ['../outside.txt'], ['*magic.txt'], ['nonexistent.txt'],
    [path.resolve(sourcePath, 'valid.txt')],
  ]) {
    assert.throws(() => validateDeliveryFiles(files, changes, sourcePath), { code: 'INVALID_DELIVERY_FILES' });
  }
});

test('inspectDelivery rejects invalid files through the real Git preflight', async (t) => {
  const { sourcePath, targetPath } = createDeliveryFixture(t);
  writeFileSync(path.join(sourcePath, 'valid.txt'), 'valid\n');
  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: ['../outside.txt'], targetBranch: 'main' }),
    { code: 'INVALID_DELIVERY_FILES' },
  );
});

test('unselected large files and target main >128MiB untracked files do not block delivery; selected oversize fails with details', async (t) => {
  const { root, sourcePath, targetPath } = createDeliveryFixture(t);

  // 1. Target main has untracked sparse file > 128MiB
  const targetHuge = path.join(targetPath, 'target_huge.bin');
  const fdTarget = openSync(targetHuge, 'w');
  ftruncateSync(fdTarget, 140 * 1024 * 1024);
  closeSync(fdTarget);

  // 2. Source has unselected untracked sparse file > 128MiB
  const sourceHuge = path.join(sourcePath, 'source_huge.bin');
  const fdSource = openSync(sourceHuge, 'w');
  ftruncateSync(fdSource, 140 * 1024 * 1024);
  closeSync(fdSource);

  // 3. Source also has a valid small change
  writeFileSync(path.join(sourcePath, 'small.txt'), 'small change\n');

  // 4. files: [] (submitting committed HEAD only) must not fail despite huge files in target and source
  const headInspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: [],
    targetBranch: 'main',
  });
  t.after(() => discardDeliveryCache(headInspection));
  assert.equal(headInspection.files.length, 0);
  assert.ok(headInspection.fingerprint);

  // 5. files: ['small.txt'] must succeed and unselected big file does not block it
  const smallInspection = await inspectDelivery({
    sourcePath,
    targetPath,
    files: ['small.txt'],
    targetBranch: 'main',
  });
  t.after(() => discardDeliveryCache(smallInspection));
  assert.deepEqual(smallInspection.files, ['small.txt']);

  const saved = await saveDelivery({
    sourcePath,
    inspection: smallInspection,
    commandId: 'cmd-save-small',
    summary: 'Save small file',
    authorizedRoots: [root],
  });
  assert.ok(saved.localSaved);

  // 6. Selecting the oversize file directly must fail with DELIVERY_CONTENT_TOO_LARGE and structured details
  await assert.rejects(
    () => inspectDelivery({ sourcePath, targetPath, files: ['source_huge.bin'], targetBranch: 'main' }),
    (err) => {
      assert.equal(err.code, 'DELIVERY_CONTENT_TOO_LARGE');
      assert.equal(err.details?.file, 'source_huge.bin');
      assert.equal(err.details?.limitBytes, 32 * 1024 * 1024);
      assert.equal(err.details?.actualBytes, 140 * 1024 * 1024);
      return true;
    },
  );
});

test('saveDelivery refuses to touch a git index that resolves outside the authorized root', async (t) => {
  const f = createDeliveryFixture(t);
  const head = gitSync(f.sourcePath, ['rev-parse', 'HEAD']);
  // 与 index-only 用例同型：只有暂存区差异，工作区干净，保证换指针对象后所有前置校验都通过。
  const original = readFileSync(path.join(f.sourcePath, 'README.md'));
  writeFileSync(path.join(f.sourcePath, 'README.md'), 'staged-only\n');
  gitSync(f.sourcePath, ['add', 'README.md']);
  writeFileSync(path.join(f.sourcePath, 'README.md'), original);
  const inspection = await inspectDelivery({ sourcePath: f.sourcePath, targetPath: f.targetPath, files: ['README.md'] });
  t.after(() => discardDeliveryCache(inspection));

  // 观察之后、保存之前的窗口内，把 .git 目录换成指向授权根之外的指针文件。
  const outsideDir = mkdtempSync(path.join(fixtureTempRoot(), 'ugk-deliv-escape-'));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const outsideGit = path.join(outsideDir, 'redirected.git');
  cpSync(path.join(f.sourcePath, '.git'), outsideGit, { recursive: true });
  rmSync(path.join(f.sourcePath, '.git'), { recursive: true, force: true });
  writeFileSync(path.join(f.sourcePath, '.git'), `gitdir: ${outsideGit.split(path.sep).join('/')}\n`);
  assert.equal(gitSync(f.sourcePath, ['rev-parse', 'HEAD']), head, '指针替换后 git 仍必须可用，前置校验才会通过');

  const resolvedIndex = path.resolve(
    f.sourcePath,
    gitSync(f.sourcePath, ['rev-parse', '--git-path', 'index']),
  );
  assert.ok(resolvedIndex.toLowerCase().startsWith(outsideDir.toLowerCase()), '复现前提：index 必须解析到授权根之外');

  await assert.rejects(
    saveDelivery({
      sourcePath: f.sourcePath,
      inspection,
      commandId: 'index-path-escape',
      summary: '授权根之外必须被拒绝',
      authorizedRoots: [f.root],
    }),
    { code: 'PATH_OUTSIDE_SCOPE' },
  );
});
