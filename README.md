# 嘉立创 EDA 专业版 · ACP Agent Bridge

**v0.3.10** · [快速开始](#快速开始) · [工作台](#工作台) · [架构与工具](#架构与工具) · [版本演进](#版本演进)

在嘉立创 EDA 专业版（EasyEDA Pro / JLCEDA Pro）右侧面板中，直接向本机的 AI Coding Agent 提问。扩展读取当前选区和图纸，Node.js Bridge 通过 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 与外部 CLI 对话。支持 MCP 的 Agent 还能查询图纸、定位图元、预览 PCB 调整，并在授权后执行操作。

例如，框选一颗电阻，输入「结合两端网络解释这颗电阻的作用，列出相连的引脚，不要修改图纸」。需要复核时，点击选区标签回到画布定位。

> **先确认数据范围。** 默认开启「全局图纸」。本地 Bridge 不代表模型在本地运行；图纸、截图和完整链接可能由 CLI 发给外部服务。处理保密工程前，请检查 Agent 的数据策略，按需关闭全局图纸和选区附加，并检查工具权限。关闭自动附加并不会禁止 Agent 主动调用读取工具。

## 快速开始

准备 Node.js 20+、npm、嘉立创 EDA 专业版桌面客户端和一个已安装、已登录的 ACP Agent。暂时没有模型账号时，可先用内置 Mock Agent 自检。

### 1. 构建扩展

在仓库根目录执行：

```sh
npm install
npm run build
npm run pack
```

生成的安装包为 `packages/extension/build/jlc-acp-agent_v0.3.10.eext`。它只包含 EDA 扩展，Bridge 需在本机单独运行。

### 2. 启动 Bridge（二选一）

**手动启动**：运行下列命令并保持终端打开。默认地址为 `ws://127.0.0.1:49630`，可访问 [健康检查](http://127.0.0.1:49630/health) 查看状态。

```sh
npm run start:bridge
```

**Windows 静默伴随启动**：构建后运行安装脚本，立即启动无窗口监控，并注册当前用户登录自启。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-bridge-autostart.ps1
```

Companion 每 2 秒检查一次 `lceda-pro.exe`，端口空闲时启动 Bridge，目标约 3 秒内可用，实际时间取决于机器负载。全部 EDA 进程退出 15 秒后，仅停止它自己拉起的 Bridge。排查启动问题可查看 `logs/bridge-companion.log` 与 `logs/bridge.log`。移动仓库或停用前先卸载：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/uninstall-bridge-autostart.ps1
```

### 3. 导入并验证

1. 在 EDA 客户端打开「高级 → 扩展管理器 → 导入」，选择上面生成的 `.eext`。为 **ACP Agent Bridge** 勾选「在顶部菜单显示」。
2. 打开原理图或 PCB，按 `Alt+A`，或选择「ACP Agent → 打开 ACP 面板」。
3. 在顶栏选择 Agent 并连接。用 Mock Agent 发送 `/ask` 可验证流式回复和方案卡片；切换到真实 Agent 后，选中图元，核对摘要再提问。

升级时请重新构建、打包、覆盖导入并重启 Bridge。若面板未连接，先检查健康检查页，再使用「连接/重连 Bridge」。选区不同步时，确认当前焦点文档和宿主交互权限，或检查本机 `lceda-pro` CLI 是否可用。

### Agent 接入方式

| Agent | 命令或适配器 |
| --- | --- |
| Antigravity CLI | `agy acp`，可用 `AGY_BIN` 指定程序 |
| Codex CLI | Bridge 随依赖安装 `@agentclientprotocol/codex-acp` |
| Claude Code | 优先查找 `claude-code-acp` / `claude-agent-acp`，预设回退为 `npx -y @zed-industries/claude-code-acp` |
| CodeBuddy ACP | 优先检测 `codebuddy-acp`，也可指定 `CODEBUDDY_ACP_BIN` 或 `CODEBUDDY_BIN` |
| Gemini CLI | `gemini --experimental-acp` |
| OpenCode CLI | `opencode acp` |
| 自定义 ACP CLI | 在配置中填写可执行文件、参数和工作目录，使用支持 ACP stdio 的程序 |

命令应在启动 Bridge 的环境中可见。可用 `LCEDA_PRO_BIN` 指定 EDA 程序。使用其他 Claude 适配器（如环境中另行提供的 `@agentclientprotocol/claude-code-acp`）时，以实际安装的可执行命令为准。首次使用 `npx` 回退可能需要联网下载。模型、模式、图片与工具支持取决于 Agent 声明的能力。

## 工作台

ACP Workbench UI v1.0 提供深色、浅色和跟随系统三种主题。组件通过语义颜色 Token 统一使用嘉立创青蓝强调色。面板从上到下分五区：

1. **顶栏**：探测本机 Agent、切换连接。护盾控制工具权限自动批准（默认关闭），并通过 `session/set_mode` 同步 Agent 支持的执行模式。
2. **上下文栏**：查看选区摘要和 JSON，切换全局图纸。原理图摘要包括元件、引脚到网络的映射和未连接引脚；PCB 摘要包括布局、网络、层、走线、线宽、过孔和覆铜。
3. **对话区**：流式渲染 Markdown、表格、代码和思考块。右侧轮次导航可跳转，上翻阅读时自动滚动暂停。图片以网格展示，点击进入 Lightbox。方案卡片（`.choice-card`）可解析 `acp-choices` 代码块、`ask_question` 工具载荷和符合格式的 Markdown 方案列表。
4. **圆角输入栏**：组合文本、图纸引用、技能、网页和图片。按 `Enter` 发送，`Shift+Enter` 换行。
5. **会话栏**：用类似 Obsidian 的标签、分组和历史弹窗管理多个话题。

### 组合输入

- 输入 `@` 引用选中元件、焊盘、走线，或附加整张原理图 / PCB 摘要。
- 输入 `/` 查看当前 Agent 的全局与工作区 `SKILL.md` 技能，以及运行时提供的快捷命令。
- 粘贴 HTTP(S) 长链接时，输入栏会生成站点简称胶囊，可还原或删除。简称在本地生成，不抓取网页；发送时 `web_context` 保留完整 URL 和查询参数，请先移除敏感参数。
- 用 `Win+Shift+S` 或 Snipaste 截图后按 `Ctrl+V`，也可拖入或点击选图。每条最多 6 张，按需等比缩放、压缩，支持全屏预览。优先发送 ACP `image` 内容块；不支持时将图片写入 `logs/pasted-images/` 并发送路径。只有能读取该路径的 Agent 才能使用回退图片。

### 回答过程中继续发送

输入框始终可用。右侧开关与设置同步，`Alt+Enter` 仅本次反选模式。

| 操作 | 结果 |
| --- | --- |
| 队列模式（默认） | 当前回复结束后，按先进先出顺序自动发送当前标签的待发消息。 |
| 打断模式 | 发出 `session/cancel`，等取消完成后优先发送新消息，再继续队列。 |
| 待发条上的闪电、铅笔、删除 | 分别用于插队打断、移回输入框编辑（保留文字、胶囊和图片）、删除单项。 |
| 点击停止，或无弹层时按 `Esc` | 取消当前轮并暂停队列。普通发送不会恢复队列；点击待发条上的闪电可继续。 |

切换标签时队列留在原标签；关闭标签或重载面板会丢失待发内容。停止不会撤销已完成的画布操作。

## 架构与工具

```mermaid
flowchart LR
  UI[右侧 IFrame 面板] <-->|WebSocket| B[本机 Node.js Bridge]
  B <-->|ACP stdio| A[外部 CLI Agent]
  A <-->|MCP stdio| M[easyeda-pro MCP Server]
  M <-->|工具请求与结果| B
  B <-->|选区同步与 RPC| E[EDA 扩展宿主]
  E <--> D[原理图 / PCB]
  B -. CLI 回退 .-> D
```

| 目录 | 职责 |
| --- | --- |
| [packages/protocol](packages/protocol) | WebSocket 消息、EDA 状态同步、上下文和附件的共享类型 |
| [packages/bridge](packages/bridge) | 管理 ACP 子进程与会话、MCP Server、技能发现、图片与本地文件访问校验 |
| [packages/extension](packages/extension) | EDA 宿主、选区与整图采集、工具执行；esbuild 将面板脚本和样式内联为单文件 IFrame，打包为无需外部前端运行时的 `.eext` |
| [scripts](scripts) | Windows Companion、E2E、Chrome Parity 和性能基准；扩展构建与打包脚本位于 [packages/extension/scripts](packages/extension/scripts) |

### 内置 MCP 工具

Bridge 为会话提供 `easyeda-pro` MCP Server，也可配置官方 `lceda-pro --mcp stdio`。内置的 13 个工具按用途分组：

- **读取**：`eda_get_active_document`、`eda_get_selection`、`eda_get_full_document_context`、`eda_doc_context`（按字段读取）。
- **画布交互**：`eda_select_primitives`、`eda_highlight_primitives`、`eda_modify_primitives`。
- **PCB**：`eda_pcb_capabilities` 查询能力；`eda_pcb_align_check`、`eda_pcb_route_batch`、`eda_pcb_label_fit` 分别用于对称摆放与间距检查、批量布线、丝印避让。
- **通用接口**：`eda_call_api`、`eda_execute_js` 可调用宿主 API 或执行脚本，可能直接修改工程，仅向可信 Agent 开放。

三个 PCB 调整工具默认预览；实际写入需明确授权并同时传入 `apply: true` 和 `authorized: true`。此限制不适用于通用接口。布线核验返回 `unknown` 表示无法验证，不代表通过。建议先备份工程，再检查预览与 DRC。参见 [PCB 工具参数示例](.agents/skills/jlc-eda-tools/SKILL.md)。

## 开发与验证

完成构建与打包后，在仓库根目录执行：

```sh
npm run typecheck
npm test
node scripts/parity-test.mjs
```

`npm test` 使用 Mock Agent 验证协议和端到端交互。Parity 测试检查打包面板和 Chrome 行为，非默认安装位置请设置 `CHROME_PATH`。实机联调可在 EDA 专业版 V4.1+ 中打开测试工程后运行 `npm run test:live`，此测试可能改变选区。

Bridge 通过后台 Worker 探测预设、缓存 Skills、并发读取宿主数据。脱敏的操作与耗时日志在本地 `logs/usage-ops.jsonl` 轮转写入。日志和缓存图片不纳入 Git；分享诊断材料前仍请人工检查。

## 版本演进

| 版本 | 主要变化 |
| --- | --- |
| v0.3.1 | 首次公开的 Workbench UI v1.0、ACP 会话、图纸上下文和 MCP 画布工具。 |
| v0.3.2–v0.3.8 | 扩展 Agent 接入和 PCB 工具，完善上下文引用、技能、方案卡片与富消息；v0.3.6 优化重复探测、采集与渲染，见[延迟测量及局限](LATENCY-0.3.6.md)。 |
| v0.3.9 | 增加队列、打断、待发编辑和停止时暂停队列。 |
| v0.3.10 | 支持截图粘贴、拖拽附图、预览、ACP 图片直传和本地路径回退。 |
