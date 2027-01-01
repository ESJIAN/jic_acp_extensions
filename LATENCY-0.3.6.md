# 嘉立创 EDA ACP 0.3.6 延迟测量

环境：Windows，Node 24.13.1，工作区原有 0.3.5（含未提交改动）对比 0.3.6。构建后单独运行 `node scripts/latency-bench.mjs`；另用 `node scripts/parity-test.mjs` 测打包后的 Chrome 面板。以下为单次独立运行值或脚本内循环均值，不是生产 P95。0.3.5 基线使用相同测量代码，未执行仅适用于新版的断言。

| 路径（ms） | 0.3.5 | 0.3.6 |
|---|---:|---:|
| Bridge 构造到监听，禁用 CLI 轮询 | 1230.782 | 163.952 |
| 再次调用预设探测，3 次均值 | 1381.807 | 0.062 |
| 本机 /health，20 次均值 | 1.357 | 2.374 |
| 161 个技能首次发现 | 34.466 | 48.957 |
| 技能重复发现，10 次均值 | 22.617 | 0.016 |
| 100 条遥测提交，合计 | 45.097 | 0.870 |
| 提交后另等队列清空 | 同步已完成 | 3.329 |
| 100 元件选区，模拟宿主，10 次均值 | 61.831 | 30.559 |
| 100 元件原理图整图，模拟宿主，10 次均值 | 75.364 | 31.197 |
| 选区含 JSON 格式化，500 次均值 | 0.070 | 0.069 |
| 整图文本 / JSON，500 次均值 | 0.016 / 0.024 | 0.024 / 0.024 |
| Chrome 长正文不变，30 次思考帧合计 | 234.000 | 12.900 |
| 内置 mock ACP 冷启动（含握手） | 139.664 | 193.947 |
| initialize / session/new | 82.664 / 0.387 | 112.453 / 0.382 |
| mock session/prompt | 0.578 | 0.727 |
| 对照：单独启动 node -v，3 次均值 | 54.601 | 73.055 |

主机对照也变慢，不能据此声称冷启动、首次扫描或模型回复变快。Windows 系统代理查询改为异步，15 秒内复用；新版第二次 mock 启动 139.003 ms。选区文本从 11878 降至 9477 字节，保留完整字段。模拟 EDA API 各设 5 ms 定时器，实际受 Windows 时钟粒度影响；没有测量真实画布帧率、真实模型或编造 PCB 前后对比。Chrome 用同步驱动的帧回调测 DOM 工作量，不含帧间等待。

## 日志与修复

- 原日志 bridge.log 没有异常栈；companion 有 3 次 code=-1 后重启，原因未知。usage-ops.jsonl 中整图 RPC 为 1731、414、3801 ms；最长工具 16674 ms。两次 eda_execute_js 调用及对应工具失败均为外部脚本 null.map；已更正 MCP 示例并提示集合可为空，不改写用户脚本。
- 本机配置开启选区、整图、选区 JSON 和官方 MCP。原预设只在构造时探测，并非每次 hello 或 health。新版 Windows 索引 PATH，60 秒 TTL，过期后面板连接触发后台刷新；技能原本异步但重复读取，现按 home、家族、cwd 缓存 30 秒，手动刷新绕过缓存。
- 450 ms 定时器只读选区并检查签名。原问题是面板和 Bridge 重复采集、缺 UUID 时重复触发、切图时旧结果覆盖。现在线由 Bridge 统一维护摘要，离线保留本地回退，发送时仍读最新图纸。独立宿主 API 并发读取。CLI 回退是每 650 ms 检查，实际调用 lceda-pro invoke，不是每 450 ms 启动 Node；本机只读 session list 实测 1285.775 ms，非选区耗时。启动先等首个周期，并发强刷与普通轮询合并，直连优先。未运行会改变用户选区的 live 测试。
- 原有会话已按轮结束写入，轮次栏只在用户消息或重建时生成，均保留。面板跳过未变正文和思考内容的 Markdown 解析，缓存已完成消息的字符统计。遥测仅在轮次、工具结束和 RPC 等事件发生，不逐 token 写；改为按序异步批量追加、关闭时清空队列。

## 交付与检查

产物：`packages/extension/build/jlc-acp-agent_v0.3.6.eext`，106374 字节。需重新导入并重启 Bridge 才会使用新代码。未推送，未改动运行中服务或用户配置。

通过：npm run typecheck、npm run build、node packages/extension/scripts/pack-eext.mjs、npm test、node scripts/parity-test.mjs、git diff --check；styles.css 十六进制颜色数 0。

本轮文件（相对仓库根目录，不含构建中间产物和原有其他修改）：

- README.md、package.json、package-lock.json、LATENCY-0.3.6.md
- packages/bridge/package.json、packages/bridge/src/{acp-client,mcp-stdio,preset-worker,server,skills,telemetry}.ts
- packages/extension/{extension,package}.json、packages/extension/src/iframe-template.html、packages/extension/src/{full-context,index,panel,selection,ui/renderer}.ts
- packages/protocol/src/index.ts（协议包独立版本仍为 0.1.0）
- scripts/{e2e-test,latency-bench,live-closed-loop-test,parity-test}.mjs
