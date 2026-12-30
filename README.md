# EasyEDA Pro (嘉立创EDA 专业版) ACP Agent Extension `v0.3.1`

将外部 **ACP（Agent Client Protocol）CLI Agent**（原生支持 **Antigravity CLI `agy acp`**、**Codex CLI**、**Claude Code**、**Gemini CLI**）请入嘉立创EDA 专业版：
- **默认自动携带全局图纸上下文**（原理图界面携带**全部元件信息 + 引脚网络连接表**；PCB 界面携带**全部器件布局 + 引脚网络连接 + 走线/线宽/过孔/覆铜全量信息**），可随时在面板内开关；
- **配合鼠标精确选区上下文**，让你只框选单个电阻/电容/IC 提问时，Agent 也能结合完整电路拓扑精准解读该元件在电路中的具体作用；
- 支持 **GFM Markdown + 安全轻量 HTML 渲染**、**模型在线切换**，并内置 **8 个 MCP 读写与高亮工具**。

## 核心特性（v0.3.0 实机闭环验证）

1. **内置插件设置：默认提问附带整个原理图 / PCB 全量信息（`attachFullDocument: true`）**
   - **原理图界面**：自动提取当前工程/图页的全部元件（位号、型号、参数值、封装、立创商城 `C` 编号、坐标）以及完整 **引脚到网络（Pin-to-Net）连接表** 与未连接引脚列表。
   - **PCB 界面**：自动提取板框物理尺寸（mm/mil）、全部器件正反面布局坐标、完整引脚网络连接表、各网络走线段数/线宽/层分布/长度、过孔坐标与覆铜区域信息。
   - 面板顶部选区栏与【配置】抽屉均提供 **`全局图纸`** 开关（默认开启，自动持久化到 `~/.jlc-acp/config.json`）。
2. **原生支持 Google Antigravity CLI (`agy acp`) + 在线模型切换**
   - 自动检测本机 `agy`，支持在面板【配置 → 当前模型】下拉框切换模型。

1. **三通道零权限选区实时同步（`sys_WebSocket` + `IFrame` + `lceda-pro CLI` 自动直连）**
   - 第三方 `.eext` 插件默认未开启“允许外部交互”且 IFrame 沙箱未注入 `window.eda` 时，本地 Bridge 会自动通过官方 `lceda-pro` CLI 以 ~25ms 低延迟异步同步焦点窗口的鼠标选区并处理所有 MCP 回调——**无需手动折腾权限开关即可实时看到选中元件、焊盘与走线**。
2. **完整 GFM Markdown + 安全轻量 HTML 对话渲染**
   - 内置 `marked` + `DOMPurify` 净化渲染：支持标题、加粗/斜体、列表、任务清单、引用、GFM 表格、折叠思考块（`<details><summary>`）、`<kbd>`、`<mark>`、`<br>` 等轻量 HTML 标签，以及带语言标识和**一键复制按钮**的代码块，同时严格拦截 `<script>` / `onerror` 等 XSS 注入。
3. **无遮罩浮动 ACP 会话面板（`grayscaleMask: false`）+ `Alt+A` 快捷键**
   - 面板悬浮在画布上方不锁死背景，可一边在原理图/PCB 上框选元件、焊盘、走线，一边与外部 CLI Agent 对话。
   - 点击面板顶部的**选区标签（Chip）**即可在画布上反向定位、缩放并画红圈高亮该图元。
3. **精准对齐嘉立创EDA 专业版 V4.1+ 运行时接口**
   - 完整适配 `EDMT_EditorDocumentType`（原理图、PCB、符号、封装）、自动反解 `={Manufacturer Part}` 等模板变量，提取位号（`U1`）、芯片型号（`GX4057`）、立创商城编号（`C5259237`）、封装、网络、层与精确坐标。
4. **Windows 系统代理自动继承 + 本地直连豁免**
   - Bridge 拉起外部 CLI（如 `codex-acp` / `claude-agent-acp` / `gemini`）时自动读取 Windows 系统代理配置并注入 `HTTP_PROXY` / `HTTPS_PROXY`，同时自动设置 `NO_PROXY=127.0.0.1,localhost` 确保本地 MCP 回调零延迟直连。
5. **内置 `@agentclientprotocol/codex-acp` 与 8 个画布 MCP 工具**
   - 开箱即用检测本机 `codex` CLI 并默认配置 `Codex ACP (已就绪)`（亦可一键切换 `Claude ACP`、`Gemini ACP` 或内置 `Mock 自检 Agent`）。
   - 自动向 ACP 会话注入 `easyeda-pro` MCP Server（亦可勾选同时挂载嘉立创官方 `lceda-pro --mcp stdio`）：
     - `eda_get_selection` — 获取当前鼠标选中的精确图元列表与坐标
     - `eda_get_full_document_context` — 获取当前图纸的全局上下文
     - `eda_get_active_document` — 获取当前焦点文档名、类型、`tabId`、工程名与鼠标坐标
     - `eda_select_primitives` — 按 `primitiveId` 反向选中图元并自动缩放视口
     - `eda_highlight_primitives` — 在画布上生成红色指示标记圈（或清除标记）
     - `eda_modify_primitives` — 纯沙箱安全修改图元属性/位号/网络/焊盘号/坐标并自动 `done()` 提交
     - `eda_call_api` — 纯沙箱直接调用任意 `eda.<namespace>.<method>(...args)` 静态接口
     - `eda_execute_js` — 执行任意异步 `eda.*` 脚本（沙箱受限时自动回退通过本机 `lceda-pro invoke` 执行）

## 快速使用

### 1. 构建与打包 `.eext`

```bash
npm install
npm run build
npm run pack
```

最新安装包路径：
`packages/extension/build/jlc-acp-agent_v0.3.1.eext`

### 2. 启动本地 ACP Bridge

如果 `agy` 或 `lceda-pro` 不在 PATH 中，可分别设置环境变量 `AGY_BIN` 和 `LCEDA_PRO_BIN` 指向对应的可执行文件。
默认会向所选 Agent 发送全局图纸上下文。处理保密项目时，请先确认数据共享权限，必要时关闭「全局图纸」。

```bash
npm run start:bridge
```

默认监听 `ws://127.0.0.1:49630`。

### 3. 导入（或覆盖更新）到嘉立创EDA 专业版

1. 打开 **嘉立创EDA 专业版**
2. 菜单：`高级` → `扩展管理器` → `导入`
3. 选择 `packages/extension/build/jlc-acp-agent_v0.3.1.eext`（若已安装旧版，重新导入覆盖即可）
4. 在扩展管理器中为 **ACP Agent Bridge** 勾选 **“在顶部菜单显示”**（可选勾选“允许外部交互”）
5. 点击顶部菜单 `ACP Agent → 打开 ACP 面板 (Alt+A)`，或直接在画布按快捷键 **`Alt+A`** 呼出会话窗口！

### 4. 运行自动化测试与实机闭环测试

```bash
# 离线协议与端到端回归测试
npm test

# 实机闭环联调测试（需本机正在运行嘉立创EDA 专业版 V4.1+）
npm run test:live
```
