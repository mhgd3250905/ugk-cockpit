# 让 Agent 安装并开始使用 Cockpit

这份说明供收到用户“帮我安装这个工具”请求的 Agent 执行。自动安装目前支持 Windows 与 macOS 下的 Codex 和 ZCode。用户不需要理解 MCP 或记住技能名。

其他宿主及聊天身份支持范围见[宿主支持清单](MCP_HOST_SUPPORT.md)。Antigravity 已适配原生逐请求身份；这不表示已有 Codex/ZCode 自动安装器可直接套用到其他宿主。

## 取得程序并安装

1. 在用户的软件目录取得本仓库。新安装可使用 `git clone https://github.com/mhgd3250905/ugk-cockpit.git`；已有目录先核对来源和状态，不能覆盖、清理或重置已有修改，也不要为了安装自动拉取合并。不要把用户的业务项目当成 Cockpit 程序目录。
2. 检查 Node.js（要求 Node.js 24，最低 24.15.0，即 `>=24.15.0 <25`）、Git 和当前宿主。Codex 需要支持 `codex plugin` 的 CLI；ZCode 使用其安装包自带的 CLI 与原生插件接口。缺少依赖时由 Agent 使用当前环境允许的官方安装方式准备；需要系统权限时说明具体缺失项。不得声称下载仓库即安装完成，也不能把 Codex 的配置格式套用到 ZCode。
3. 在 Cockpit 程序目录执行当前宿主的命令：Codex 使用 `npm run setup:codex`，ZCode 使用 `npm run setup:zcode`。安装器启动或复用服务，核对数据库文件身份、可见项目列表和逐项详情，再通过宿主原生接口安装包含全部技能和 MCP 配置的插件。桥接进程由宿主启动，不要另起一个终端里的 stdio 进程作为“连接成功”的证明。
4. 按安装结果处理当前宿主连接。发现并真实调用 `ugk_work_context({})`；若宿主尚未加载插件，重连或开启新聊天后完成这一项。响应没有工作会话不代表安装失败，不能为验收而 init。若用户提供接力码，直接遵循 `cockpit-relay` 恢复，不先用 context 阻挡。
5. 加载统一入口 `cockpit` Skill，告诉用户“现在可以让我打开工作台，或介绍如何开始”。工作台左侧“使用指南”介绍全部九个技能的场景和可复制说法，包括手动检查更新与独立 PR 审核；用户也可直接问“各个技能怎么用”或“接力和结束有什么区别”。只给当前所需的下一步，教程咨询不执行示例中的业务动作。

新安装可在克隆命令中加 `--depth 1`。安装和运行不依赖完整 Git 历史，浅克隆通常也可正常获取后续更新；需要查看旧版本或处理较复杂的历史时，在程序目录执行 `git fetch --unshallow` 补全历史。升级前仍需核对本地修改和版本，浅克隆不改变这些要求。

## 手动检查与更新

安装包含 `cockpit-update` 的插件后，用户可在项目聊天中调用 `$cockpit-update`。它把插件内的 `VERSION` 与 GitHub 已发布的 release 比较并展示说明，不检查未发布的 `main` 提交，也不拉取代码、安装插件或重启服务。首次发布这个技能时，旧版用户无法调用它，仍需从 [GitHub Releases](https://github.com/mhgd3250905/ugk-cockpit/releases) 手动获知；之后的完整人工升级步骤见[版本与更新管理](VERSIONING.md)的“用户手动更新”。

升级的是 Cockpit 程序和宿主插件，不是用户正在管理的业务项目。Codex/ZCode 安装器不会自动切换程序版本；发现服务与程序目录版本不匹配时会停止，不会替换运行中的服务。先按版本更新文档完成精确服务切换和数据核验，再执行本节的 `setup:codex` 或 `setup:zcode`。不得用重新 init、清库、重加项目或强制覆盖解决升级问题。

Windows 已准备好目标代码和依赖时，运行 `launch-cockpit.cmd` 会先构建网页，再按[本机服务恢复流程](LOCAL_SERVICE_RECOVERY.md)切换服务并核对已有项目。它和 `--start-only` 都不会更新宿主插件。要让当前聊天使用新工具和技能，完成对应的完整安装后重新加载插件并实测。

版本号、版本说明、检查范围和发布门禁见[版本与更新管理](VERSIONING.md)。

## 命令

```sh
# Codex 完整安装
npm run setup:codex

# ZCode 完整安装
npm run setup:zcode

# 仅检查并展示待执行步骤（按当前宿主选择）
npm run setup:codex -- --dry-run
npm run setup:zcode -- --dry-run

# 以后启动工作台，正常运行时直接复用（按当前宿主选择）
npm run setup:codex -- --start-only
npm run setup:zcode -- --start-only
```

这些命令在 Windows PowerShell 与 macOS/Linux 终端中相同。自动安装入口按 Windows 与 macOS 验收。Linux 上安装器可执行，原生文件夹和图片选择器尚未实现，无法添加项目或选择本地头像。

**复用运行中的服务时，安装器不会重新构建网页。** 从停止状态启动时，完整的 Codex 安装会构建网页。ZCode 和两种宿主的 `--start-only` 入口仅在 `dist/web/index.html` 不存在时构建。更新源码后若界面仍旧，先核对实际提供网页的程序目录与构建产物。仅凭 `/health` 返回的版本号无法判断浏览器加载了哪次构建。升级步骤见[版本与更新管理](VERSIONING.md)。

安装器的 `host_verification_pending` 表示程序、插件和本机服务已准备好，当前聊天的实际工具调用仍需验证。不要把它转述为全部可用。最后向用户分别确认网页可用和聊天工具可用；尚缺的一步明确说明。

Codex 和 ZCode 的安装及 `--start-only` 结果提供 `dataDirectory`，表示安装器选用并核对的数据目录。Windows 默认位置为 `%LOCALAPPDATA%\UGK Cockpit`，macOS 为 `~/Library/Application Support/UGK Cockpit`，Linux 为 `$XDG_DATA_HOME/UGK Cockpit`（未设置时为 `~/.local/share/UGK Cockpit`）；程序目录已有 `.data/service-directory.txt` 时，安装器优先使用其中的绝对路径。`--data-directory` 是直接运行 `node src/main.mjs` 时使用的参数，`setup:codex` 和 `setup:zcode` 不接受它。升级前核对原数据目录，目录不符时按[本机服务恢复](LOCAL_SERVICE_RECOVERY.md)排查。

macOS 补充：ZCode 安装器会自动定位 `/Applications/ZCode.app`（或 `~/Applications/ZCode.app`）内的 CLI，定位失败时按提示设置 `ZCODE_CLI_PATH`；系统文件夹选择器使用 macOS 原生对话框，首次弹窗可能需要允许终端/宿主控制“系统事件”或出现在前台。

alpha.41 修复插件输出目录解析对 Windows 环境变量的无条件依赖。可用绝对路径 `UGK_PLUGIN_OUTPUT_ROOT` 指定插件输出根目录；它不改变服务数据目录。ZCode CLI 路径解析支持 POSIX 无扩展名程序及经 Node 启动的 JS 入口。这些修复加上后续的 macOS 数据目录、原生选择器与宿主定位支持，构成当前的 macOS 安装路径；宿主聊天内的实际工具调用验收状态见下方验收记录。

## 脚本存活检查

可执行以下免认证检查；也可将安装结果中 `serviceUrl` 的路径替换为 `/health`：

```sh
curl http://127.0.0.1:41737/health
```

响应包含 `status` 和 `version`。该端点只用于确认服务存活与版本，不代表已有项目和数据库核对通过，也不替代宿主实际工具调用验收。免认证的存活检查只有 `/health`；`/api/*` 接口全部受认证保护，不用于存活检查。

## 已有安装与故障

旧版手工安装的同名 Skills 或 MCP 配置可能与插件重复。安装器发现冲突时会保留原配置并停止插件注册。先解释当前仍可使用旧安装，再提出有备份的迁移方案；不能自动删除、覆盖或使用 `--force` 掩盖冲突。MCP 不支持稳定聊天身份时，不能伪造身份或保证工作写入可用。

已运行服务版本不兼容、端口被占用或项目数据核对失败时，不能通过重启、清库、重新 init 或重新添加项目解决。按 [本机服务恢复](LOCAL_SERVICE_RECOVERY.md) 处理。安装器不会替换正在运行的服务；升级程序与迁移旧安装需要单独完成。

程序目录用于后续启动和维护，生成的插件目录用于 MCP 启动；安装后不能当成临时下载随手删除。数据库不打包到插件中，卸载插件不等于删除工作记录。当前没有发布到 npm，也没有宣称上述范围外的 Agent 或系统已通过安装验收。

## 维护者验收

构建入口 `node scripts/build-codex-plugin.mjs <输出目录>` 与 `node scripts/build-zcode-plugin.mjs <输出目录>` 从相同的仓库技能和 MCP 源码生成对应宿主的独立插件；不复制数据库、凭据、Git 或 node_modules。两宿主使用各自的输出目录，不能共用同一个安装源。插件内容版本来自 `VERSION` 和内容摘要，同内容重复构建可复用，不覆盖被改动的产物。清单源位于 `packaging/ugk-cockpit`，其本身不是可直接安装的成品。

清单模板的 `0.1.0` 是占位值；构建器用 `VERSION` 替换并附加宿主与内容摘要。发布版本更新应修改版本事实源，不手动修改生成插件或把模板值当成已安装版本。

ZCode 使用 `.zcode-plugin/plugin.json` 声明插件，marketplace 使用其兼容的 `.claude-plugin/marketplace.json` 与相对路径字符串来源。安装器调用 ZCode 原生插件接口，不伪造缓存与安装记录。ZCode 会给插件 MCP 添加宿主自己的命名空间；验收时按工具能力找到 `ugk_work_context`，不要因展示名称与 Codex 不同就重复添加独立 MCP。

ZCode 安装器优先使用已提供的 `ZCODE_CLI_PATH`，也可从 PATH 或正在运行的 ZCode 安装位置定位其内置 CLI。若未定位到程序，先打开 ZCode 再试；Agent 也可将该变量设为已核实的 CLI 文件位置。它只决定使用哪个程序，不携带凭据。ZCode 的 `plugins` 命令当前没有 install 子命令，因此安装器使用其原生 app-server 插件管理接口；不能改写为猜测的 `zcode plugin install` 命令。日常 `--start-only` 不需要重新定位或安装宿主插件。

维护者需验证隔离 Codex 配置中的真实安装与重复安装、仓库外 MCP 初始化、完整测试和真实宿主工具调用。完整 `npm test` 已覆盖 Phase 0，无需重复运行。项目目录与聊天身份以实际宿主返回的结果为准。

Codex 原生插件安装方式依据本机 `codex plugin --help` 与 [OpenAI 插件文档](https://learn.chatgpt.com/docs/plugins)。

## 历史验收

<details>
<summary>查看早期安装与发布记录，仅适用于所列版本和日期</summary>

### 2026-09-14 PR #14 返修与主线复审

固定提交 `c3d6bddfa567690b238076922b6420cec6988897` 修复了启动测试的数据目录隔离、启动成功前的项目数据核对及 Windows 下 ZCode 路径测试。macOS 启动器的显式 `UGK_COCKPIT_DATA` 优先于保存目录；复用先检查 health 状态与版本，复用和新启动两条路径都核对磁盘记录、服务项目列表及全部详情。数据不一致时拒绝成功并引导恢复，不替换已有服务或清库。

分支报告（macOS Apple Silicon / Node.js 24.21.0）：全量 `npm test` 593 项、586 通过、0 失败、7 跳过；Phase 0 97/97、构建与差异检查通过。main 独立复审（Windows / Node.js 24.15.0）：同一提交全量 593 项、586 通过、0 失败、7 跳过，1634.864 秒；Phase 0 97/97、构建与差异检查通过。两平台跳过项不同：Windows 跳过 POSIX 启动器与 macOS 现场探测，macOS 跳过 Windows 专属用例；不把跳过算作现场验收。

alpha.45 主线收束仅更新版本、文档与失败提示文字；最终验证见[阶段记录](PHASE1_VERTICAL_SLICE.md)。本轮没有在 main 本机安装或更新插件，也没有完成 macOS 真实聊天 `ugk_work_context` 调用与原生对话框人工点选，以下初版现场记录继续保留这些边界。

### 历史：2026-09-14 macOS 初版现场验收

PR 分支初版 `79ff3a7` 报告的 macOS（Apple Silicon、Node.js 24.21.0、Codex CLI 0.142.5、ZCode 宿主随带 CLI）现场结果：

- `setup:codex` 与 `setup:zcode` 的 `--dry-run` 与真实安装均通过：ZCode 自动定位 `/Applications/ZCode.app` 内置 CLI，Codex 使用 PATH 上的原生可执行；两宿主都返回 `pluginInstalled: true` 与 `host_verification_pending`，复用了正在运行的本机服务并核对了数据目录与项目数据。
- 服务数据目录默认落在 `~/Library/Application Support/UGK Cockpit`；分支报告已完成真实启动、停旧启动与空项目数据核对。初版启动器尚缺成功前的自动项目核对及显式数据目录优先级，已由上述返修补齐，不能将返修行为写成初版已完成的证据。
- macOS 原生文件夹/图片选择器（osascript）已按与 Windows 相同的取消与超时契约实现，并有隔离夹具测试覆盖成功、取消、超时与非 GUI 失败映射；浏览器内真实对话框的人工点选验收仍待完成。
- 测试：`npm test` 全量 591 项中 584 通过、0 失败（其余 7 项为 Windows 启动器专属用例，按设计跳过）；`npm run test:phase0` 97/97。修复了三处夹具在 POSIX 临时目录（`/tmp`、`/var` 为符号链接）下被路径授权按 `REPARSE_POINT` 拒绝的既有失败。
- 尚未执行：用户在新聊天中对已安装插件的真实 `ugk_work_context` 调用验收。这一步不能由隔离安装或命令行初始化替代，完成前 macOS 安装状态停留在 `host_verification_pending`。

### 2026-09-09 Codex 本地验收（发布前历史）

Windows、Node.js 24.15.0、Codex CLI 0.144.4 的隔离配置中，真实安装、重复安装、版本更新和 MCP 注册均已通过。完整安装入口复用了本机已有服务并核对项目数据，没有替换用户现有配置；统一入口也被 Codex 的提示词预览发现。

`npm test` 通过 466 项；新增测试文件及后续调整另外按安装专项复验，17 项全部通过；`npm run test:phase0` 通过 97 项。生成插件清单和入口 Skill 验证通过。首次启动编排另由真实子进程、随机端口和一个已有项目的数据库夹具验证。

尚未执行用户真实新聊天中对新插件的工具调用验收；这一步不能由隔离安装、MCP 列表或命令行初始化替代。本轮未发布远端，也未迁移用户已有手动安装。

### 2026-09-09 ZCode 本地验收（发布前历史）

Windows、Node.js 24.15.0、ZCode CLI 0.16.5 的隔离用户目录中，原生安装、重复安装和同一安装源的版本更新均已通过；宿主返回全部 7 个 Skills 和已启用的插件 MCP。完整安装入口复用了已有服务并核对项目数据，日常启动入口的只读检查通过，没有修改用户真实 ZCode 配置。

`npm test` 通过 469 项；ZCode 安装与打包专项按最终修改复验，10 项全部通过；`npm run test:phase0` 通过 97 项。共享的 Codex 打包测试与统一入口 Skill 验证通过。

ZCode 新聊天中对已安装插件的实际工具调用仍待验收。本轮只形成本地实现与提交，未发布远端，也未在用户真实配置中安装或迁移插件。

### alpha.40 发布及现场反馈

上述两次本地验收后，Codex 与 ZCode 安装实现已推送；`v0.1.0-alpha.40` 预发布指向 `b31618c51dbc7752d0d6302ca6059dbe3539a9af`。用户反馈另一台 Windows 机器上的 ZCode 安装成功，全部七个技能与 MCP 已安装，自动定位宿主和预览步骤可用；这是用户转述的异机结果，不作为开发方已独立验证该聊天全部业务操作的证明。

alpha.40 修正 Node 版本范围及实际数据目录输出，并新增工作台使用指南和对话式技能说明。Windows / Node.js 24.15.0 下全量 478/478、Phase 0 97/97、安装及版本专项 24/24、网页构建和桌面交互验证通过。本机正式服务随后重启至 alpha.40，7 个已有项目及全部详情正常，用户确认指南页面无问题。未迁移本机已有手工技能或批量重启宿主；其他机器仍需更新程序及插件并完成当前聊天调用验收。

</details>
