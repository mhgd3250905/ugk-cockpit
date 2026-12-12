# 本机服务数据一致性与故障恢复

## 先确认运行环境

1. 从程序目录的 `.data/service-directory.txt` 或安装器的 `dataDirectory` 回执核对实际目录。自定义目录与系统默认目录可能不同，保留原值。
2. 打开 [本机服务状态](http://127.0.0.1:41737/health)，查看版本。核对项目列表和每项详情后，再判断原数据是否可用。如果服务无法响应，先核对程序位置、监听进程与锁，避免重复启动。
3. 已升级源码且准备好前端依赖时，Windows 可运行 `launch-cockpit.cmd`。默认先构建网页，核对旧服务身份后再切换并执行项目验收。刷新浏览器。完整插件安装、重连与聊天验证是另外的步骤，见[安装说明](AGENT_INSTALL.md)。
4. 如果仅有位置身份警告，先查清是哪份工作副本暂时无法核对。目录重新可见时可在后续开库时重试。如果同一路径确实换了目录或仓库，按[会话与位置恢复](CONVERSATION_DURABILITY.md)重新确认。不要根据旧记录删除项目、工作副本、授权或会话。

## 最近一次本机核验

**2026-12-12 13:35（北京时间）**　在源码为 `d5322fb42abc88dbbca12e44223f92654ad921b5` 的程序目录核对。服务的 `/health` 返回 `ok`、`0.1.0-alpha.69`。对已保存的原数据目录执行下列核验，退出码 0，16 个可见项目及其详情均匹配。另有 **4 条位置身份待核对**，保留原记录，未执行清理或重绑。警告数不能用来推算缺失的项目数量。

```powershell
# 在已保存自定义数据目录的 Windows 程序目录中运行
$dataDirectory = (Get-Content -LiteralPath .data/service-directory.txt -Raw -Encoding utf8 -ErrorAction Stop).Trim()
if (-not [IO.Path]::IsPathRooted($dataDirectory)) { throw '请先核实本机数据目录' }
node scripts/verify-service-data.mjs "$dataDirectory" http://127.0.0.1:41737/
```

记录仅说明该时点的服务返回值和项目核验结果。网页资源、已安装的宿主插件、其他机器及具体运行提交需分别核对。当前版本重新查看 `/health`，不要沿用下方历史记录中的进程号、项目数和目录。

## 启动与维护要求

自 alpha.69 起，`scripts/verify-service-data.mjs` 同时核对 `cockpit.db` 和所在目录。服务在开库时记录两者的设备号、文件编号和创建时间的联合摘要，不持久化。只有携带 `x-ugk-verify-database: 1` 的已认证浏览器会话请求 `/api/v1/dashboard` 时，才会在响应头 `x-ugk-database-identity` 返回摘要。服务不在该响应头中提供文件路径。

脚本先比较服务返回的摘要与所选位置的摘要，确认一致后才用 SQLite 只读打开数据库，核对详情后再检查一次。即使两个目录中的 `cockpit.db` 是同一文件的硬链接，也可能各自使用独立的 `-wal`、`-shm` 文件。核对脚本会在开库前拒绝错误目录，避免在那里生成另一组配套文件。

即使两份数据库中的项目编号相同，文件身份不同也会拒绝验收。旧服务缺少身份响应头时，先核对实际启动目录、服务版本和所用数据目录，再按[版本与更新管理](VERSIONING.md)切换到匹配版本。核对失败不会替换数据库、重启服务或重建项目。

1. 服务返回 HTTP 200 或 `/health` 正常，只证明服务可响应。复用、启动或重启后，核对磁盘中未归档、未移除的项目 ID 与 `/api/v1/dashboard` 的可见项目集合，拒绝重复项目 ID，并逐项确认详情返回的项目 ID 与请求一致。人工验收同时查看项目历史。归档和移除的记录另行核对。已有可见项目的实例突然返回空列表时，不得报告启动验收成功。
2. 不得在服务运行时替换、恢复或同步覆盖实际所选数据目录中的数据库及其配套文件。默认目录为 Windows 的 `%LOCALAPPDATA%\UGK Cockpit`、macOS 的 `~/Library/Application Support/UGK Cockpit`、Linux 的 `$XDG_DATA_HOME/UGK Cockpit`（未设置时为 `~/.local/share/UGK Cockpit`）；本机保存的 `.data/service` 等自定义目录同样受保护。需要恢复或迁移数据时，先核实并停止占用服务，确认进程退出，再按 SQLite 一致性恢复流程处理。不要把运行中的目录当普通文件夹直接覆盖。
3. 备份使用 SQLite backup API（可复用 `src/core/backup.mjs` 的 `createConsistentBackup`），并验证备份可读；不要只复制 `cockpit.db` 而遗漏 WAL 中的已提交数据。
4. 不随意删除 `cockpit.db-wal`、`cockpit.db-shm`、`service.lock`，不以重新 init、重新添加项目或重置数据作为空列表的修复手段。
5. 不凭端口号批量杀进程。优先使用已有启动器；若监听进程与锁记录不一致，先检查进程命令行、文件句柄及接口身份。只有证明属于本项目服务后才可停止；证据不足时保留现场。

## 空列表排查顺序

1. 查看页面错误和列表接口响应，区分请求失败与成功返回空数组。
2. 核对服务使用的数据目录；只读查询其中的项目记录，并进行 SQLite 完整性检查。诊断输出不得包含 API token。
3. 若磁盘查询与服务接口不一致，核对监听 PID、锁 PID，以及服务已打开文件和当前路径的文件 ID。路径字符串相同不代表实际文件相同。
4. 对确认的旧文件句柄问题，先创建并验证一致性备份，再停止准确识别的旧服务，重新启动。若启动失败，先查看本次错误日志，不循环清锁或重置数据。
5. 刷新浏览器以更新服务重启后的会话凭据，验证项目列表、详情和历史记录。MCP 需要另行只读检查；若返回未绑定，遵循原有会话确认流程，不重新 init。

文件身份仅在启动和执行核对脚本时检查。服务运行期间没有持续监视文件替换，身份检查也不能检测同一文件内容被原地改写。仍须遵守一致性备份和停止服务后再恢复的要求。

后续发现的 ZCode MCP 认证故障及同路径不同凭据文件证据，见 [MCP 认证恢复记录](MCP_AUTH_RECOVERY.md)。认证恢复应在原聊天验收，不能仅以独立进程调用成功为准。

## 卡住的工作副本操作（生命周期围栏）：只读识别与用户确认解除

适用于：项目的「交给 AI / 继续工作 / 开发空间复用或移除」持续返回 `WORKSPACE_LIFECYCLE_IN_PROGRESS` 或 `REPOSITORY_LOCKED`，而工作台上没有任何进行中的提示。围栏由三层耐久事实构成：预约行（按仓库标识、**没有 TTL**）、非终态的命令流水行、以及 persistent 仓库锁（过期时间被写成公元 9999 年，只有原持有命令能续或释放）。它不会自己消失；alpha.53 之前没有任何产品内出路，alpha.54 起提供用户确认的解除。

只读识别（不写库，服务运行中也可执行；`<db>` 换成实际数据目录下的 `cockpit.db`）：

```sql
SELECT repository_identity, command_id, operation, state, started_at, updated_at,
       last_error_code, owner_pid, owner_started_at
FROM workspace_lifecycle_reservations;

SELECT id, holder, operation, datetime(expires_at / 1000, 'unixepoch') AS expires_at_utc
FROM repository_locks;

SELECT id, kind, state, created_at, updated_at
FROM commands
WHERE kind IN ('workspace.reuse', 'workspace.remove')
  AND state IN ('received', 'observing', 'uncertain');
```

`GET /api/v1/projects/:id/workspace-lifecycle` 返回同一仓库的围栏摘要，`canAbandon` 表示执行者是否已可被证明地消失（进程代际不在、或已交还执行令牌）。

解除（**必须由用户在工作台页面发起并明确确认**；Agent 连接与 bearer 凭据一律拒绝。不改动任何代码、不删除工作副本、不回滚分支）：在已登录的工作台标签页开发者工具中执行，`<项目 id>` 与 `<被卡住的 command_id>` 取自上面的查询：

```js
fetch('/api/v1/projects/<项目 id>/workspace-lifecycle', {
  method: 'POST',
  credentials: 'same-origin',
  headers: {
    'content-type': 'application/json',
    'x-ugk-client-id': localStorage.getItem('ugk-cockpit-client-id'),
  },
  body: JSON.stringify({
    commandId: 'abandon-' + crypto.randomUUID().replaceAll('-', '').slice(0, 24),
    blockedCommandId: '<被卡住的 command_id>',
    userConfirmed: true,
  }),
}).then((response) => response.json()).then(console.log);
```

一次调用在一个事务里同时结算流水行、删除预约行（并把该工作副本标记为生命周期已完成——仅在有预约行时；该标记让操作之前采集的旧观察不再被当作基线）（若围栏只由流水行构成——同一仓库有两条以上未结算命令时平台刻意不建预约行——则按点名的命令逐条结算，响应里的 `remainingPendingCommandIds` 给出还需要确认的其余命令）、按 holder + lock_id 释放该命令持有的仓库锁、把该工作副本标记为生命周期已完成（使此前的观察不再被当作基线），并把对应开发空间置为 `attention`。同一 `commandId` 重放返回原回执。若执行者仍可能在跑，或该工作副本还有写租约 / 活动会话，则返回拒绝且零改动——此时应让原会话正常结束或经工作台转交，不要强行解除。解除后请按 `GET /api/v1/projects/:id/workspace-lifecycle` 复查 `fence === null`，并核对 `development_spaces.status/revision` 已变为 `attention`/新值。工作台按钮尚未提供，与 alpha.41 的 `release-lease` 一样是「路由先行、按钮后补」，后续版本补入口。

## 遗留的「半开工作会话」（work/begin 修复之前产生）

修复前 `POST /api/v1/mcp/work/begin` 先建 Run 并取写锁，之后才比对工作指派 revision；代理填入过期的 `expectedRevision` 时，请求以 `ASSIGNMENT_REVISION_CONFLICT` 失败，但写锁与 active Run 已经落库，工作指派仍停在 `accepted`。修复后不再产生新的这类记录，但**已在正式库中留下的行不会自动消失**，需要显式收束。

识别（只读，不修改任何数据）。该半状态的定义很窄：写锁被一个 active Run 持有，而这份**待命中（standby）**的工作指派仍停在 `accepted`——即从未被提升为 `active`。

```sql
SELECT l.worktree_id, l.run_id, a.status, a.revision
FROM write_leases l
JOIN runs r ON r.id = l.run_id AND r.lifecycle = 'active'
JOIN assignments a ON a.session_id = r.id
WHERE a.status = 'accepted'
  AND json_extract(a.scope_json, '$.mode') = 'standby';
```

`scope_json.mode` 这一条不能省：`task` 派发（`scope_json.mode` 为 `write`）在接入时就取锁并写入 Run，但要等第一次 progress 才离开 `accepted`，那是完全正常的进行中会话；少了这个条件就会把正在干活的代理误判成故障。也不要写成「状态不属于那几个正常值」，那会连 `cancelled`、`failed` 一起匹配上。上面这条查询在四类现场都验证过：健康 task 会话 0 行、已接入但从未开始的 standby 会话 0 行、成功开始的 standby 会话 0 行、被本缺陷卡住的会话 1 行。返回的每一行都是需要处理的记录；一条也没有，就说明没有被本缺陷卡住的记录。注意 `write` 会话在接入后、第一次 progress 前失联会留下相同形态，但不在这条查询的范围内，需要另按通用结束流程判断。

处理：让该会话本身显式结束，这是唯一受支持的出口——`ugk_work_finish`（或 `work/handoff`）带 `outcome: 'abandoned'` 和数据库里 `runs.revision` 一致的 `expectedRevision`。这会正常释放写锁，并留下一条可追溯的结束记录；不要用清理数据库行、重新接入或新建会话来代替。

不要用 `runs/release-lease`：工作指派仍存在时它会以 `RUN_LEASE_MANAGED_SESSION` 拒绝，这是设计如此。同一个 `clientRequestId` 改值重试会以 `COMMAND_CONFLICT` 拒绝（幂等键已冻结原始意图），换新 `clientRequestId` 则以 `WRITE_LEASE_CONFLICT` 拒绝且报出的正是该会话自己的 id——看到这两种返回时按上面的显式结束处理，不要继续重试。

## 历史部署与故障记录

以下条目保留当时的版本、备份和排障证据。请勿将历史命令中的本机路径或 PID 直接用于当前环境。

<details>
<summary>2026 年 9 月至 10 月的现场记录（按原日期保留）</summary>

## alpha.67 本机更新与数据核对（2026-10-03）

开放 PR 提醒和回归整理的本机候选通过完整门禁：141 个文件、921 项 / 914 通过 / 7 项平台跳过 / 0 失败，退出码 0，23.21 分钟；包括 Phase 0，没有重复运行独立入口。网页正式构建 2615 模块通过，保留原有大 chunk 提示。具体候选指纹、裁撤映射及验证边界见[测试整理记录](TEST_SUITE_CLEANUP.md)和[阶段记录](PHASE1_VERTICAL_SLICE.md)。

更新前从正式库 `VACUUM INTO` 保存一致性备份 `.data/service/backups/before-alpha67-2026-10-03T13-46-12.917Z.db`，源库与备份 schema 31、完整性 `ok`、外键错误 0，12 条项目记录、11 个可见。先对旧服务 PID 40112 发起真实 HTTP 平滑关停并等待退出，再构建网页。使用原 `.data/service`，以 `launch-cockpit.ps1 -RepoDirectory E:/AII/ugk-cockpit -DataDirectory E:/AII/ugk-cockpit/.data/service -SkipBuild -NoPause -TimeoutSeconds 180` 隐藏启动新服务；新日志目录为 `.data/service/logs/pr-reminder-alpha67-20261003-220754`，包装 PowerShell PID 23044 正常退出。

14:08 UTC 核对 `/health` 为 alpha.67，新服务 PID 56308；再次核对正式库及实际服务的全部 11 个项目详情，12 个项目 ID 及可见项目 ID 均与更新前一致，schema 仍为 31、完整性 `ok`、外键错误 0。`ugk_work_context` 在重启前后均返回原会话 `session_6ca84f6b88abea9e26dc204f33758878`、revision 136、active / bound / canContinue，聊天归属没有依赖进程存活。四条既有失联旧审阅路径仍保留为 retry，启动核对如实提示，未当作本轮新增异常处理。

内嵌浏览器已切换到正式端 `127.0.0.1:41737`，实际展开 PR #30、#31；正式端沿用自身暗色偏好，没有套用预览端亮色设置。隔离预览 PID 50096 已平滑停止，预览数据库没有覆盖正式数据。原项目仓库内容、接力记录和已安装宿主插件保留；本轮未重新 init、清库、重新添加项目或创建发布标签。浏览器证据见 [design-qa.md](../design-qa.md)。

## 简约界面源码收束与部署边界（2026-10-02）

简约总览及详情局部改动已通过独立审核、完整门禁并快进合入本地 `main` 的 `67e54f8`，开发版本继续为 alpha.64。2026-10-01 的界面验收使用既有正式本地服务，深浅主题、所选工作线和弹窗交互经只读核对，11 个已有项目及全部详情读取成功；这不是另一次启动、数据库迁移或宿主插件更新的证明。具体视觉与数据读取证据见 [design-qa.md](../design-qa.md)，源码及门禁边界见[分支审核记录](MINIMAL_UI_BRANCH_REVIEW_2026_10_02.md)。

本次只整理文档、保存提交并执行用户授权的普通 push。下方 alpha.64 审计修复的备份、重启、schema 和 PID 是其 2026-10-01 部署时点事实，继续保留；不把同一版本号下的后续网页构建或 Git push 记成已完成新的服务与插件部署。本次收束不重启服务或重新读取正式数据库。

## alpha.64 合并与本机部署验收（2026-10-01）

PR #29 经补修后以 `4df7194639bcd98a092849d22acb755ca4ff1608` 合并，本地主目录从 alpha.63 `e98eca7` 快进，重复进展拒绝及原有历史保留。实际源码树与通过完整 CI 的 `3ffb29e` 完全一致；两个 Windows 分片合计 874 项/867 通过/0 失败/7 平台跳过，快组及网页构建通过，详细边界见[阶段记录](PHASE1_VERTICAL_SLICE.md)。该次部署时的开发版本为 alpha.64，没有创建发布标签。这条记录只描述 2026-10-01 的部署。后续本机验收见上方 alpha.67，当前运行版本须通过 `/health` 实测。

部署前使用 SQLite backup API 保存 `.data/service/backups/before-alpha64-deploy-2026-10-01T02-58-53-030Z.db`。源库与备份均为 schema 31、`integrity_check=ok`、外键错误 0、项目记录 12 条（11 个可见）。既有 `launch-cockpit.ps1 -RepoDirectory E:/AII/ugk-cockpit -DataDirectory E:/AII/ugk-cockpit/.data/service -TimeoutSeconds 180 -NoPause` 重新构建网页，核验停止旧 PID 10680（alpha.63），从本仓库入口隐藏启动 PID 49280，继续使用原 `.data/service`。启动器输出验收成功后，内层 PowerShell 已退出，但宿主包装 shell PID 43240 未返回；核实身份后仅终止该包装进程，未递归停止新服务。包装 shell 的停留原因未定位，不将这次操作记成外层命令正常退出。

03:00 UTC 的 `/health` 确认 `0.1.0-alpha.64`；再次运行 `verify-service-data.mjs` 核对 11 个已有项目及全部详情通过。重启后 schema 仍为 31，完整性 `ok`、外键错误 0，12 个项目 ID 与部署前备份一致。新进程的命令行入口与数据目录均经核对；终止包装 shell 后健康复核仍通过。本轮未迁移 schema、替换数据库、重新 init、重新添加项目或更新宿主插件。

既有 4 条位置身份警告继续保留，台账为 17 行 settled、4 行 retry，尝试次数从 8 到 9 随开库增加。当前只读核对：`E:\AII-Worktree`、`E:\AII\REVIEWS\review-ugk-cockpit` 不存在（ENOENT）；`E:\AII\REVIEWS\review-ugk-android`、`E:\AII\REVIEWS\review-ugk-cockpit-audit` 存在但为空、不是 Git 工作副本（Error）。下方历史记录曾统称「已删除旧路径」，应以本次区分后的现状为准。这些记录仍有历史关联，不能通过清库、移除项目或为路径新建 Git 仓库消除警告；11 个可见项目及详情不受本次警告影响。

## 重复进展拒绝的本机部署验收（2026-09-30）

本地提交 `76c6eb4` 为同一工作会话的重复进展增加拒绝：新请求即使换了 `clientRequestId` 并使用最新 revision，只要摘要与该会话已记录的进展相同（旧格式使用 `note`），就返回 `PROGRESS_DUPLICATE_CONTENT`（409、`retryable: false`），说明可能误触发重复发送，并提醒没有新成果时停止调用、继续原任务。拒绝不新增进展或提高 revision；原请求原样重放仍保持幂等。定向测试 10/10 通过，`npm run test:quick` 145 通过、1 项按平台跳过。行为由独立临时夹具验证，未向真实工作会话发送测试进展。

用户授权重启前，用 SQLite backup API 保存并验证 `.data/service/backups/before-progress-dedupe-restart-2026-09-29T16-32-13-686Z.db`；源库与备份均为 schema 31、`integrity_check=ok`、外键错误 0、项目记录 12 条。启动器核对后停止旧 PID 51356，以同一数据目录启动本仓库 `src/main.mjs`，新 PID 53624。`/health` 返回 `0.1.0-alpha.62`；重启前后 `verify-service-data.mjs` 均核对 11 个可见项目及全部详情通过，重启后数据库完整性与外键检查仍通过。既有 4 条位置身份待收敛警告仍在，未影响项目核对。本次未重新 init、替换数据库或更新宿主插件；运行版本号仍为 alpha.62，此记录是本地修复部署事实，不代表新版本已发布。

## alpha.62 部署验收（2026-09-29）

PR #22（fix: let location rebind proceed under an open transfer freeze，2026-09-26 提交、2026-09-29 独立审核合并；修复面：`readRebindConflict` 对签发了未决转交（`state='pending'`，含已过期未被接手）的会话所在工作副本放行位置确认重绑——该冻结窗口内没有任何可写持有者（原聊天被冻结、新聊天未取得写权限），设备身份漂移后的 takeover／重绑／结束会话互为死锁；`consumed`/`superseded`/`cancelled` 不豁免，`repository_locks`/`workspace_lifecycle_reservations` 检查不变；附带修复 `audit-2026-09-24` 的 Windows credential helper 用例在非 Windows 宿主补 `skip`；工作台转交面板为等待接手的会话补「确认新代码位置」入口；版本锚点 alpha.62 由合并方在 PR 分支补提交 `a0897a8`——PR 从未 bump 版本，main 已被 #27 占用 alpha.61）。审核：存活盘点确认 main 侧 `readRebindConflict` 自 PR 基线 `fbf1cf9` 起逐字节未变（其间唯一触碰 `projects.mjs` 的 `c689d5d` 未改该函数）、`conversation_transfers` 四态语义与豁免假设一致、web 侧 `ConversationControlChain` 的 `waiting`/actions 插入点完整存活；集成树（main `16c6c6d` + PR head `c416d03` + 锚点）全量 `npm test` 854 项/847 通过/0 失败/7 平台跳过（23.3 分钟）、phase0 97/97、build:web 738 modules、`git diff --check` 净；远端 CI（run 36557414019，PR head `a0897a8`）quick-build + test-windows 双分片全部通过（约 24 分钟）。合并为 merge commit `376d628`。部署前以 node:sqlite backup API 创建快照 `.data/service/backups/before-alpha62-deploy-2026-09-29T11-10-17-094Z.db`（schema 31、integrity ok、外键 0、12 条项目记录，快照本身 integrity 复核通过）。启动器（`launch-cockpit.cmd`，Git Bash 下 `-NoPause` 参数被 cmd 转义吞掉致外壳 pause 悬挂——PowerShell 部署部分已完成，服务正常隐藏启动 PID 51356，悬挂外壳安全终止，不影响服务进程）核验并停止旧服务（alpha.61，PID 51880）后启动。`/health` 确认 `0.1.0-alpha.62`；schema 保持 31（本轮无迁移）、integrity ok、外键 0；`verify-service-data` 核对 11 个可见项目及全部详情通过，仍提示 4 条「位置身份尚未收敛」（既往登记的同一批已删除旧路径，按设计留痕待收敛，不要重新 init、移除项目或清库）；`identity_migration_state` 台账 17 行 settled、4 行 retry（settled 较 alpha.60 记录 +1 属正常收敛，4 行 retry 不变）。行为变化知悉：处于未决转交冻结窗口的工作副本可在网页确认新代码位置完成身份重绑；接手完成后（consumed）守卫恢复原行为。未重新 init、未覆盖数据库。宿主插件与全局 MCP 登记不受影响。

## alpha.60 部署验收（2026-09-28）

PR #21（2026-09-26 审计，延后合并、合并适配改记 alpha.60／第 32 轮：冲突送审门 `ls-files --unmerged`、`.gitattributes` 枚举 `-z`+`raw`、交付索引锁 `ownerState` 与本进程锁自回收、stdio 桥逐行独立派发与 `\r` 分行守卫、`folder_grants`/`empty_folder_grants` 先查后删清理（保留 `claimed`）、环境推导数据根绝对路径校验、MCP 作用域凭据表 LRU 逐出；其三 create 单飞行与其四桥 `declaredWorkspace` 已由 PR #25 先行同形落地，合并取 main 实现；版本锚点 alpha.60——55-59 已被 #23/#24/#26/#25 按合并序取走，原自记 alpha.55／第 28 轮与已合入的 #23 撞号）经独立审核一条龙后合并为 no-ff merge `30ccda8`（审核：集成树 8a2cd11 全量 827 项/820 通过/0 失败/7 平台跳过 = 787 alpha.59 main + 40 本轮，真实退出码 0，守卫 126 文件；phase0 97/97、build:web 738 modules 隔离 outDir、diff --check 净；远端 test-windows pass 30m21s，首跑单例 `audit-2026-09-11` 夹具 sanity 抖动按 #24 轮先例重跑确认；审核方在融合中实测发现并修复一处自引入回归——`pruneSpentFolderGrants` 接进开库路径破坏 alpha.57 钉住的「已收敛开库零写事务」不变量，改为只读探测先行、锁竞争按 best-effort 顺延）。按第 29-31 轮同款一条龙链路完成部署验收。部署前以 VACUUM INTO 创建快照 `.data/service/backups/before-alpha60-deploy-2026-09-28T07-28-34.031Z.db`（schema 31、integrity ok、11 条项目记录）。启动器（PowerShell `-File` 直调，`-TimeoutSeconds 180 -NoPause`）构建网页、核验并停止旧服务（alpha.59，PID 33256），隐藏启动 PID 35412，外壳正常退出；启动器如实提示 4 条「位置身份尚未收敛」（与既往登记的同一批已删除旧审阅 worktree 路径，按设计留痕待收敛，不要重新 init、移除项目或清库）。`/health` 确认 `0.1.0-alpha.60`；schema 保持 31（本轮无迁移）、integrity ok、外键 0；`verify-service-data` 核对 10 个可见项目及全部详情通过；`identity_migration_state` 台账 16 行 settled、4 行 retry（不变，尝试计数随开库递增属正常）。行为变化知悉：仍带未解决冲突（索引 stage 1/2/3）的工作副本在送审预检即被拒并如实列出冲突路径；非 ASCII／首空格目录名下的 `.gitattributes` 敌意规则不再漏检；stdio 桥的 `ping` 心跳不再被慢工具调用排队阻塞；本进程泄漏的交付索引锁在下次获取时自回收、无法归属的锁按三种 `ownerState` 如实报告；文件夹授权记录按 24 小时保留期清理（`claimed` 保留）；MCP 会话表满 64 时按 LRU 而非创建序逐出。未重新 init、未覆盖数据库。宿主插件与全局 MCP 登记不受影响。

## alpha.59 部署验收（2026-09-28）

PR #25（第 31 轮审计修复：开发空间删除对被 Git 忽略内容先披露后确认（`WORKSPACE_IGNORED_CONTENT_CONFIRMATION_REQUIRED`，拒绝已被流水记账故确认必须换新操作编号）、MCP 桥 `ugk_work_context` 透传 `declaredWorkspace`、`ugk_work_submit`/`ugk_work_submit_preflight` 进入结构化工具集合并保留 `localSaved`/`requiresNewPreflight`/`preflightId` 回执事实、`work/accept` 对 adopt 派发码的拒绝前移到任何持久写入之前、`createDevelopmentWorkspace` 补进程内单飞行、`pretest` 门禁守卫 `scripts/check-test-suite.mjs` 与 CI Node 版本改读 `.node-version`；版本锚点 alpha.59——alpha.58/第 30 轮已由并行合入的 PR #26 占用，本 PR 在审核中据实改记 alpha.59/第 31 轮）经独立审核后合并为 no-ff merge `39d73ba`（审核：集成树 eb30c36 全量 787 项/780 通过/0 失败/7 平台跳过 = 730 alpha.57 main + 42 #26 + 15 本轮，真实退出码 0；phase0 97/97、build:web 738 modules 隔离 outDir、diff --check 净；守卫有效性由审核方独立注入抽查——仅注释的仓库根测试文件令 `npm test` 即红 EXIT=1；远端 `test-windows` 于同一 head pass 29m12s；与 #26 仅 README.md 与本台账两处追加式节冲突并排融合，双方对旧节区的修订均保留，#26 的 accept 键白名单与本轮判定顺序同路由不同切面无代码冲突）。按第 29/30 轮同款一条龙链路完成部署验收。部署前以 VACUUM INTO 创建快照 `.data/service/backups/before-alpha59-deploy-2026-09-28T03-35-27.339Z.db`（schema 31、integrity ok、11 条项目记录）。启动器（PowerShell `-File` 直调，`-TimeoutSeconds 180 -NoPause`）构建网页、核验并停止旧服务（alpha.58，PID 43184），隐藏启动 PID 33256，外壳正常退出；启动器如实提示 4 条「位置身份尚未收敛」（与 alpha.57 段登记的同一批已删除旧审阅 worktree 路径：`E:\AII-Worktree`、`E:\AII\REVIEWS\review-ugk-android`、`E:\AII\REVIEWS\review-ugk-cockpit`、`E:\AII\REVIEWS\review-ugk-cockpit-audit`，按设计留痕待收敛，不要重新 init、移除项目或清库）。`/health` 确认 `0.1.0-alpha.59`；schema 保持 31（本轮无迁移）、integrity ok、外键 0；`verify-service-data` 核对 10 个可见项目及全部详情通过；`identity_migration_state` 台账 16 行 settled、4 行 retry（不变）。行为变化知悉：删除含被忽略内容（依赖、构建产物、本地数据）的开发空间现在必须显式确认，且确认要用新的操作编号重新发起（旧编号只会回放那条 409）；工作台删除弹窗已明示被忽略内容不可从 Git 恢复；`ugk_work_submit` 送审失败现在以 `isError` 交给宿主而不是被当成成功；init 派发码误投 `work/accept` 不再被消费（拒绝前移，同一码仍可走 `work/init` 正常开工）；同一 `commandId` 并发新建开发空间合并为单次执行、仓库锁不再被先完成方提前释放；测试目录被改名、清空或测试文件被掏空时门禁在跑用例之前直接红。未重新 init、未覆盖数据库。宿主插件与全局 MCP 登记不受影响。

## alpha.58 部署验收（2026-09-28）

PR #26（第 30 轮审计修复：`core.askPass` 钉死与 `SSH_ASKPASS` 剥离（delivery-ops 环境构造器同源去重）、时间线幻象接入按「确实发生过」判据、派发凭证 accepted 重放不再误报过期、dashboard 与详情四处同序 tiebreaker、`work/accept` 键白名单、工作台四项（轮询合并裁决、新建空间阻塞文案、说明处理通知、关停横幅三分）；版本锚点 alpha.58——alpha.55 仍由 OPEN 的 PR #21 预留、alpha.56/57 分别由 PR #23/#24 占用）经复审后合并为 no-ff merge `7ac247d`（复审：隔离 worktree 全量 772 项 0 失败 + phase0 97/97 真实退出码、全程零并行负载；pristine main 基线红实测与声明的 18 红分布吻合；基线全量实测 alpha.57 集成树权威用例数 730，772 − 730 = 42 与新增一致；原语级实测：`core.askpass` 指向写标记文件的敌意脚本在产品 `git()` 封装对恒 401 端点认证质询下未被执行）。用户授权一条龙部署。部署前以 VACUUM INTO 创建快照 `.data/service/backups/before-alpha58-deploy-2026-09-28T01-02-44.128Z.db`（schema 31、integrity ok、11 条项目记录）。启动器（PowerShell `-File` 直调，`-TimeoutSeconds 180 -NoPause`）构建网页、核验并停止旧服务（alpha.57），隐藏启动 PID 43184，外壳正常退出；启动器如实提示 4 条「位置身份尚未收敛」（均为已删除的旧审阅 worktree 路径，alpha.57 段已登记，按设计留痕待收敛）。`/health` 确认 `0.1.0-alpha.58`；schema 保持 31（本轮无迁移）、integrity ok、外键 0；`verify-service-data` 核对 10 个可见项目及全部详情通过。行为变化知悉：仓库本地设 `core.askPass` 的仓库在认证质询下不再执行该程序（钉默认值，不拒绝仓库）；签发 TTL 过后的 accepted 凭证同逻辑重放重建原成功回执；同毫秒并列时看板与详情选中行确定化（`, id DESC`）；`work/accept` 拒绝 schema 之外的注入字段。未重新 init、未覆盖数据库。宿主插件与全局 MCP 登记不受影响。

## alpha.57 部署验收（2026-09-27）

PR #24（第 29 轮审计修复：仓库本地显示开关不再改变存取决定与删除原语安全网、身份改写按行台账收敛（新增 schema 31 `identity_migration_state`）、网络共享远端地址在唯一 URL 闸门拒绝、MCP 请求体按声明体积在读取前拒绝、`$cockpit-init` 文案放开 `declaredWorkspace`、转交/接入/接手/重发提示取会话自己的工作副本；版本锚点 alpha.57——alpha.55 由仍 OPEN 的 PR #21 占用、alpha.56 已由先合入的 PR #23 占用）经独立复审后合并为 no-ff merge `14817de`（复审：独立克隆在 b404372 全量 713/706/0 失败/7 跳过、集成 head 5451341 全量 730/723/0 失败/7 跳过、phase0 97/97，均真实退出码；远端 `test-windows` 于同一 head 转绿；PR 描述的冲突面与验证表由复审方实测回填）。用户授权一条龙部署。部署前以 VACUUM INTO 创建快照 `.data/service/backups/before-alpha57-deploy-2026-09-27T18-29-21.593Z.db`（schema 30、integrity ok、11 条项目记录）。启动器（PowerShell `-File` 直调，`-TimeoutSeconds 180 -NoPause`）构建网页、核验并停止旧服务（alpha.56），隐藏启动新服务；外壳因输出管道滞留由验收会话终止（alpha.53 同款先例），终止后复测服务健康不受影响。`/health` 确认 `0.1.0-alpha.57`；正式库完成 schema 30 → 31 迁移，user_version 31、integrity ok、外键 0；`verify-service-data` 核对 10 个可见项目及全部详情通过。`identity_migration_state` 台账 16 行 settled、4 行 retry（均为已删除或失联的旧工作副本路径：`E:\AII-Worktree`、`E:\AII\REVIEWS\review-ugk-android`、`E:\AII\REVIEWS\review-ugk-cockpit`、`E:\AII\REVIEWS\review-ugk-cockpit-audit`），按设计留痕待收敛，不需要也不应通过重新 init、移除项目或清库「处理」。行为变化知悉：把仓库本地 `status.showUntrackedFiles` 设为 `no` 的项目送审现按真实未跟踪内容判定；`remote.*.url` 指向网络共享地址的仓库在只读预检阶段即返回 `UNSAFE_REMOTE_URL`。未重新 init、未覆盖数据库。宿主插件与全局 MCP 登记不受影响。

## alpha.56 部署验收（2026-09-27）

PR #23（第 28 轮审计修复：属性来源读取边界、对象目录解析预算、归档主位置准入、`work/begin` 探测后复判聊天归属、归属助手收回 revoked 行、同步 git 通道补 config；版本锚点 alpha.56——alpha.55 由待合并的 PR #21 占用）经复审后合并为 no-ff merge `39aa3c5`（复审：隔离 worktree 全量 701 项 0 失败 + phase0 97/97 真实退出码；pristine main 基线红实测 15 红 20 绿与声明分布吻合；原语级实测证实越界属性源不被打开即拒绝）。用户授权一条龙部署。部署前以 VACUUM INTO 创建快照 `.data/service/backups/before-alpha56-deploy-2026-09-27T17-20-29.422Z.db`（schema 30、integrity ok、11 条项目记录）。启动器（PowerShell `-File` 直调，`-TimeoutSeconds 180 -NoPause`）构建网页、核验并停止旧 PID 11780（alpha.54），隐藏启动 PID 21240，外壳正常退出。`/health` 确认 `0.1.0-alpha.56`；schema 保持 30（本轮无迁移）、integrity ok、外键 0；`verify-service-data` 核对 10 个可见项目及全部详情通过。未重新 init、未覆盖数据库。行为变化知悉：仓库把 `core.attributesFile` 指向自身之外时此前按内容无害即放行，现一律拒绝（`GIT_FILTER_UNSUPPORTED` + 具体原因）；`.git/objects/info/alternates` 悬空条目被跳过，定位不到之外的失败按 `GIT_ALTERNATE_UNRESOLVED` 拒绝。宿主插件与全局 MCP 登记不受影响。

## alpha.54 部署验收（2026-09-25）

PR #20（第 27 轮审计修复：生命周期围栏的用户确认出路、stdio U+2028/U+2029 分帧、`work/finish` 与 `work/handoff` 字段白名单、代码位置重绑后的 id 解析、工作说明归属不再猜最新绑定、`conversation-control` 读路径限浏览器、未处理 Promise 拒绝走正常关停、Windows 启动器的 `!` 与 `--port`、构建不再清空在线资源）经复审后合并为 no-ff merge `542f82b`（复审：隔离 worktree 全量 684 项 0 失败 + phase0 97/97 真实退出码；pristine main 基线红实测 12 红 1 绿；stdio carry 与 finish 白名单两处外科手术级自证抽样各自只让自己那条用例转红；远端门禁在两个既有偶发夹具后转绿）。用户授权一条龙部署。部署前以 VACUUM INTO 创建快照 `.data/service/backups/before-alpha54-deploy-2026-09-25T15-35-03.631Z.db`（schema 30、integrity ok、11 条项目记录）。启动器（PowerShell `-File` 直调，`-TimeoutSeconds 180 -NoPause`）构建网页、核验并停止旧 PID 35288（alpha.53），隐藏启动 PID 11780；外壳本次正常退出，无输出管道滞留。`/health` 确认 `0.1.0-alpha.54`；schema 保持 30（本轮无迁移）、integrity ok、外键 0；`verify-service-data` 核对 10 个可见项目及全部详情通过。未重新 init、未覆盖数据库。身份重绑修复为读取路径按位置解析到既有 durable 行，此前会抛 `FOREIGN KEY constraint failed` 或对正确身份回 `WORKTREE_IDENTITY_CHANGED` 的已重绑目录自此直接恢复可用，无需重新添加项目。宿主插件与全局 MCP 登记不受影响。

## alpha.53 部署验收（2026-09-24）

PR #19（审计修复：Windows 凭据助手参数、`work/begin` 拒绝后半状态、合并指令并发单飞与锁复核）合并为 `9a0f750` 并收束 `022a9e1`（0.1.0-alpha.53）后，用户授权一条龙部署。重启前运行版本 alpha.52（PID 26788），10 个可见项目。先以 VACUUM INTO 创建部署前快照 `.data/service/backups/before-alpha53-deploy-2026-09-24T14-41-22-018Z.db`（schema 30、integrity ok、外键 0、10 条项目记录）。既有启动器构建网页、核验并停止旧 PID 26788，隐藏启动 PID 35288（14:41:49 UTC，`node src/main.mjs --data-directory E:\AII\ugk-cockpit\.data\service`）。/health 确认 `0.1.0-alpha.53`；schema 保持 30（本轮无迁移）、integrity ok、外键 0；`verify-service-data` 核对 10 个项目及全部详情通过。启动器外壳进程因输出管道阻塞滞留，验收会话终止外壳后复测服务健康（分离启动确认），未影响服务进程。未重新 init、未覆盖数据库。macOS 侧回归仍未在真机执行。

## alpha.53 源码合并（2026-09-24，未部署）

PR #19（审计修复：Windows 凭据助手参数、`work/begin` 拒绝后半状态、合并指令并发单飞与锁复核）经独立复审后合并为 `9a0f750`，开发版本 `0.1.0-alpha.53`。本轮完成源码合并与文档对齐：未动正式数据库，无 schema 迁移，宿主插件与全局登记无需变更。部署验收见上方小节。macOS 侧回归仍未在真机执行。

## alpha.52 部署验收（2026-09-23）

PR #18（审计修复：归属凭据遮蔽、交付索引锁原子发布、改派幂等键、resume 契约退役参数、路径守卫与 schema 29 守卫）合并为 `1da1652` 并收束 `ca00fcb`（0.1.0-alpha.52）后，服务于 10:49:55 UTC 被外部重启（非验收会话执行，`node src/main.mjs --data-directory E:\AII\ugk-cockpit\.data\service`，PID 50972→26788）。重启时无 schema 迁移（schema 30 保持）。验收会话随后补齐核对：/health 确认 `0.1.0-alpha.52`；`verify-service-data` 核对 10 个可见项目及全部详情与数据库一致；`PRAGMA user_version` 30、integrity ok、外键错误 0；命令行核对进程使用本仓库源码与原数据目录，未重新 init、未覆盖数据库。因重启发生在验收会话之外，未留存部署前备份；已补做部署后基线快照 `.data/service/backups/after-alpha52-deploy-2026-09-23T15-07-36-779Z.db`（VACUUM INTO，schema 30、integrity ok、外键 0、10 条项目记录）。macOS 侧回归仍未在真机执行。

## alpha.52 源码合并（2026-09-23）

PR #18（审计修复：归属凭据遮蔽、交付索引锁原子发布、改派幂等键、resume 契约退役参数、路径守卫与 schema 29 守卫）经独立复审后合并为 `1da1652`，开发版本 `0.1.0-alpha.52`。本轮完成源码合并与文档对齐：未动正式数据库，无新增 schema 迁移（schema 30 不变），宿主插件与全局登记无需变更。部署验收见上方小节。macOS 侧回归仍未在真机执行。

## alpha.51 部署与 schema 30 迁移（2026-09-23）

用户明确授权部署。重启前运行版本 alpha.48 / schema 29，10 个可见项目。通过 SQLite backup API 创建 `cockpit-schema-29-before-30-2026-09-23T05-46-52-446Z.db`，完整性 `ok`、外键错误 0、10 条项目记录。既有启动器核验并停止旧 PID 23160，隐藏启动 PID 50972，继续使用 `E:/AII/ugk-cockpit/.data/service`。/health 确认 `0.1.0-alpha.51`；正式库完成 schema 29 → 30 迁移，user_version 30、integrity ok、外键 0；`verify-service-data` 核对 10 个项目及全部详情通过，未覆盖数据库、未重新 init。

本轮同机生效的改动：alpha.49（指纹去 device + schema 30 原地迁移）、alpha.50（setup:antigravity 安装命令）、alpha.51（接入指令即归属，declaredWorkspace 声明回退）。已知噪音：迁移扫描 folder: 项目时 git 在 stderr 留下「not a git repository」提示，已被同步安全门按预期捕获，不影响结果；后续版本可静默。Antigravity 全局 MCP 登记已恢复为唯一登记（alpha.51 机制下无需逐项目配置）；LSBK 按项目插件暂保留（播客活跃会话在用，现场验证全局+声明路径后可摘除）。macOS 侧回归仍未在真机执行，见下方 alpha.49 边界。

## 历史：alpha.49 源码合并与部署边界（2026-09-22）

PR #17 的最终返修提交 `30c3277c178fc3572df407bbe9e5d46b7fd5a49a` 已快进接入 main，开发版本为 `0.1.0-alpha.49`，源码引入 schema 30（目录指纹去 device + 存量原地迁移）与用户确认的代码位置重绑。本轮完成源码合并、独立复审与文档收束，未重启本机服务、未迁移正式数据库、未更新宿主插件；最近一次已记录的本机部署验收仍为下方 alpha.48，运行版本以现场核验为准。

部署 alpha.49 时注意：重启即对 `E:/AII/ugk-cockpit/.data/service` 正式库执行 schema 30 迁移，须先按既有规程以 SQLite backup API 备份并核对完整性；迁移只改写可按当前 stat 精确重算的旧格式指纹，真漂移行保持原样，由用户在工作台对受影响项目逐个确认代码位置。已知限制：漂移前已存在的 pending 接入任务会阻塞对应项目的位置确认（详见[会话身份与中断恢复](CONVERSATION_DURABILITY.md)）；macOS 侧回归尚未在真机执行，部署前建议在 macOS 补跑 `npm test`、`npm run test:phase0`、`npm run build:web`。

## alpha.48 部署与 Antigravity 用户验收（2026-09-20）

在源码 `aec2fedd7872eb33e302940d78fbc8bb48a5f983` 上，用户明确授权重启。重启前运行版本 alpha.47，10 个已有项目及全部详情与磁盘记录一致。通过 SQLite backup API 创建 `.data/service/backups/before-alpha48-1789913134480.db`，完整性 `ok`、外键错误 0。

既有启动器重新构建网页，核验并停止旧 PID 39268，隐藏启动 PID 42492，继续使用 `E:/AII/ugk-cockpit/.data/service`。14:05 UTC 的 `/health` 确认 `0.1.0-alpha.48`，重启后 10 个已有项目及全部详情核对通过；沿用 schema 29，未覆盖数据库或重新 init。用户随后重载 Antigravity MCP 并确认测试通过，这是原宿主现场验收反馈，未额外读取或推断其会话回执。

## 历史：alpha.47 普通文件夹支持部署（2026-09-19）

在源码 `531377316a701b766fa979175d758c473a8eb66c` 上按用户授权部署。备份 `.data/service/backups/before-alpha47-1789752764613.db` 完整性 `ok`、外键错误 0，含 8 条项目记录。启动器核验停止旧 PID 30804，隐藏启动 PID 38900，继续使用原 `.data/service`；健康检查确认 alpha.47，重启前后 7 个可见项目及全部详情正常。项目数量和 PID 均为当次验收时点事实。

## 历史：alpha.46 源码合并与部署边界（2026-09-16）

PR #16 的最终返修提交 `b8fe28add6822922662d525477cdc33739d59929` 已快进接入 main，开发版本为 `0.1.0-alpha.46`，沿用 schema 29。本轮完成审计修复的源码合并和文档收束，未重启本机服务、覆盖运行网页产物、迁移正式数据库或更新宿主插件。最近一次已记录的本机部署验收仍为下方 alpha.44；源码版本不能作为运行版本证明。复审与验证证据见[阶段记录](PHASE1_VERTICAL_SLICE.md)。

## 历史：alpha.45 源码合并与部署边界（2026-09-14）

PR #14 的返修提交 `c3d6bddfa567690b238076922b6420cec6988897` 已快进接入 main，源码新增 macOS 安装、数据目录和原生选择器支持，沿用 schema 29。本轮仅合并、验证和文档收束；未重启本机服务、覆盖运行网页产物、迁移正式数据库或更新宿主插件。最近一次已记录的本机部署验收为下方 alpha.44；运行版本应以现场核验为准。

macOS 启动器的数据目录优先级为显式 `UGK_COCKPIT_DATA`、程序目录 `.data/service-directory.txt`、`~/Library/Application Support/UGK Cockpit`。复用先检查健康状态与源码版本；复用和新启动都通过 `verify-service-data.mjs` 核对磁盘记录、项目列表和全部详情。数据核对失败不清库或重新添加项目，新启动失败时向刚启动的进程发送停止信号；这不能撤销服务此前可能完成的初始化或迁移。macOS 现场验收来源及未完成项见[安装说明](AGENT_INSTALL.md)。

## 历史：alpha.44 功能部署与用户验收（2026-09-12）

本轮先核对数据库与运行服务：7 个可见项目及全部详情一致，另 1 个已软移除项目仍保留在数据库。修正启动核验脚本按 removed_at 排除已移除项目，兼容旧 schema；不以重新添加修复展示。

使用 SQLite backup API 生成 `.data/service/backups/before-ui-service-1789184610393.db`，完整性检查 ok、外键错误 0，包含 8 个项目记录。既有启动器构建并核验后停止旧 PID 41016，以隐藏窗口启动 PID 57076，继续使用原 `.data/service`。03:43 UTC 状态接口返回运行中（当时版本仍为 alpha.43），7 个可见项目及详情复核通过；之后补充端口显示，仅重新构建网页。用户已确认本轮功能正常。数据库沿用 schema 29，未覆盖数据或更新宿主插件。

版本收束后使用同一启动器 `-SkipBuild -NoPause` 于 03:49 UTC 将 PID 57076 切换为 PID 32964；`/health` 确认 `0.1.0-alpha.44`，重启前后 7 个可见项目及全部详情核验通过。此次仅更新版本与页面，不迁移数据库。

以下段落是先前源码收束时的历史边界，不代表上述部署后的状态。

## 历史：alpha.43 源码与部署边界（2026-09-12）

项目操作页面反馈已在主线集成，源码支持 schema 29：保留 schema 28 的 `owner_started_at`，新增项目软移除标记 `removed_at`。已在独立历史数据库验证 28 → 29 升级及新进程重开，未迁移正式数据库。只有用户明确从工作台移除的项目才隐藏，显式重新添加可恢复；正常运行时发生的异常空列表仍按本文件排查，不能以重新添加代替数据恢复。

本轮没有重启正式服务、覆盖网页运行产物或更新宿主插件。后续升级需按既有规程备份，并核对已有项目列表和全部详情；schema 28 及更旧程序不能直接打开 schema 29 数据库。下方 alpha.42/alpha.41 记录保留其当时源码及未部署边界，不能据此推断当前运行服务版本。


## alpha.42 源码合并与部署边界（2026-09-11）

PR #10、#11 已在本地主分支合并，源码支持 schema 28；迁移新增工作空间操作预留行的 `owner_started_at`，保留历史行和已有聊天绑定。本轮只合并、验证和收束源码，没有重启正式服务、迁移正式数据库或更新宿主插件；最近一次完整本机部署验收仍是下方 alpha.40 的历史记录，运行版本须以现场核验为准。

后续升级继续按本文件既有规程备份、核对准确进程，并在启动后核对已有项目列表与全部详情；不得在服务运行时替换数据库，也不能用重新 init 或重新添加项目代替恢复。支持 schema 27 的旧程序不能直接打开升级后的 schema 28 数据库。

Windows 启动器将自身信息写入独立的 `launcher-<时间戳>.log`，服务输出分别进入 `service-<时间戳>.log` 和 `service-<时间戳>.err.log`，按运行时间戳保留最近 10 次启动的日志。启动器不再向正在重定向的文件追加内容，消除了默认 PowerShell 5.1 的文件占用错误。默认 CMD 入口的隔离服务替身测试已通过；空列表和不存在项目的 404 断言仅证明该启动流程，不构成正式项目数据恢复验收。

## alpha.41 源码发布与部署边界（2026-09-10）

本轮 PR #8、#9 已合并到 `e8df86ed646ee5bee5227aae8a1cd4e759297e90`，随后整理 alpha.41 发布版本。版本包含唯一随机临时名的 API token 原子写及恢复、保守的单实例进程身份校验；Linux 可比较进程启动标识，Windows/macOS 没有可靠标识时仍拒绝回收活 PID，不得用锁龄或心跳期限判定进程死亡。

本轮只整理源码与 GitHub 发布，未执行正式服务重启、数据库替换或宿主插件批量更新。最近一次完整本机升级验收是下方 alpha.40 记录；不要把新的仓库版本号当成运行服务已升级的证据。后续部署继续按本文件启动与维护要求备份、核对准确进程、确认已有项目及全部详情；沿用 schema 27，无新增迁移。

## alpha.40 本机升级验收（2026-09-09）

用户要求查看已发布的使用指南后，先核对旧服务返回 alpha.39，数据库与接口中的 7 个项目及全部详情一致。使用 SQLite backup API 创建 `backups/before-alpha40-2026-09-09T07-03-26-464Z.db`（相对本机 `.data/service`），备份包含 7 个项目，完整性检查 `ok`、外键错误 0。

在发布提交 `b31618c51dbc7752d0d6302ca6059dbe3539a9af` 上，使用既有启动器及已通过构建的网页资源：`scripts/launch-cockpit.ps1 -RepoDirectory E:/AII/ugk-cockpit -DataDirectory E:/AII/ugk-cockpit/.data/service -SkipBuild -NoPause`。启动器核验后停止旧 PID 26568，以隐藏窗口启动 PID 31868，继续使用原数据目录；本次沿用 schema 27，没有新增迁移、覆盖数据库、重新 init 或重新添加项目。

启动器再次核对 7 个已有项目及全部详情；07:03 UTC 的 `/health` 返回 `0.1.0-alpha.40`。已打开 `http://127.0.0.1:41737/#/guide`，用户随后确认页面正常。PID、时间及数量仅表示本次验收时点；没有据此声称所有 Agent 宿主已更新插件或重载技能。

## schema 27 主项目服务切换（2026-09-08）

用户授权合并并重启后，main 从 `990e231c40378e3ace68df27c08ae9fe8722378d` 快进到复审通过的 `b523b38602905d739c4540d0291b8466e66d74bb`，普通推送后远端 main SHA 一致。启动前核对分支服务 PID 39352 的命令行，入口为 `E:/AII-Bug-Fix/BUG-Cockpit/src/main.mjs`，数据仍在主项目 `.data/service`；7 个已有项目及全部详情正常。

先通过 SQLite backup API 创建并验证 `backups/before-b523b386-2026-09-08T07-04-18-900Z.db`（相对 `.data/service`）。启动器在主项目构建网页、核验并停止旧 PID，再从 `E:/AII/ugk-cockpit/src/main.mjs` 启动 PID 38464，继续使用原数据目录。迁移前还自动生成 `backups/cockpit-schema-26-before-27-2026-09-08T07-04-31-588Z.db`。

升级后 schema 为 27，完整性检查 `ok`、外键错误 0；按迁移前备份中的原字段核对 31 张历史业务表（排除迁移台账），逐行摘要全部一致。启动器核对 7 个项目及所有详情。当前 Codex 原聊天 `ugk_work_context({})` 返回原 session、revision 67、active、durable、`canContinue=true`；随后合并进展登记成功，revision 68。未重新 init、覆盖运行中数据库或重新添加项目，也未批量重启 MCP 宿主。

以上 PID、项目数量和 revision 是切换时验收事实。日常访问地址为 `http://127.0.0.1:41737/`；后续收束仅修改文档，不需要再次重启。

## schema 25 节点与平台转交部署（2026-09-07）

用户明确授权部署代码 `291648e` 并切换已安装技能。部署前旧 PID 25124 已不存在，端口 41737 未监听；保留的数据库为 schema 24、6 项目、19 运行、27 任务。使用 SQLite backup API 创建并验证 `.data/service/backups/before-node-transfer-2026-09-07T07-28-24-067Z.db`，包含 WAL 中已提交记录。

通过既有启动器构建网页、清理已证明失效的旧锁并启动 PID 45780，继续使用 `.data/service`。未覆盖运行中数据目录、清库或重新添加项目。升级至 schema 25 后完整性检查 `ok`、外键错误 0；对 27 张历史业务表逐行比较其升级前字段，摘要全部一致，新节点和转交表均为 0。启动器核对 6 个已有项目及全部详情；新增会话控制 API 在真实项目可读。

当前 Codex 原聊天调用 `ugk_work_context({})` 成功：原会话 `session_6ca84f6b88abea9e26dc204f33758878`、revision 61、durable/host、`canContinue=true`，持有人仍为原 Codex 聊天。此次只读验收未新增业务节点或推进 revision。

两处现存技能根目录 `.codex/skills` 与 `.agents/skills` 各六包已先备份至 `.data/backups/skills-pre-schema25-20260907-7b392fd8/{codex,agents}`。旧文件全部匹配仓库历史，无不明定制；使用仓库安装器升级后，24/24 文件 SHA-256 与源版本一致，文件集合无额外或缺失。实际内容变化为 progress 和 relay 技能。

部署时新启动的 stdio 进程公布 takeover 必填字段 `sessionId/clientRequestId/transferCode`，但当前宿主缓存仍显示旧工具定义。文件安装和服务升级不等于已运行 bridge 自动重载：旧聊天需重连 MCP 后再使用新版接手入口，技能在下一轮重新加载；未为此批量停止宿主或其他项目进程。

随后用户在本对话提供原 ZCode 聊天的现场结果并确认恢复正常：用户从工作台签发指令，ZCode 消费成功后查询同一手腕工作会话，revision 从 41 经授权/接手推进到 43，`canContinue=true`、`bound/host/durable`，持有人与 takeover 节点均指向该 ZCode 宿主会话。反馈明确未重新 init、未改代码、尚未补记成果。本记录来源是用户转述的原宿主结果，不是主会话另读业务仓库或重新执行转交；后续记录必须使用最新平台 revision，不沿用 41。

## 启动器数据目录修复（2026-09-06）

启动器现在把解析后的 `DataDirectory` 通过 `--data-directory` 传给服务，锁、日志和数据库使用同一目录。此前该参数未传给服务，服务始终读取 AppData。启动成功前，启动器通过浏览器会话核对磁盘与接口的项目 ID 集合，并验证每个已有项目详情；仅首页 HTTP 200 不再算验收通过。

本机原 AppData 可读数据库有 6 项目、19 运行，但监听服务返回空列表，锁记录与监听进程不一致。已生成并验证 SQLite 一致性备份，恢复到本仓库忽略目录 `.data/service`，保留原 AppData 数据；本机 `.data/service-directory.txt` 保存启动目录，显式 `-DataDirectory` 优先于此文件。该文件及服务数据不入 Git，不随代码推送到其他机器。不要删除 `.data`，它在本机承载正式服务数据。

重启后已核对 6 个项目的列表及详情。此修复明确服务数据位置并检测不一致，不宣称已查明 Windows 文件视图分离的底层原因。

验证：原 `.cmd` 入口再次重启后仍返回全部 6 个项目，当前聊天恢复原 session、revision 52、durable 绑定；`npm test` 339/339 通过（包含 Phase 0 与新增数据不一致/详情失败回归），无失败或跳过。

## 2026-09-05：项目列表突然为空

页面显示首次使用引导，但原数据库中仍有 6 个项目、17 条工作会话记录，SQLite 完整性检查通过。运行中的 `/api/v1/dashboard` 却返回 `projects: []`。

通过 Windows 文件句柄核对，服务进程打开的 `cockpit.db` 与该路径当前指向的文件具有不同文件 ID：前者主文件仅 4 KB，后者约 2.4 MB。`service.lock` 也出现同路径、不同文件 ID 的情况。主文件大小本身不能判断 SQLite 数据量，因为最新数据可能仍在 WAL 中；本次判断同时依据文件 ID、数据库查询和接口结果。

直接原因是运行进程持有旧文件，未读取路径当前指向的数据库。文件曾发生替换或重绑定；现有证据不能确定执行者、具体操作及时间，不应归因于某个 Agent，也不能当作已证实的数据库损坏或项目删除。

恢复时使用 SQLite backup API 创建包含已提交 WAL 数据的一致性备份，验证备份完整性及记录数量后，停止已核实身份的旧服务并重新启动。首次重启因旧锁获取失败而退出；确认进程退出及锁文件已不存在后再次启动成功，没有手工删除数据库或日志文件。

恢复后接口返回全部 6 个项目；浏览器项目列表、项目详情及 ugk-cockpit 的 46 个历史节点正常显示。原会话仍为 active，revision 49。此次没有修改业务代码或重新 init。

## alpha.36 升级验收（2026-09-05）

新增 schema 22 前使用一致性备份，停止经启动器核验的旧服务后迁移。26 张既有业务表前后内容摘要完全一致，6 项目/17 运行/25 任务/124 进展/21 接力保留，完整性和外键检查通过。备份位于 `%LOCALAPPDATA%\UGK Cockpit\backups\cockpit-before-durable-bindings-2026-09-05T04-32-17-497Z.db`。

服务升级不等于宿主已经加载新版 MCP 代码。原 Codex bridge 停止后曾返回 `Transport closed`；随后原聊天重连成功，经用户明确确认建立 `durable` 绑定，再次空参数 context 查询保持 `bound`、active、revision 49。不能用独立脚本调用成功代替原聊天验收。支持稳定宿主元数据的新版 bridge 使用数据库绑定，首次历史关联与不支持宿主的边界见 [会话身份与中断恢复](CONVERSATION_DURABILITY.md)。

12:47 最终迁移至 schema 23，先生成 `cockpit-schema-22-before-23-2026-09-05T04-47-06-404Z.db` 一致性备份；迁移前后 27 张既有表摘要完全一致，期间新增的进展也保留（125 条）。当前服务 PID 50588，项目列表与详情可读，完整性及外键检查通过。

</details>
