# UGK Cockpit

UGK Cockpit 是本机运行的 AI 开发工作台。打开项目就能查看谁在工作、改动保存到了哪里、哪些事情需要处理，以及换聊天后如何继续。

## 当前开发版本

`0.1.0-alpha.69` 已随 [PR #33](https://github.com/mhgd3250905/ugk-cockpit/pull/33) 合入主线，尚未发布。它保护工作副本中的本地文件，防止合并时写错工作线或推错仓库，并修复会话中断后的恢复问题。详见[阶段记录与验证结果](docs/PHASE1_VERTICAL_SLICE.md)。

| 想确认什么 | 去哪里看 |
| --- | --- |
| 这份源码的开发版本 | 根目录 [VERSION](VERSION) |
| 可下载安装的版本 | [GitHub Releases](https://github.com/mhgd3250905/ugk-cockpit/releases)。截至 2026-12-12，最近一次预发布为 [alpha.68](https://github.com/mhgd3250905/ugk-cockpit/releases/tag/v0.1.0-alpha.68) |
| 本机现在运行的服务 | 打开 [服务状态](http://127.0.0.1:41737/health)，查看 `version` |
| 当前聊天能否继续已有工作 | 让 Agent 调用只读的 `ugk_work_context({})`，核对项目、会话与 `canContinue`。已经拿到接力指令时直接按指令恢复 |

## 让 Agent 帮你安装

把仓库地址和下面的安装请求发给 Codex 或 ZCode。

> 帮我按照 docs/AGENT_INSTALL.md 安装 UGK Cockpit，包括全部技能、MCP 连接和本机服务。验证完成后，带我开始使用。

已有程序目录时，先核对 [安装说明](docs/AGENT_INSTALL.md)，再运行对应宿主的命令。需要 Git 和 Node.js 24，最低 24.15.0（`>=24.15.0 <25`）。

| 宿主 | 完整安装或更新插件 | 仅启动或复用服务 |
| --- | --- | --- |
| Codex | `npm run setup:codex` | `npm run setup:codex -- --start-only` |
| ZCode | `npm run setup:zcode` | `npm run setup:zcode -- --start-only` |

完整安装入口面向 Windows 与 macOS。Linux 缺少原生文件夹和图片选择器，无法添加项目或选择本地头像。Antigravity 的全局登记、可选项目插件及其他宿主限制见[宿主支持清单](docs/MCP_HOST_SUPPORT.md)。

## 启动、更新与验收

升级前先等提交和推送等操作结束，核对实际数据目录并做好一致性备份。服务运行时不要覆盖数据库或其配套文件。

**Windows 已有安装** 在已准备好依赖的 Cockpit 程序目录双击 `launch-cockpit.cmd`。它默认先构建网页，核实已有服务身份后再替换服务，并检查原数据目录中的项目。构建失败时旧服务继续运行。

**macOS 已有安装** 运行 `./launch-cockpit.sh`。它可以复用匹配的服务，缺少网页产物时才构建。更新源码时按[版本与更新管理](docs/VERSIONING.md)完成依赖安装、网页构建和服务切换。

1. 打开 [本地工作台](http://127.0.0.1:41737)，刷新网页，核对服务版本、已有项目列表、详情和历史。出现空列表或目录不符时先按[本机服务恢复](docs/LOCAL_SERVICE_RECOVERY.md)排查。不要清库、重新接入或重新添加项目。
2. 启动器只切换工作台服务和网页。要更新 MCP 和 Skills，运行上表对应的完整安装命令，再让宿主重新加载插件，验证当前聊天的工具调用。已有工作会话不需要重新 init。

## 日常使用

- **首次接入**　在工作台选择项目文件夹，点“交给 AI”，将指令发到该项目的聊天。已有本地改动会保留，接入之前的成果不会自动归属给新 Agent。
- **换聊天继续**　在原聊天准备接力，再把完整指令交给目标聊天。接入、接力和授权转交指令包含一次性授权码，已知项目目录时还会显示本地绝对路径。只发给目标项目的指定聊天。指令不包含本地 API token。
- **原聊天无法继续**　由用户在工作台授权转交。目录相同不能证明聊天身份。接力过期、转交冻结和旧回执处理见[会话身份与中断恢复](docs/CONVERSATION_DURABILITY.md)。
- **更换代码位置后无法接入**　重新选择并确认同一路径。若提示有未接手的旧邀请，先核对数量和位置，再决定是否撤销。确认完成后可以在原弹窗生成新指令。已接入的会话不在撤销范围内。
- **交付或审核**　[工作说明](docs/SUBMIT_NOTES.md)可以附上 PR 或提交号，发布说明不会自动上传代码或结束会话。另行授权的[代码送审与合并](docs/UNIFIED_SUBMIT.md)有独立的审核与推送检查。只有真实接入回执才在[工作线时间线](docs/WORK_LINE_TIMELINE.md)显示合流。

## 配套 Skills

| 用途 | 入口 |
| --- | --- |
| 使用帮助、检查已发布版本、[审核开放 PR](docs/OPEN_PR_REMINDERS.md) | `$cockpit`、`$cockpit-update`、`$cockpit-pr-audit` |
| 接入项目、登记进展、换聊天继续 | `$cockpit-init`、`$cockpit-progress`、`$cockpit-relay` |
| 发布工作说明、收束当前阶段、结束并交接 | `$cockpit-submit`、`$cockpit-closeout`、`$cockpit-handoff` |

只有进展登记可在有效 Git 检查点后自动触发。收束、接力、发布说明与结束均需用户显式选择。收束会先核对来源、完整工作区与验证证据，保存本地提交，有条件时登记一次非终态进展。选择已完成的交接时可一并收束。提交、测试通过或关闭服务都不会自动结束工作会话。

版本检查只读 GitHub 已发布版本。独立 PR 审核使用 Git 和 GitHub CLI，评论、提交评审及合并仍需明确授权。主项目的代码审核由项目页复制的审核指令驱动。

## 本地开发与验证

在已有服务运行时请先核对端口和数据目录。需要独立开发预览时使用隔离数据目录，避免与现有服务争用端口。安装依赖使用 `npm ci`，`npm run serve` 会构建网页并启动服务。直接运行 `node src/main.mjs` 时可以传入 `--data-directory` 指定绝对路径。

手动接入 stdio 时使用 `node <仓库绝对路径>/src/mcp/main.mjs`。本地调试入口为 `npm run mcp`。仅需传统独立技能时可使用 `npm run install:skills:codex` 或 `node scripts/install-cockpit-skills.mjs --target <技能目录>`，已有同名安装先核对来源，避免重复安装。

日常执行 `npm run test:quick` 和受影响的定向测试，例如 `npm test -- test/setup-codex.test.mjs`。网页变更另运行 `npm run build:web`。主线和 PR 的 Windows CI 会在快组和构建通过后执行两个完整分片，包含 Phase 0。详见[测试入口](docs/TESTING.md)与 [CI 配置](.github/workflows/ci.yml)。

## 维护资料

- [路线图](docs/ROADMAP.md) · [产品语言规范](docs/PRODUCT_LANGUAGE.md) · [前端设计规范](DESIGN.md)
- 历史设计与验收记录包括[工作台反馈](docs/WORKBENCH_FEEDBACK.md)、[详情页方案](docs/DETAIL_PAGE_REDESIGN_PLAN.md)、[视觉验收](design-qa.md)及[简约界面审核](docs/MINIMAL_UI_BRANCH_REVIEW_2026_10_02.md)。
- [早期会话恢复计划](docs/SESSION_CONTEXT_RECOVERY.md)仅供追溯。各版本变更、试验和失败记录统一保存在[阶段台账](docs/PHASE1_VERTICAL_SLICE.md)。
