# 测试整理记录（2026-10-03）

目标是减少重复覆盖、重复准备和日常等待，同时保留能检测真实错误的回归。没有设定测试数量或覆盖率指标，也没有把慢测试藏到发现范围之外。

## 取舍依据

相同入口、状态前提、失败模式和关键副作用已经被另一条测试覆盖，才删除重复用例。保留测试缺少的独有断言先补齐；不同入口的必要联通检查仍保留。纯源码检查只删除被更强断言直接蕴含的部分，权限、幂等、出界和未知回执规则保留。

初次完整运行有 926 项，耗时 2313.63 秒（38.56 分钟）：918 通过、1 项测试夹具清理失败、7 项跳过。这是耗时对照，不是通过证据。测试 body 合计 2260.47 秒；371 个小于 100ms 的用例合计 1.95 秒，143 个至少 5 秒的用例占 body 时间 76.15%。最大的三组是交付接收 424.78 秒、交付 Git 操作 186.15 秒、工作副本生命周期恢复 141.44 秒。单纯删除许多快断言不能解决主要等待。

耗时清单由 TAP 日志生成；924 项能映射到声明，另 2 项旧 PR helper 名称明确列为未知。原日志、统计、定向记录和本轮完整结果保存在本地忽略目录 `.data/pr-reminder-verification/`，不纳入仓库，也不当作 CI 证据。

## 已裁撤的重复覆盖

删除 9 个顶层测试声明，不新增替代测试来凑数量。另删除 13 个被更强断言直接包含的重复断言。

| 删除或合并的用例 | 保留的检测能力 |
| --- | --- |
| `audit-2026-09-26-workspace-create-race` 的顺序重放 | [workspaces](../test/workspaces.test.mjs) 保留同命令重放、路径对等、Git 创建一次及空间单行；并发不同载荷的真实缺陷测试仍保留。 |
| `repository-config-guard` 的 worktree config `true` 单独用例 | [同文件](../test/repository-config-guard.test.mjs) 的布尔拼写矩阵含相同 `true` 前提、local scope 看不到驱动及 filter 拒绝断言。 |
| `audit-2026-09-26-index-lock-release` 的普通释放再获取 | [audit-2026-09-09](../test/audit-2026-09-09.test.mjs) 原本覆盖同一路径，补入锁文件 ENOENT；释放失败不掩盖业务错误的独有用例继续保留。 |
| `audit-2026-09-26-conflict-delivery` 的纯夹具自验 | [同文件](../test/audit-2026-09-26-conflict-delivery.test.mjs) 实际拒绝用例直接验证无 marker、unmerged paths、冲突正文和 UU 状态，然后检查拒绝没有改写代码。 |
| `submit-notes-view` 的第二套分页/状态 HTTP 流程 | [submit-notes-http](../test/submit-notes-http.test.mjs) 保留三状态计数、过滤后的分离分页、末页、状态恢复、CAS、鉴权及幂等重放。 |
| `submit-notes-view` 的第二套工作说明时间线 HTTP 夹具 | [project-timeline-work-lines](../test/project-timeline-work-lines.test.mjs) 保留来源工作线、固定时间/节点 revision、无合流及无重复；已有 [HTTP 测试](../test/submit-notes-http.test.mjs) 补真实创建/状态更新到详情时间线的联通证据。 |
| `audit-2026-09-28-note-status-notice` 的原请求字段检查 | [submit-notes-view](../test/submit-notes-view.test.mjs) 已含相同 expectedRevision / handlingNote 字段断言；notice 构造和视图调用的独有测试保留。 |
| `audit-2026-09-27-skill-declared-workspace` 的 init schema 前提 | [declared-workspace](../test/declared-workspace.test.mjs) 四入口 schema、init 公布的四个必填字段与真实 init 调用，以及 [mcp-stdio-protocol](../test/mcp-stdio-protocol.test.mjs) 严格 schema 检查保留；skill 指令的准入规则仍验证。独立复核发现必填字段断言独有，已迁入保留用例，没有删掉该契约。 |
| `project-view` 的独立归一化用例 | [同文件](../test/project-view.test.mjs) 通过实际读取偏好的消费入口逐项覆盖原 11 个输入，存储 key 和存储隔离检查保留。 |

更弱的重复断言来自 `cockpit-skills`（11 条）、`workspace-action-recovery-ui`（1 条）和 `audit-2026-09-28-detail-poll-coverage`（1 条）。工具映射、针对成功操作的 commit/次数约束、完整 POST 序列化、刷新覆盖的调用次数均保留。

## 已删除的重复准备和流程

- [delivery-ops](../test/delivery-ops.test.mjs) 只创建一次 seed，以普通文件复制为每个用例提供独立的 bare、主目录和来源目录，用 argv 重写各自远端；没有共享对象目录、hardlink、数据库或工作区状态。身份 fallback 用最小真实 Git 目录，原配置来源和缺失 include 前提保留。相关准备命令从 301 条降到 58 条，减少 243 次 Git 启动，业务 Git 操作和断言不变。
- [delivery-intake](../test/delivery-intake.test.mjs) 在同一个用例中复用首次登记的不可变 sourceId，删除 9 次重复登记。显式的未知/歧义准入每次仍真实探测，预检的 source/target 身份、内容和权限重新核验仍调用真实实现。历史损坏 preflight 行的用例在新预检有效入库后停止，不再重复其它用例已经覆盖的保存/推送全链；新行 JSON、命令 committed 和旧损坏行原样保留均断言。
- [integration-service](../test/integration-service.test.mjs) 三项 journal/CAS 测试使用真实本地提交和公开 createSubmission API 准备待审事实，不重复自动提交/推送全链。真实主目录配置探测、会话和写权限前提保留。默认完整提交、审核、合并、推送、部分失败及崩溃流程仍在其它用例中执行。
- [recovery](../test/phase0/recovery.test.mjs) 从循环 50 轮、100 次子进程退出改为每个独立事务边界一次真实退出：5 个开始边界和 6 个结束边界。新增退出后的 rows/snapshots/lease/journal/receipt 事实检查和完全相同的二次重放，再检查完整性与外键，没有用抛异常替代进程终止。
- [concurrency](../test/phase0/concurrency.test.mjs) 保留 5 种跨进程竞争性质，从 500 次进程启动改为 40 次。8 个独立数据库连接全部 ready 后才统一 go，检查选举只有一个赢家、相同命令只有一条记录、CAS 及不可变结束回执。失败清理等待所有子进程真正 close，避免清理与持有数据库的子进程竞争。

上述是真正删除重复工作，既不跳过断言，也不扩大超时、加重试掩盖失败。遗留迁移、真实 SIGKILL 恢复、所有权隔离、路径出界及恶意 Git 配置的独有用例继续进入全量发现。

## 消除旧夹具的不确定前提

两文件并行验证在旧 [audit-2026-09-11](../test/audit-2026-09-11.test.mjs) 的 `fixture sanity: status itself runs the filter` 前提失败时停止，产品创建逻辑尚未执行。独立临时目录的对照证明：明确缓存为 6 字节的索引遇到 8 字节工作文件，真实探测可以报告修改而不执行 clean filter；同一目录的 `hash-object --path` 仍能执行原过滤器。将内容保持 6 字节并明确改变修改时间后，实际探测执行过滤器，产品准入随后拒绝且不再写 marker。该证据解释原断言依赖索引状态的机制；失败现场没有保存索引，不把控制样本当作现场状态取证。

夹具改为等长内容及明确不同的修改时间，准备 Git 与产品使用相同的隔离环境。原过滤器命令、真实探测、`probeWasCalled=false` 和拒绝后 marker 不存在的断言均保留，不删安全测试，也不改变产品门禁或添加睡眠重试。该文件定向 10/10 通过；被中断的两轮完整运行（必填字段断言补漏、此夹具前提失败）均不计通过。

## 运行规则与验收

[AGENTS.md](../AGENTS.md) 与 [TESTING.md](TESTING.md) 对齐：日常快组加受影响测试，网页改动另构建；普通本地功能验证和 commit 不自动触发全量。CI、合并/发布前，以及裁撤测试/编排改变的统一验收才运行完整套件。未改变的候选复用已有证据，不重复 Phase 0。

完整套件使用 Node 原生自动发现和两个隔离文件进程；文件内部保持串行。每个用例仍在一套完整门禁中执行一次。各 HTTP 夹具使用独立临时数据和 port 0，插件/安装夹具使用临时 home，启动器固定端口测试只属于一个文件；不同时启动两套完整测试。

编排验收已确认当前 141 个测试文件仍被发现，且没有空文件。真实临时五文件样本确认两个原生分片的并集无遗漏/重复，并确认故意失败的 worker 令完整 runner 返回 1。

最终 Windows / Node.js 24.15.0 完整门禁 `npm test -- --test-reporter=tap`：921 项、914 通过、7 项平台跳过、0 失败、退出码 0，1392.44 秒（23.21 分钟），包括 Phase 0。259 个运行时、网页、测试、脚本和版本文件的 SHA-256 清单摘要为 `f20d7574750f348397415a104e4e6fbd43ced031cc974bbd95a29518a406e877`，开跑至服务更新后核对一致；构建与日常快组也通过。此前失败或中断的运行不计通过，没有再执行独立 Phase 0。

完整运行的本机实测从 38.56 分钟降到 23.21 分钟，减少约 39.8%。前后候选含功能补充和测试整理、文件并行度由一变二，机器负载也未控制，因此这是实际等待对照，不是受控性能基准；926 与 921 的总数差不能当作删除条数，本轮确实删除的是上述 9 个声明。

定向覆盖、快组、发现清单、完整 TAP、指纹及 `test-cleanup-result.json` 留在本地忽略目录。网页正式构建 2615 模块通过，保留原有大 chunk 提示；本机服务 alpha.67 的项目与会话核对见[恢复记录](LOCAL_SERVICE_RECOVERY.md)。未提交本地日志或快照，也未把本机结果写成远端 CI 通过。

最终文档收口的快组为 149 项 / 148 通过 / 1 项平台跳过 / 0 失败，7.92 秒、退出码 0；版本定向 1/1、8 份文档的 131 处本地链接及差异检查通过。完整测试后的 delta 仅为文档和本地忽略目录证据，运行时、测试及编排没有变化，复用上述完整门禁，不再运行第二轮。
