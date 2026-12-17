# OpenDesign TV Tracert 埋点上报文档

本文档为 `nexu-io/opendesign-tv` 仓库内 `@powerformer/lens`（底层托管 `@powerformer/tracert`）埋点集成的单一事实源，覆盖接入配置、环境与隐私门禁、跨端会话串联、全量事件总览、公参/私参字典及本地验收方式。事件结构借鉴《OpenDesign 埋点上报规范 v2》并与当前代码实现保持 1:1 一致。

---

## 1. 接入概览与上线配置

- **SDK**：`@powerformer/lens@^0.1.7`（统一埋点 Facade，内部托管 `@powerformer/tracert@^0.10.1`）
  - 浏览器 / Electron Renderer：`@powerformer/lens/web`（`createWebLens`，独立懒加载分包 `vendor-tracking`；未配置 `spmA` 时零下载、零初始化；显式关闭 `fallbackSession` 与全量 DOM `autoClick`/`autoExpo`/`autoSubmit`/`autoChange`/`autoDeadClick` 以及 `webPerformance.resources`，通过 `tracker.extraConfig.beforeSend` 保障全事件 UTM 注入与脱敏兜底）
  - Node 服务端 / HTTP MCP / Stdio MCP：`@powerformer/lens/plugins/tracert/node`（`TracertNode`，避免污染 MCP stdio `stdout` 并完整保留 `context.attribution`）
  - 挂载版由宿主负责埋点。仅 standalone 入口注册浏览器 SDK 的动态加载函数；未注册 loader 时 `shouldCollectNow` / `syncTrackingConsent` / `getTrackingAttributionHeaders` 严格零操作，挂载包不包含 SDK、不写浏览器存储、不缓存本地事件。
- **默认采集入口**：`https://tracert-analytics.com/t/events`
- **基础配置文件**：[`shared/tracking-config.json`](../shared/tracking-config.json)

桌面候选包或源码选择 Test API 环境时，OpenDesign TV 强制关闭 Node、MCP 和渲染进程的 Tracert 上报，锁定遥测开关，出站链接不附带归因参数。切换环境会重启。Prod 继续使用下表的配置和用户授权。挂载版只使用宿主的埋点机制。

### 环境变量与启动参数说明

| 环境变量 / 参数 | 说明 | 生产建议值 | 测试 / 联调建议值 |
| --- | --- | --- | --- |
| `OPENTV_TRACERT_SPM_A` | Tracert 站点标识（正整数或 1–256 字符非空串）；非空时覆盖 `shared/tracking-config.json`（默认 `9`）。留空沿用默认配置；如需停用请设 `OPENTV_TELEMETRY=0` 或 `DO_NOT_TRACK=1` | 留空（走默认 `9`） | 同左 |
| `OPENTV_TRACERT_ENV` | 上报环境标签（`prod` / `production` 归一为 `prod`，`test` 为测试） | `prod` | `test`（必填，显式放行本地开发联调并隔离生产数仓） |
| `OPENTV_TRACERT_ENDPOINT` | 可选，覆盖采集地址（服务端仅允许绝对 `https://` 或 loopback `http://`；浏览器额外允许同源相对路径如 `/t/events`） | 留空（走默认地址） | 留空或指向本地 Mock Collector |
| `OPENTV_DEV_MODE` / `--dev` | 本地开发静默标记（`npm run dev`、`npm run dev:server` 与未打包 Electron sidecar 自动注入）。仅在**未显式设置 `OPENTV_TRACERT_ENV`** 时关闭上报，防止研发本地启动污染 `prod` 数仓；浏览器端叠加 `import.meta.env.DEV && environment === 'prod'` 防护 | 留空（打包发布与 `npm start` 不设置） | 配合 `OPENTV_TRACERT_ENV=test` 放行 |
| `OPENTV_APP_VERSION` | 可选，覆盖上报 `context.app_version`（默认回退 `package.json` 版本，上限 128 字符） | Electron 桌面端或发版脚本注入 | 留空 |
| `OPENTV_TELEMETRY` | 设为 `0` / `false` / `off` 时强制关闭全部端上报，锁定设置页隐私开关，且禁止一切 UTM 落盘 | 留空 | 留空 |
| `DO_NOT_TRACK` | 设为 `1` / `true` 时同 `OPENTV_TELEMETRY=0`，强制关闭并锁定开关 | 留空 | 留空 |
| `OPENTV_UTM_SOURCE` | 可选，桌面端 / CLI 首次安装归因渠道（`[A-Za-z0-9_.-]{1,64}`）；另支持可选 `OPENTV_UTM_MEDIUM` / `OPENTV_UTM_CAMPAIGN` / `OPENTV_UTM_CONTENT` / `OPENTV_UTM_TERM` / `OPENTV_UTM_REF` | 留空或由分发渠道注入 | 留空 |
| `OPENTV_INSTALL_ATTRIBUTION_FILE` | 可选，指向安装归因标记 JSON 文件路径（优先级高于 `<configDir>/install-attribution.json` 与 `shared/install-attribution.json`） | 由桌面安装包自动传入（若打包） | 留空 |

### 站点配置

OpenDesign TV 的默认站点标识为 `spmA=9`，配置见 [`shared/tracking-config.json`](../shared/tracking-config.json)。

---

## 2. 身份模型、跨端串联与隐私红线

### 跨端身份与会话关联

| 端 | `surface` | `anonymous_id` / `device_id` | `session_id` | `user_id` | 持久化 / 队列 |
| --- | --- | --- | --- | --- | --- |
| Web 浏览器 | `web` | Tracert 浏览器匿名 ID | Tracert 浏览器 30 分钟跨 Tab 会话 | 登录 OpenDesign Go 后通过 `identify(userId)` 绑定，登出 `reset()` | `identity: localStorage`、`queueStorage: sessionStorage` |
| Electron 桌面壳 | `desktop`（检测到 `window.__OPENTV_DESKTOP__`） | 同上 | 同上 | 同上 | `identity: localStorage`、`queueStorage: localStorage`（支持关窗重开补报） |
| Electron 主进程（原生更新、会话健康与性能） | `desktop` | 与服务端共用安装 ID | 进程会话 UUID | 无 | 现有 `OpenTvTracker` 内存队列，退出和安装报错时限时排空 |
| Node 服务端 API | `web` / `desktop`（读取 `X-OpenTV-Surface`） / `server` | 优先复用请求头 `X-Tracert-Anonymous-Id`；缺省回退 `~/.opentv/tracking-identity.json` 惰性生成的 `installation_id` | 优先复用请求头 `X-Tracert-Session-Id`；缺省回退进程会话 UUID | 同步读取 `getCachedAccountUserId()` | 内存队列；`server.close()` 优雅 `shutdown(3000)` 排空 |
| Studio 内置 / 托管 Agent | 继承发起轮次的 `web` / `desktop` | 继承提交轮次时内存缓存的 `trackingContext`（不落盘、不进 SSE） | 同上 | 同上 | 内存队列；`POST /mcp?turn=...` 通过 `TurnGuard.trackingContext` 复用 |
| 外部 HTTP / Stdio MCP | `external_mcp` | HTTP 优先读请求头，否则回退 `installation_id`；Stdio 用 `installation_id` | HTTP 优先读请求头，否则进程会话 UUID | 同上 | 内存队列；退出时 `shutdown(3000)` 排空，零 `stdout` 输出 |

- 浏览器端启用 `httpPropagation` 插件（`targets: [window.location.origin]`，排除当前 API 前缀下的 `/events` SSE 与 `/tracking/config`，独立运行用 `/api`，平台挂载用 `/api/opentv`），自动向同源 `/api/*` 注入 `X-Tracert-Session-Id` 与 `X-Tracert-Anonymous-Id`；同时 [`web/src/api/client.ts`](../web/src/api/client.ts) 在允许采集时附带 `X-OpenTV-Utm-*` / `X-OpenTV-Ref` 请求头，使前端 `page_view` / `element_viewed` / `element_clicked` / `draft_edited` 与后端 `work_created` / `generation_finished` / `workflow_run_finished` / `export_finished` / `turn_finished` / `feedback_submitted` / `account_sign_in_result` 共享同一会话与归因链路。

### 隐私开关、防污染门禁与标识符脱敏

1. **用户开关**：设置中心 `隐私与数据 → 帮助改进 OpenDesign TV`（`userSettings.telemetryEnabled`，新安装默认 `true`，已有配置原值保留）。
   - 关闭后：浏览器立即调用 `lensClient.setConsent('denied')` 清空内存队列与 outbox，并**立即清除 `localStorage['opentv.tracking.first_touch']` 与 `sessionStorage['opentv.tracking.session_utm']`**，同时站内出站转化链接退化为不带 `od_entry_id` / `utm_*` 的干净 URL；服务端同步销毁 `TracertNode`；长驻 Stdio MCP 检测到 `config.json` 中的授权撤回后自动停报。
   - 服务端用文件标识、大小、修改时间和状态变更时间共同判断配置是否变化。连续写入的修改时间相同时，也要识别文件替换和配置损坏。
   - 若启动期拉取 `/api/settings` 失败或本地 `config.json` 损坏，均 **fail-closed（不采集、不写 `localStorage`/`sessionStorage`/`tracking-identity.json`、不覆写已有 `denied` 决定）**。
2. **DNT / GPC 联动**：浏览器检测到 `navigator.doNotTrack === '1'` 或 `navigator.globalPrivacyControl === true` 时暂停前端采集、清除/禁写 UTM 存储、退化出站链接为干净 URL、锁定设置页开关，并向 API 附带 `X-OpenTV-DNT: 1`；服务端识别 `DNT: 1`、`Sec-GPC: 1`、`X-OpenTV-DNT: 1` 并跳过对应请求的上报。
3. **测试、CI 与本地开发静默隔离**：
   - 检测到 `NODE_ENV=test`、`NODE_TEST_CONTEXT`、`JEST_WORKER_ID`、`VITEST`、`CI=true|1` 或 `process.execArgv` 含 `--test` / `--test-*` 时自动关闭上报，且禁用/未配置状态下**不会向磁盘写入 `tracking-identity.json`**。
   - 本地开发模式（`npm run dev` / `npm run dev:server` 传入 `--dev`，或未打包 Electron sidecar 注入 `OPENTV_DEV_MODE=1`）在未显式设置 `OPENTV_TRACERT_ENV` 时自动静默（`lockReason: 'dev_mode'`），前端额外拦截 `import.meta.env.DEV && environment === 'prod'`；研发联调需显式设置 `OPENTV_TRACERT_ENV=test`。
   - 本地 E2E/演示脚本（`scripts/browser-e2e.mjs`、`scripts/run-dramas.ts`）显式传入 `tracking: { spmA: null }`，防止污染 `prod` 数仓。
4. **字段脱敏与自由命名白名单红线**：
   - 前后端统一经过 [`sanitizeTrackingProperties`](../shared/tracking-config.ts) 递归过滤，**严禁采集**以下敏感键名（忽略大小写）：
     `prompt`, `prompts`, `systemPrompt`, `negativePrompt`, `dialogue`, `dialogueText`, `script`, `content`, `message`, `apiKey`, `token`, `accessToken`, `secret`, `password`, `email`, `authorization`, `cookie`, `rootDir`, `filePath`, `absPath`, `stderr`, `stdout`。
     （注：UTM 字段 `utm_content` / `first_utm_content` / `session_utm_content` 使用独立前缀键名，均通过正则白名单校验且不会被 `content` 精确黑名单误删。）
   - **`work_id` 匿名化（`toTrackingWorkId`）**：系统生成的标准 ID（`proj-<8hex>` / `linked-<8hex>`）原样透传；外部自定义或带可读目录名的项目 ID 统一经确定性双路 FNV-1a 哈希归一化为 `work_<16hex>`，杜绝项目名/目录名泄露同时保持前后端精确 Join。
   - **自由命名字段归一**：自定义供应商 `model_provider` / `provider_id` 非内建白名单一律归一为 `custom_byok`；自定义 BYOK 模型 `model` / `model_id` 在自定义/兼容供应商下归一为 `custom_model`；非官方/用户自建模板 `template_id` 归一为 `custom`；MCP 宿主 ID 非白名单归一为 `other`；对话反馈原因 `reason_tags` 仅允许标准枚举白名单，绝不上报用户自由填写的 `note` 原文。

---

## 3. 事件总览（共 22 个事件）

| 事件名 | 层 | 上报端 | 触发时机 | 代码位置 | 支撑指标 |
| --- | --- | --- | --- | --- | --- |
| `page_view` | 界面（SDK 自动） | Web / Desktop 前端 | History 路由首次到达及每次软路由切换（`/`, `/projects`, `/assets`, `/mcp-hub`, `/plugins`, `/pricing`, `/usage`, `/academy`, `/featured`, `/challenge`, `/skills`, `/settings/:section`, `/projects/:id/canvas/:cid`, `/projects/:id/storyboard/:cid`） | [`web/src/tracking/tracert.ts`](../web/src/tracking/tracert.ts)（`pageViews({ mode: 'history' })`） | DAU / UV、页面到达与路由转化 |
| `page_engagement` | 界面（SDK 自动） | Web / Desktop 前端 | 前台活跃停留心跳（15s 间隔，分析侧按 `engagement_id` 取最大 `sample_seq`） | [`web/src/tracking/tracert.ts`](../web/src/tracking/tracert.ts)（`pageViews.engagement`） | 页面有效停留时长 |
| `page_performance` | 性能（SDK 自动） | Web / Desktop 前端 | 硬加载 Web Vitals（TTFB/FCP/LCP/CLS/INP）、软路由绘制耗时与长任务 | [`web/src/tracking/tracert.ts`](../web/src/tracking/tracert.ts)（`webPerformance`） | 首屏与切页性能监控 |
| `element_viewed` | 界面曝光 | Web / Desktop 前端 | 12 处核心卡点、弹窗、付费墙、空态引导与 Agent 交互卡片真实曝光时（StrictMode 去重单报） | [`web/src/tracking/useElementViewed.ts`](../web/src/tracking/useElementViewed.ts) 及各卡点组件 | 曝光→点击转化分母、阻断率与关闭流失 |
| `element_clicked` | 界面交互 | Web / Desktop 前端 | 首页启创、模板探索、画布编辑/运行、3D 舞台、故事板、Agent 协作、导出、生态连接、付费转化与弹窗关闭 `dismiss` | [`web/src/tracking/tracert.ts`](../web/src/tracking/tracert.ts) 及各交互入口 | 功能渗透率、主漏斗点击意图与主动放弃 |
| `draft_edited` | 界面交互 | Web / Desktop 前端 | 首页导演输入框首次有效动笔输入（带中文输入法合成防抖，单草稿只报一次，不含文本） | [`web/src/components/home/HomeView.tsx`](../web/src/components/home/HomeView.tsx) | 拆分「到达未动笔」vs「动笔未提交」 |
| `desktop_startup` | 性能 | Electron 主进程 | 首次首页可见 | [启动阶段计时](../desktop/src/startup.ts) | 各阶段 P50 / P95 |
| `desktop_memory_sample` | 性能 | Electron 主进程 | 首次采样后每 60 秒 | [内存采样](../desktop/src/memory-sampler.ts) | 分进程 RSS |
| `desktop_launch_finished` | 业务事实 | Electron 主进程 | 首次窗口显示且加载成功、启动失败或发现上次启动中断 | [会话健康](../desktop/src/sessionHealth.ts) | 启动成功率、分阶段耗时 |
| `desktop_session_ended` | 业务事实 | Electron 主进程 | 下次启动回报上次运行终态 | 同上 | 无崩溃会话和设备占比、异常退出率 |
| `agent_connect_finished` | 业务事实 | Node 服务端 | 本机 Agent 检测、MCP 检查、配置、手动同步或启动自动连接完成 | [连接结果](../server/connection-tracking.ts) | 连接成功率 |
| `desktop_update_check_started` | 业务事实 | Electron 主进程 | 支持的安装包实际开始检查 | [更新流程](../desktop/src/updates.ts) | 检查次数 |
| `desktop_update_check_finished` | 业务事实 | Electron 主进程 | 检查结束，含已是最新、发现新版和失败 | 同上 | 检查成功率、新版可用率 |
| `desktop_update_download_started` | 业务事实 | Electron 主进程 | 开始等待自动下载或缓存校验 | 同上 | 下载尝试次数 |
| `desktop_update_download_finished` | 业务事实 | Electron 主进程 | macOS 或 Windows NSIS 下载并验证完成或失败 | 同上 | 下载成功率、耗时和差分占比 |
| `desktop_update_prompt_failed` | 业务事实 | Electron 主进程 | 静音通知、弹窗调用、打开下载页或写入跳过版本失败 | 同上 | 提示及操作错误分布 |
| `desktop_update_install_skipped` | 业务事实 | Electron 主进程 | 位置不支持、离线或撤回 | 同上 | 未安装原因 |
| `desktop_update_install_started` | 业务事实 | Electron 主进程 | 准备退出安装或立即重启安装 | 同上 | 安装尝试次数 |
| `desktop_update_install_finished` | 业务事实 | Electron 主进程 | 安装报错或下次启动确认目标版本 | [更新流程](../desktop/src/updates.ts)、[更新埋点](../desktop/src/updateTracking.ts) | 已确认的安装结果 |
| `account_sign_in_result` | 业务事实 | Node 服务端 | `POST /api/account/login` 或 MCP `opentv_account_login` 启动的 OpenDesign (`vela`) 登录到达终态 | [`server/index.ts`](../server/index.ts)、[`server/mcp/account.ts`](../server/mcp/account.ts) | 账号登录转化率、各触点 `hook_id` 归因与失败分布 |
| `work_created` | 业务事实 | Node 服务端 / MCP | 项目创建（空白 / 首页 Prompt / 模板 / 目录关联 / ZIP 导入）成功，含 UI 与外部 MCP | [`server/index.ts`](../server/index.ts)、[`server/mcp/tools.ts`](../server/mcp/tools.ts) | 发起创作数、入口来源分布、模板复用率 |
| `generation_finished` | 业务事实 | Node 服务端 / MCP | 任意画布节点执行到达终态（统一收口在 `WorkflowExecutor.runNode`，覆盖单节点、整图批量子节点、Agent 与 MCP，零双计） | [`server/workflows/executor.ts`](../server/workflows/executor.ts) | 节点生成成功率、模型/渠道分布、重试率与成本 |
| `workflow_run_finished` | 业务事实 | Node 服务端 / MCP | 画布工作流批量执行到达终态（统一收口在 `WorkflowExecutor.runWorkflow`，含节点完成/失败/取消明细计数） | [`server/workflows/executor.ts`](../server/workflows/executor.ts) | 端到端批量出片成功率、中断率与耗时 |
| `export_finished` | 业务事实 | Node 服务端 / MCP | FFmpeg 成片拼接（`video_stitch`）或项目归档导出（`project_zip`）到达终态，覆盖 UI、Agent 与 MCP | [`server/index.ts`](../server/index.ts)、[`server/agents/runtime.ts`](../server/agents/runtime.ts)、[`server/mcp/tools.ts`](../server/mcp/tools.ts) | 成片导出成功率与交付转化 |
| `turn_finished` | 业务事实 | Node 服务端 | Agent 实际执行的一轮任务结束时上报一次（`success` / `failure` / `cancelled`），含工具与卡片诊断字段 | [`server/agents/runtime.ts`](../server/agents/runtime.ts) | Agent 对话成功率、模型分布、改画布率与取消率 |
| `feedback_submitted` | 业务事实 | Node 服务端 | 用户在 Agent 轮次底部提交或修改点赞/点踩反馈 | [`server/index.ts`](../server/index.ts)（`POST .../agent/sessions/:sid/feedback`） | AI 助手满意度与负面归因标签分布 |
| `tool_call_finished` | 业务事实 | Node 服务端 / Stdio MCP | 真实 MCP 协议（HTTP / Stdio）工具调用返回（内嵌进程内 Pi 调用跳过，避免双计） | [`server/mcp/tools.ts`](../server/mcp/tools.ts)（`callOpenTvMcpTool`） | MCP 工具调用分布、成功率与外部生态渗透 |

---

## 4. 公参与私参字典

### 4.1 公共属性、统一关联键与可扩展规范（UI 注册表 SSOT）

> **未来扩展总原则（永不膨胀）**：未来新增任意页面、弹窗、抽屉或按钮，**严禁新建页面/按钮专属事件名**，全部收敛至 `page_view`（自动）、`element_viewed`（按需容器/卡点曝光）、`element_clicked`（全量按钮点击）3 个界面事件，并在唯一编译态事实源 [`shared/tracking-registry.ts`](../shared/tracking-registry.ts) 注册 `(area, element)` 与分级标签 `ui_tier`——未注册的埋点会在 `npm run typecheck` 编译期直接阻断。
>
> **3 条曝光边界铁律**：仅对 ① 非首屏默认可见的容器（弹窗、抽屉、浮层、空态/报错横幅）、② 带 `hook_id` + `entry_id` 的登录/付费转化卡点、③ 可折叠核心工作区（如导演助手面板）发 `element_viewed`；页面常驻按钮严禁逐个打曝光，统一以同 `page` 的 `page_view` 作为渗透率分母。

| 字段 | 类型 | 枚举 / 说明 | 所在位置 |
| --- | --- | --- | --- |
| `product` | `string` | 固定 `'opentv'`（用于数仓与其他 OpenDesign 产品隔离） | `properties.product` / `context.runtime` |
| `surface` | `string` | `'web' \| 'desktop' \| 'external_mcp' \| 'server'` | `properties.surface` / `context.runtime` |
| `page` | `string` | **全浏览器事件自动注入**（含自动 `page_view` / `page_engagement` / `page_performance` 与全部自定义事件，优先取事件自身 `context.page.path` 防软路由切页串位），16 值闭集：`home \| projects \| assets \| plugins \| pricing \| mcp \| usage \| remake \| academy \| featured \| skills \| challenge \| settings \| canvas \| storyboard \| other` | `properties.page` |
| `scene` | `string` | 可选，多子页路由自动注入的受控子场景（如设置中心 `/settings/models` → `'providers'`、`/settings/feedback` → `'help'`，白名单闭集） | `properties.scene` |
| `ui_tier` | `string` | **注册表自动注入**（仅 `element_viewed` / `element_clicked`），3 级信号分层：`core`（核心创作/商业化/转化/反馈） \| `navigation`（导航/抽屉/标签切换/入口路由） \| `utility`（画布微操作：撤销/缩放/平移/布局/小地图/折叠/主题语言），供 BI 大盘一键降噪 | `properties.ui_tier` |
| `nav_target` | `string` | 可选（点击跳转去向，优先取注册表默认值或动态路由目标）：`page` 枚举 \| `'modal'` \| `'drawer'` \| `'popover'` \| `'external'` \| `'none'` | `properties.nav_target` |
| `work_id` | `string` | 项目级关联键（经 `toTrackingWorkId` 匿名化；工作区路由 `/projects/:id/...` 下所有浏览器事件自动注入，贯穿前后端与 `page_view`） | `properties.work_id` |
| `chat_id` / `turn_id` | `string` | Agent 会话与轮次关联键（串联 `turn_finished`、`feedback_submitted` 与 Agent 触发的 `generation_finished` / `workflow_run_finished`） | `properties.chat_id` / `properties.turn_id` |
| `locale` | `string` | `'zh-CN' \| 'en-US' \| 'ja-JP' \| 'ko-KR'`（仅浏览器端） | `context.browser.locale` |
| `environment` | `string` | `'prod' \| 'test'` | `context.environment` |
| `app_version` | `string` | 来自 `OPENTV_APP_VERSION` 或 `package.json`（上限 128 字符） | `context.app_version` |
| `sdk.name` | `string` | `'tracert-browser'` / `'tracert-node'` / `'tracert-mcp-stdio'` | `context.sdk.name` |

### 4.2 `element_viewed` 曝光点位清单（编译态注册表 `UI_VIEW_REGISTRY`）

渲染进程的曝光通过 [`useElementViewed`](../web/src/tracking/useElementViewed.ts) 触发，受 [`shared/tracking-registry.ts`](../shared/tracking-registry.ts) 编译态强校验，利用 `useRef` 逻辑去重键防 React 19 `<StrictMode>` 双发，且不写入任何浏览器存储。涉及转化外链/登录的曝光与其按钮共用同一受控 `entry_id`。

| `area` | `element` | `ui_tier` | 额外维度字段 | 触发条件 |
| --- | --- | --- | --- | --- |
| `desktop_update` | `prompt` | `utility` | `prompt_kind`、更新公参（见 4.6） | 原生对话框打开、静音通知触发 `show`，或应用内「新版本已就绪」卡片进入可见状态 |
| `home_banner` | `promo_banner` | `core` | `hook_id: 'home_banner_pricing'` | 顶部 1/10 价模型推广公告横幅曝光 |
| `home_composer` | `agent_picker` / `settings_popover` | `core` | — | 首页导演台智能体/模型选择器或执行设置浮层打开 |
| `provider_setup` | `modal` | `core` | `trigger`（`home_launch \| agent_message \| run_node \| run_workflow \| manual`）、`hook_id: 'provider_setup_gate'`、`entry_id`、`work_id` | 冷启动未配置凭据引导弹窗打开 |
| `pricing_modal` | `modal` | `core` | `hook_id`（来源触点）、`entry_id`、`work_id` | 套餐 / 积分定价弹窗打开 |
| `export_modal` | `modal` / `upgrade_banner` | `core` | `hook_id`、`entry_id`（仅升级横幅）、`work_id` | 导出成片 / ZIP 弹窗或内嵌首次升级横幅曝光 |
| `template_detail` | `modal` | `core` | `template_id`（官方原值 / 自建 `custom`） | 模板详情预览弹窗打开 |
| `canvas_empty_state` | `guide_cards` | `core` | `work_id` | 空白画布冷启动 4 张引导卡片曝光 |
| `canvas_left_rail` | `drawer` | `navigation` | `option_value`（`nodes \| materials \| assets \| add \| tools`）、`work_id` | 画布左侧 5 大功能抽屉展开 |
| `canvas_header` | `jobs_popover` / `billing_popover` / `save_template_popover` | `navigation` / `core` | `work_id` | 画布顶栏任务队列、余额花费或存为模板浮层打开 |
| `canvas_node_error` | `paywall_cta` / `signin_cta` | `core` | `hook_id`（`node_402_topup \| node_403_upgrade \| session_expired_401`）、`entry_id`、`node_type`、`work_id` | 画布节点出现 402/403 计费或 401 登录过期引导条 |
| `model_picker` | `upgrade_cta` | `core` | `hook_id: 'model_picker_upgrade'`、`entry_id`、`option_value`（模态）、`work_id` | 模型选择面板内多模态升级引导可见 |
| `agent_panel` | `panel` / `empty_state` / `session_drawer` / `agent_picker` / `settings_popover` | `core` / `navigation` | `option_value`（`sidebar \| floating`）、`work_id` | 右侧导演助手面板、空态示例卡、历史会话抽屉、模型选择器或设置浮层曝光 |
| `agent_card` | `choice_card` / `approval_card` | `core` | `work_id`、`chat_id`、`turn_id`（选择卡）或 `option_value`（审批类型） | Agent 返回结构化选择卡或危险操作审批卡 |
| `agent_error` | `paywall_cta` / `signin_cta` | `core` | `hook_id`（`agent_topup \| agent_upgrade \| agent_auth_signin`）、`entry_id`、`work_id` | Agent 面板出现余额不足 / 套餐受限 / 未登录引导卡 |
| `billing_toast` | `paywall_cta` | `core` | `hook_id`（`toast_billing_topup \| toast_billing_upgrade`）、`entry_id`、`work_id` | 全局计费告警 Toast 出现升级/充值 CTA |
| `session_expired_bar` | `banner` | `core` | `hook_id: 'session_expired_401'`、`entry_id`、`work_id` | 顶部全局会话过期恢复横幅可见 |

### 4.3 `draft_edited` 动笔事件

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `area` | `string` | `'home_composer'` |
| `input_kind` | `string` | `'text'` |
| `draft_id` | `string` | 单次输入草稿会话 UUID，与 `home_composer.launch_prompt` 串联 |
| `page` | `string` | 自动注入 `'home'` |

- 触发规则：仅在非输入法合成态（`!isComposing`）下从空白首次输入非空内容时触发一次，清空或提交后重置状态；**严禁上报输入正文与字数细节以外的敏感文本**。

### 4.4 `element_clicked` 点位清单（编译态注册表 `UI_CLICK_REGISTRY`）

所有按钮点击均受 [`shared/tracking-registry.ts`](../shared/tracking-registry.ts) 编译态强校验，自动附带 `ui_tier`（`core` / `navigation` / `utility`）、默认 `nav_target`、当前 `page` 与路由推导 `work_id`；同类按钮组通过 `option_value` 复用单一 `element` 防止枚举膨胀。

| `area` | `element` | `ui_tier` | 关键维度字段 | 触发入口 |
| --- | --- | --- | --- | --- |
| `desktop_update` | `prompt` | `utility` | `option_value`、`prompt_kind`、更新公参（见 4.6） | 原生更新对话框返回用户选择、用户点击就绪通知，或点击应用内卡片及设置里的重启按钮 |
| `sidebar` | `brand_logo` / `nav_item` / `open_pricing` / `open_account_menu` / `switch_theme` / `switch_locale` / `open_settings` / `open_shortcuts` / `open_feedback` / `open_help` | `navigation` / `core` / `utility` | `option_value`（导航项/主题/语言）、`nav_target`、`hook_id` | 首页左侧栏全部导航、社区入口、会员/账户菜单与右下角帮助 |
| `home_banner` | `open_pricing` / `dismiss` | `core` / `utility` | `hook_id: 'home_banner_pricing'` | 顶部 1/10 价模型推广横幅点击与关闭 |
| `project_tab_bar` | `back_home` / `switch_project_tab` / `close_project_tab` / `open_project_switcher` / `open_feedback` / `open_github` | `navigation` / `core` / `utility` | `work_id`、`trigger`（`tab \| project_switcher \| host_select`） | 顶部全局项目标签栏回首页、切/关项目标签、项目下拉、问题反馈与 GitHub Star |
| `skill_marketplace` | `filter_category` | `core` | `category`（`'all'` 或分类组 ID） | 技能广场切换分类筛选 |
| `skill_marketplace` | `view_detail` | `core` | `skill_id`（自定义本地导入统一脱敏为 `'custom'`）、`category`、`origin`（`'official' \| 'hosted' \| 'custom'`） | 打开技能详情弹窗 |
| `skill_marketplace` | `install_skill` | `core` | `skill_id`（官方 ID、`'all'` 或 `'custom'`）、`host`、`scope`（`'single' \| 'all'`） | 安装单个或同步全部技能到本机 Agent 目录 |
| `skill_marketplace` | `toggle_skill` | `core` | `skill_id`（自定义脱敏为 `'custom'`）、`enabled`（boolean） | 启用或停用技能对 MCP 与 `/` 入口的开放 |
| `skill_marketplace` | `import_custom_skill` | `core` | `category`、`file_count`（不含本地路径与自定义目录名） | 导入本地自定义 Skill 目录成功 |
| `skill_marketplace` | `mount_skill` | `core` | `skill_id`（自定义脱敏为 `'custom'`）、`source`（`'marketplace' \| 'home_slash' \| 'agent_slash'`） | 将技能挂载到创作页或画布 Agent 对话框 |
| `home_composer` | `open_import_menu` / `attach_files` / `attach_folder` / `import_files_to_canvas` / `link_folder` / `import_zip` / `open_mention` / `select_mention` / `open_slash` / `select_slash` / `open_agent_picker` / `select_agent` / `select_model` / `open_settings` / `switch_agent_mode` / `toggle_permission` / `select_aspect_ratio` / `starter_pill` / `launch_prompt` | `core` | `option_value`（归一化 Agent / 快捷指令 / 比例 / 示例 ID）、`model_id`、`draft_id`、`position`、`attachment_count`、`trigger` | 首页导演台全部输入工具、附件/导入、`@` 引用、`/` 指令、切智能体/模型、参数设置、示例词条与提交 |
| `featured_wall` | `view_all_templates` / `filter_category` / `filter_mode` / `open_template_detail` / `use_template` | `navigation` / `core` | `option_value`、`template_id`、`position`、`trigger` | 首页精选模板「全部模板」、分类/模式筛选、查看详情与直接使用模板 |
| `template_detail` | `use_template` / `dismiss` | `core` | `template_id` | 模板详情弹窗使用模板或主动关闭 |
| `project_create` / `project_import` / `projects` | `create_blank` / `link_folder` / `import_zip` / `download_bundle` | `core` | `trigger`、`work_id` | 各入口新建空白项目、关联目录、导入与下载项目包 |
| `usage` | `open_pricing` | `core` | `hook_id: 'settings_usage_pricing'` | 积分与用量页打开定价 |
| `canvas_header` | `rename_project` / `switch_canvas` / `create_canvas` / `open_canvas_switcher` / `delete_canvas` / `undo` / `redo` / `retry_sync` / `open_jobs` / `open_budget_models` / `open_pricing` / `open_billing` / `refresh_balance` / `switch_workspace` / `open_usage_settings` / `open_account_settings` / `reopen_agent` / `open_save_template` / `save_template` / `open_more_menu` / `open_export` | `core` / `navigation` / `utility` | `work_id`、`option_value`（`video \| bundle` / 模板品类）、`hook_id`、`trigger` | 工作区顶栏全局账户/余额浮层、画布二级顶栏按钮、「更多」菜单与工作区 Agent 悬浮入口（`reopen_agent`） |
| `canvas_left_rail` | `toggle_drawer` / `open_settings` / `open_shortcuts` / `open_help` | `navigation` / `utility` | `option_value`（`nodes \| materials \| assets \| add \| tools`）、`trigger`（`open \| close`）、`work_id` | 画布左侧 5 个抽屉开关与左下角设置/快捷键/帮助 |
| `canvas_bottom_bar` | `open_tool_menu` / `switch_tool_mode` / `switch_input_mode` / `open_view_menu` / `auto_layout` / `open_zoom_menu` / `set_zoom` / `fit_view` / `toggle_minimap` | `utility` / `navigation` | `option_value`（`select \| pan`、`auto \| trackpad \| mouse`、缩放档位、`on \| off`）、`work_id` | 画布底部控制条全量工具、布局、缩放、适应视口与小地图 |
| `canvas_create` | `add_node` / `add_preset_chain` | `core` | `node_type` / `option_value`、`trigger`（`empty_guide \| add_drawer \| quick_connect \| context_menu \| all_tools`）、`work_id` | 空画布卡片、抽屉、连线快建与右键菜单添加节点或预设链 |
| `canvas_run` | `run_node` / `run_selected` / `run_stale` / `run_all` / `cancel_job` / `run_blocked` | `core` | `node_type`、`option_value`、`work_id` | 节点停靠栏、多选条、右键菜单、底栏运行、取消或校验阻断。节点顶部的重新生成按钮和画布右键菜单的批量重新生成操作各记录一次 `run_stale`。底栏「运行当前分镜」记为 `run_selected`，附带 `option_value=current_shots`。「运行全部」无论从主按钮还是分支菜单触发，都只记一次 `run_all`。停靠栏提前拦截空提示词时记录一次 `run_blocked`，工作流有多项错误时只记录首个原因 |
| `node_dock` | `select_model` / `select_take` | `core` | `node_type`、`option_value`、`work_id` | 节点停靠栏切换模型或历史 Take |
| `canvas_node_error` | `node_402_topup` / `node_403_upgrade` / `open_byok` | `core` | `hook_id`、`entry_id`、`node_type`、`work_id` | 节点计费报错点击充值/升级或切换 BYOK |
| `template_quick_edit` | `select_step` / `dismiss` | `core` / `utility` | `work_id` | 模板快速编辑切步或关闭 |
| `stage3d` | `add_stage3d` / `open_sculta` / `open_director_3d` / `sync_cameras` / `build_scene` | `core` | `trigger`、`option_value`、`work_id` | 左侧 3D 场景按钮、3D 节点与 Sculta 工作室交互 |
| `storyboard` | `stitch_all` | `core` | `work_id` | 故事板一键合成成片 |
| `workspace_chrome` / `overlay` | `switch_view_mode` / `open_modal` | `navigation` / `core` | `view_mode`、`nav_target`、`modal_kind`、`work_id` | 切换无限画布 / 故事板视图与打开 3D 导演/剪辑工作台 |
| `agent_panel` | `open_session_drawer` / `create_session` / `compact_session` / `export_session_md` / `toggle_dock` / `starter_prompt` / `open_attach_menu` / `open_mention` / `open_slash` / `open_agent_picker` / `select_agent` / `select_model` / `open_settings` / `switch_agent_mode` / `toggle_permission` / `switch_followup_mode` / `send_message` / `stop_turn` | `core` / `navigation` / `utility` | `option_value`（归一化 Agent / 模式 / 策略 / 停靠态）、`model_id`、`position`、`trigger`（`button \| enter`）、`work_id`、`chat_id` | 右侧导演助手顶栏、空态示例卡、输入工具栏、切模型/策略与发送/中止 |
| `agent_card` | `confirm_choice` / `approve_tool` / `reject_tool` | `core` | `work_id`、`chat_id`、`turn_id` | 选择卡确认与危险操作审批通过/拒绝 |
| `agent_error` / `billing_toast` / `session_expired_bar` / `model_picker` | `signin_cta` / `agent_topup` / `agent_upgrade` / `toast_billing_topup` / `toast_billing_upgrade` / `dismiss` / `model_picker_upgrade` | `core` | `hook_id`、`entry_id`、出站参数、`work_id` | 各类报错卡、计费 Toast、会话过期条与模型选择器升级转化 |
| `provider_setup` / `pricing_modal` / `export_modal` | `open_byok` / `open_local_h3` / `continue_after_ready` / `open_pricing` / `open_upgrade` / `open_recharge` / `start_stitch` / `download_bundle` / `export_first_upgrade` / `dismiss_upgrade` / `dismiss` | `core` | `hook_id`、`entry_id`、`trigger`、`work_id` | 三大核心转化弹窗主动作、外链转化与对称关闭 |
| `mcp_hub` | `copy_config` / `run_self_check` / `install_host` / `uninstall_host` / `sync_all` | `core` | `option_value`（白名单宿主 ID / transport） | MCP Hub 一键安装/卸载、复制配置、自检与全量同步 |
| `settings_local_h3` / `settings_providers` / `settings_account` / `settings_usage` / `account` | `connect_local_h3` / `start_local_h3` / `save_provider` / `test_provider` / `open_go` / `open_console` / `manage_subscription` / `open_recharge` / `signin_click` / `signout_click` | `core` | `provider_id`、`hook_id`、`entry_id`、`work_id` | 本地 H3、供应商配置、官网/订阅跳转与全站登录/登出 |

桌面签名配置关闭定价时，隐藏的定价入口和付费按钮不产生点击或曝光。维护公告替换推广横幅期间不计入 `promo_banner`，公告正文不进入埋点。

独立版 Pricing 入口使用 `element_clicked` 的 `open_pricing`，目标为 `nav_target=pricing`。侧栏链接和账号菜单使用 `sidebar_pricing`，首页横幅使用 `home_banner_pricing`，画布使用 `canvas_header_pricing`。每次点击只上报一次。直接访问页面、轮询余额和返回窗口不补发点击事件。事件不含金额、工作区、登录意图或支付地址。

### 4.5 服务端与 MCP 终态事件私参

- **统一错误分类 `error_category`**：由 [`classifyTrackingError`](../shared/tracking-config.ts) 优先解析结构化错误对象（`billing.code`、`authExpired`、`status`、`code`），闭集枚举为：
  `insufficient_balance | tier_limit_exceeded | auth_expired | cancelled | timeout | auth | rate_limit | media_tool | not_found | validation | network | runtime | unknown`（绝不传原始异常文本或 stderr）。

- **`account_sign_in_result`**
  - `source_product`: 固定 `'opentv'`；`source_detail`: 固定 `'opentv_studio_login'`
  - `hook_id`: 白名单触点 ID（见第 5 节，缺省回退 `'settings_account_signin'`）
  - `entry_id`: 与前端 `element_viewed` / `account.signin_click` 共用的 UUID
  - `entry_occurred_at`: ISO-8601 UTC 时间戳
  - `outcome` 取 `success | failure | cancelled | timeout`，`duration_ms` 为整数毫秒。一个登录进程只上报一次终态，重复点击复用当前授权。重新开始会先取消旧进程。
  - 登录专用 `error_category` 仅在非成功时上报。用户取消、网页拒绝授权（`oauth_denied`）记 `cancelled`，授权过期、等待授权链接或确认超时记 `timeout`。浏览器启动失败后仍允许手动完成，若最终等待超时则记 `outcome=timeout` 和 `error_category=browser_open_error`。
  - 其他失败类别为 `network_error`、`browser_open_error`、`credential_persist_error`、`vela_binary_missing`、`invalid_authorization_url`、`invalid_state`、`runtime`（无法识别）。旧版连接器按已知诊断和退出码归类。
  - 可选 `exit_code` 为已知的进程退出码（整数）。可选 `auth_stage` 只取匹配本次尝试的 jsonl-v1 阶段 `attempt_started | device_auth_create_result | activation_ready | browser_open_result | device_authorization_result | token_exchange_result | credential_persist_result`。不上传授权 URL、设备码、原始输出、错误文本或凭据。
- **`work_created`**
  - `work_id`: 匿名化项目 ID（必填）
  - `source`: `'blank' | 'home_prompt' | 'template' | 'link_folder' | 'import_zip' | 'remake' | 'adapt'`（必填；含项目模板、画布模板 `/canvases/from-template`、翻拍 Remake 与短剧改编 Adapt）
  - `caller`: `'ui' | 'agent' | 'external_mcp'`（必填）
  - `project_kind`: `string`（可选）；`template_id`: `string`（可选，官方原值 / 自建 `'custom'`）；`aspect_ratio`: `string`（可选）
- **`generation_finished`**（`WorkflowExecutor.runNode`、Sculta 3D 构建/渲染及 Remake/Retake 终态单点发射）
  - `work_id`: 项目 ID；`chat_id` / `turn_id`: 仅 Agent 触发时附带
  - `node_type`: `'text' | 'script' | 'director' | 'image' | 'video' | 'audio' | 'editor' | 'stage3d'`
  - `model`: 归一化模型 ID（自定义供应商归一 `'custom_model'`，Sculta 固定 `'sculta-3d'`）；`model_provider`: 白名单供应商 ID（自定义归一 `'custom_byok'`，Sculta 为 `'sculta'`）
  - `billing_route`: `'platform' | 'local' | 'byok'`
  - `attempt_no`: `number`（该节点第几次生成尝试，从 1 递增，便于区分首次生成与失败/不满意重试）
  - `caller`: `'ui' | 'agent' | 'external_mcp'`（必填）
  - `run_scope`: `'single_node' | 'workflow'`（必填，与 `caller` 正交，彻底补齐整图批量执行中子节点生成数据）
  - `duration_ms`: 整数毫秒；`estimated_cost_usd`: 最多 6 位小数；`outcome`: `'success' | 'failure' | 'cancelled'`；`error_category`: 仅非 `success` 时上报
- **`workflow_run_finished`**（`WorkflowExecutor.runWorkflow` 唯一发射点）
  - `work_id`: 项目 ID；`chat_id` / `turn_id`: 仅 Agent 触发时附带；`caller`: `'ui' | 'agent' | 'external_mcp'`
  - `total_nodes` / `executed_nodes` / `succeeded_nodes` / `failed_nodes` / `cancelled_nodes`: 节点计数明细
  - `duration_ms`: 整数毫秒；`outcome`: `'success' | 'failure' | 'cancelled'`；`error_category`: 仅非 `success` 时上报
- **`export_finished`**
  - `work_id`: 项目 ID；`export_kind`: `'video_stitch' | 'project_zip'`；`format`: `'mp4' | 'zip'`；`caller`: `'ui' | 'agent' | 'external_mcp'`
  - 覆盖完整 `POST .../stitch`（含 pre-stitch 校验失败）、`POST .../export`、Remake 成片拼接与自动补拍重拼，以及 MCP 导出/合成。
  - `duration_ms`: 整数毫秒；`outcome`: `'success' | 'failure' | 'cancelled'`；`clip_count` / `has_subtitles`（仅 `video_stitch`）；`error_category`: 仅非 `success` 时上报
- **`turn_finished`**
  - 异步 `/turn`、阻塞式 `/messages` 与队列排空使用同一计数规则；预检拒绝、入队与 `steer` 追加不另计。
  - 仅在内存中保留提交时已校验的 `trackingContext` 与账号归因，不落盘、不进 SSE；服务重启后失去归因的队列任务不补报。
  - `work_id` / `chat_id` / `turn_id`: 关联键；`agent_id`（内建 ID 或 `'custom'`）；`agent_mode`: `'auto' | 'plan' | 'canvas-only'`
  - `model_id` / `billing_route`: 归一化 Agent 模型与计费通道
  - `tool_call_count` / `tool_failure_count` / `attachment_count`: 轮次工具与附件统计
  - `is_work_modified` / `had_choice_card` / `had_approval_card`: 是否实际修改画布/文件、是否产出选择卡或审批卡
  - `duration_ms`: 轮次实际执行耗时（不含排队等待）；`outcome`: `'success' | 'failure' | 'cancelled'`（用户主动停止记 `outcome: 'cancelled'` 且 `error_category: 'cancelled'`）；`error_category`: 仅非 `success` 时上报
- **`feedback_submitted`**
  - `submission_id`: 每次提交生成的 UUID v4；`feedback_id`: `<chat_id>:<turn_id>`；`feedback_scene`: 固定 `'turn'`
  - `action`: `'rate' | 'update'`（首次评价 vs 修改评价）；`rating`: `'positive' | 'negative'`
  - `reason_tags`: 白名单枚举数组（`accurate | good_workflow | off_target | too_slow | wrong_workflow | other`）；`has_note`: `boolean`（绝不上报备注正文）
  - `work_id` / `chat_id` / `turn_id`: 关联键
- **`tool_call_finished`**
  - `tool_name`: `opentv_*` MCP 工具名；`transport`: `'http' | 'stdio'`；`duration_ms`: 整数毫秒；`outcome`: `'success' | 'failure'`；`error_category`: 仅失败时上报。
  - Studio 托管 CLI Agent 通过 `POST /mcp?turn=...` 调用时复用发起轮次 `surface`；进程内 Pi Agent 调用通过 `skipToolCallTracking` 跳过，不与 `turn_finished` 混计。

#### Agent 与 MCP 连接结果

`agent_connect_finished` 每次操作记录一次 `action=inspect / mcp_check / mcp_setup / mcp_sync / auto_connect`、`outcome=success / failure` 和整数毫秒 `duration_ms`，失败另记有界 `error_category`。检测成功指已安装、无发现错误且未明确缺少认证。检查须所选传输均通过，配置如有验证则计入验证结果。跳过预演、无实际连接的自动扫描和未执行的同步。启动自动连接使用 server，用户请求沿用请求上下文和 DNT。不传 Agent 名称、宿主、端点、配置或输出。

### 4.6 桌面更新

主进程通过 [`updateTracking.ts`](../desktop/src/updateTracking.ts) 复用 `OpenTvTracker`，本机服务停止后仍能记录安装错误。打包的 stable 和 test 更新渠道共用同一流程，开发版、none 渠道、Test API 不上报。主进程按本机服务的配置路径检查用户授权，沿用环境禁用、测试静默和配置损坏时停报的规则。

所有更新事件均附带 `surface=desktop`、`current_version`、`target_version`、`platform`、`arch`、`update_source`、`release_channel`（均按实际更新渠道取 stable 或 test）。test 渠道额外允许数字后缀 `-test.N`，其余版本只保留三段数字，去掉可选前缀 `v`，未知或不合规时填 `unknown`。错误仅传 `error_category`，取值限定为 `network`、`checksum`、`signature`、`disk`、`other`、`not_applied`（仅安装确认），以及 `notification_disabled`、`platform_unavailable`、`dropped`（仅就绪通知展示失败）。不传异常原文、日志、路径、用户名、URL 或查询参数。

| 事件 | 计数与属性 |
| --- | --- |
| `desktop_update_check_started`、`desktop_update_check_finished` | 两者都带 `trigger`，取首次发起的 `startup`、`scheduled`（每四小时随机浮动 ±15 分钟与唤醒复查）或 `manual`。并发加入同一次检查只计一次。`metadata_only=true` 表示仅检查元数据，包括已有就绪版本时的定时复查、便携版和 AppImage。手动操作也复查就绪版本。安装前的安全复查不独立上报。结束时带整数毫秒 `duration_ms`（检查开始到元数据返回或失败）及 `outcome=current / available / failure`，发现新版后下载失败不改变检查结果。 |
| `desktop_update_download_started` | 仅自动下载路径在发现新版后记录一次，含校验缓存包，不含已有就绪包的元数据复检。 |
| `desktop_update_download_finished` | `outcome=success / failure`、整数毫秒 `duration_ms`、布尔值 `differential`。根据 electron-updater 6.8 的差分与回退日志前缀在本地判断，回退全量或未观察到差分时为 `false`。`transferred_bytes` 和 `total_bytes` 是最后一次下载进度回调的已传输字节及计划传输字节（差分时为增量，回退时为全量），无进度回调则不传。macOS 下载完成指 ZIP 摘要已校验，Squirrel 验签延至安装前。复用已暂存版本或交给浏览器下载不计。 |
| `element_viewed`、`element_clicked` | `area=desktop_update`、`element=prompt`、`ui_tier=utility`、`page=other`、`prompt_kind=restart / release / notification / banner / settings`。静音通知以系统 `show` 为曝光，通知本体和操作按钮点击合计一次 `restart_install`。`banner` 是主窗口里的「新版本已就绪」常驻卡片：更新下载并校验完成且没有最低版本强制升级时显示，与系统通知是否弹出无关。每段可见期（就绪后首次显示、稍后到期再现、换版本或下次启动）只记一次曝光，渲染进程重载或重开窗口不重复计；点击记 `restart_install` 或 `later`，`later` 让本版本卡片隐藏 24 小时或到下次启动，到期由定时器、Mac 唤醒或窗口重新获得焦点触发再现。同一版本累计最多曝光 3 次，达到上限并收起后只保留可展开的小标记，不重复计曝光（跨启动计数，用户数据目录的 `update-reminders.json` 只记版本号和次数），设置里也保留状态和重启按钮。`settings` 是设置「关于」里的重启按钮，只记点击不记曝光。两者都由 Electron 主进程经更新埋点上报，受同一遥测同意控制；点击重启后按正常的 `install_started` 流程计安装，有任务运行而被拒绝时没有后续安装事件。点击的 `option_value` 为 `restart_install / later / open_download / skip_version`，仅打开下载页时 `nav_target=external`，其余为 `none`。 |
| `desktop_update_prompt_failed` | `outcome=failure`、`prompt_kind`、`action=show / open / skip`。打开下载页失败仍保留用户的点击意图。`prompt_kind=notification` 时 `error_category` 只取有界类别：`notification_disabled`（Windows 设置或应用能力阻止通知 0x803E0111 / 0x803E0112 / 0x803E0114，macOS 未授权通知）、`platform_unavailable`（通知平台不可用 0x803E0105 或权限不足 0x803E0208）、`dropped`（未展示即被丢弃 0x803E0207），其余为 `other`；不上报 Electron 返回的原文。通知失败或系统不支持通知时，应用内就绪卡片照常显示。 |
| `desktop_update_install_skipped` | `reason=location / offline / withdrawn`。位置不符合且有可用更新时才记 location 跳过。macOS 预检和检查事件携带有界 `install_location=applications / volume / translocated / outside / read_only`，无本地路径。退出复检离线或 3 秒超时只跳过安装。立即重启时仍按原口径上报复检错误。 |
| `desktop_update_install_started` | 同进程内成功下载后再安装时附 `time_since_download_ms`（单调时钟整数毫秒，含缓存命中后的等待时间）。停止本机服务后，按首个已就绪版本记录 `install_mode=quit / restart`（正常退出 / 立即重启）。用户数据目录的 `pending-update.json` 记录目标版本、方式、来源版本、开始时间和必要的补报状态。安装前复查不通过时取消安装。退出安装和重启安装都先等 SDK 排空，3 秒后仍有 pending 再等最多 1.5 秒。仍未确认时下次启动先补报 started。开始和完成事件各自持久化随机 UUID，重试沿用相同的 SDK 事件 ID，采集端可按 ID 去重。 |
| `desktop_update_install_finished` | `install_mode`、`outcome=success / failure`。附 `from_version` 和从安装开始到首启或报错的 `duration_ms`（含用户等待时间，时钟回拨按零计）。旧标记无来源时记 unknown，缺时间则不传耗时。下次启动消费标记并立即排空，运行版本匹配才记成功。首次启动先原子写入独立的 `pending-update-results.json`，保留最近 8 次首次观察结果和时间供补报，确认排空或撤回授权后删除，不覆盖新安装标记。两个有效版本不符且无已知错误时记 `failure / not_applied`，无法区分安装器失败、取消和手动换版。已知错误优先，授权撤回或标记非法时丢弃。立即重启时，联网复核失败、Squirrel 验签失败、停止服务或安装错误当场报一次失败并清理标记。安装前复核报错可以没有对应的 `install_started`，撤回或替换安装包不算安装失败。退出钩子内的安装错误只追加白名单类别，留待下次启动上报一次失败。未确认的安装没有终态。 |

### 4.7 桌面启动与会话健康

[主进程](../desktop/src/main.ts) 获得单实例锁后，启动、会话和原生更新共用一个 [OpenTvTracker](../desktop/src/desktopTracking.ts)。健康事件带 `surface=desktop`、`current_version`（三段数字，无法解析时为 `unknown`）、`release_channel`（`stable` 正式构建或 `candidate` 测试渠道、关闭更新或可切环境的候选构建）、`platform`、`arch`。分发来源另用已有的 `first_utm_source`。候选包只有使用 Prod API 时才可能记录健康事件。更新渠道独立选择，stable 和 test 渠道均可上报更新事件。开发版、Test API、CI、环境禁用、缺少站点配置或配置损坏均停报。首次安装还没有 config.json 时沿用使用统计默认开启的规则，不另设诊断通道。

- `desktop_launch_finished` 每个主进程至多一次。首次 `loadURL` 成功且窗口已在 `ready-to-show` 显示后记 `outcome=success`。以进程启动为零点，`electron_ready_ms`、`sidecar_ready_ms`、`window_revealed_ms` 是各节点累计整数毫秒，`duration_ms` 为到终态的总耗时。该指标衡量窗口启动，不代表 React 已可交互。重开窗口不重复计数。
- 启动异常记 `outcome=failure`、`failure_stage=electron / sidecar / window`、`classifyTrackingError` 分类的 `error_category` 和已到达节点耗时，退出前最多排空 1 秒。若进程消失且只留下启动阶段，下次启动补记 `error_category=interrupted`，不推测耗时。用户确认退出或关闭尚在加载的窗口后取消启动记录，不算失败。选择「留下」则继续记录启动结果。启动失败不再计入运行期会话。
- `desktop_session_ended` 在下次同渠道启动时回报已成功启动的上一会话。按事件属性 `current_version`、`arch` 和原 `identity.session_id` 归属，采集时的 `context.app_version` 可能已升级。版本无法解析时，当次启动记为 `unknown`，下次启动丢弃无法归属版本的记录。主窗口渲染器 `crashed` / `oom` 或未正常退出且期间发现新 Crashpad `.dmp` 记 `status=crashed`。正常退出、系统关机或注销记 `exited`。无崩溃证据的非正常退出记 `abnormal`，单独观察。只检查文件时间，不读内容、不传文件名或路径。检查本地 Crashpad 目录及当前渠道独立的上传目录。Crashpad 启动失败或转储已清理时，主进程崩溃可能落入 `abnormal`。
- 用户数据目录 `desktop-session.json` 只保留一条记录（随机会话 UUID、启动时间、版本、渠道、架构和状态）。复用现有匿名安装身份，不新增设备标识。写入、发送和退出时复核授权。检测到撤回、渠道不符或记录损坏时丢弃，不在恢复授权后补发。没有再次启动、创建记录前退出、离线或磁盘故障均可能缺样。

### 4.8 桌面启动与内存

稳定版主进程复用原生更新的 `OpenTvTracker`、授权和环境检查，两项事件都带 `platform`、`arch` 和 `surface=desktop`。开发版、候选版和自动化测试不发送。无项目内容、路径、PID、堆快照或新增持久标识。

- `desktop_startup` 每个进程最多一次。以 Node 单调时钟原点为零，记录 `process_entry_ms`、`electron_ready_ms`、`sidecar_spawn_ms`、`sidecar_ready_ms`、`window_shown_ms`、`home_interactive_ms`，单位为毫秒。窗口创建即显示，服务与窗口的先后顺序可变。首页挂载并经过两帧、元素可见时记录最后一项，作为可交互近似值。未到达首页的启动不计入。启动前已有 Chromium Preferences 时 `startup_type=warm`，否则为 `cold`，仅区分已有和新建配置，无法判断 OS 页缓存。
- `desktop_memory_sample` 首次在初始化采样器 30 秒后，每 60 秒一次。记录 `uptime_ms` 和以字节计的 `main_rss_bytes`、`renderer_rss_bytes`、`gpu_rss_bytes`、`utility_rss_bytes`、`sidecar_rss_bytes`。同类 Chromium 进程按工作集求和，缺失的项省略。主进程只在授权时请求子进程 RSS，等待期间撤回授权也会丢弃本次采样。

---

## 5. UTM 归因与出站转化链路（对齐公司 OpenDesign / AMR 数仓规范）

### 5.1 入站 UTM 采集、白名单校验与双层持久化

1. **支持参数与字符白名单**（实现见 [`shared/tracking-config.ts`](../shared/tracking-config.ts)）：
   - `utm_source`：`^[A-Za-z0-9_.-]{1,64}$`
   - `utm_medium` / `utm_campaign` / `utm_content` / `utm_term` / `ref`：`^[A-Za-z0-9_.-]{1,128}$`
   - `referring_domain`：自动解析外部 HTTP(S) `document.referrer` 的纯域名（同源忽略、丢弃路径与 query，防 PII 泄露）
   - 任何含空白、邮箱、路径斜杠、HTML/脚本字符或超长字符串的参数都会被直接丢弃，绝不落盘也不上报。
2. **Web / Electron Renderer 双层存储**（实现见 [`web/src/tracking/tracert.ts`](../web/src/tracking/tracert.ts)）：
   - 首次触达 `first_touch`：`localStorage['opentv.tracking.first_touch']` — 仅在首次携带合法 UTM/外部 referrer 或服务端下发 `installUtm` 时写入一次，后续访问**永不覆写**。
   - 当前会话 `session_utm`：`sessionStorage['opentv.tracking.session_utm']` — 当前访问 URL 携带任一合法 UTM 参数时覆盖刷新（不混拼旧 `first_touch` 子字段）。
   - **严格 fail-closed 门禁**：模块加载期仅在内存暂存首次到达 URL，在 `/api/settings` 确认 `telemetryEnabled === true` 且未触发 DNT / `OPENTV_TELEMETRY=0` / 未配置 `spmA` / 本地开发静默前**零读取、零写入 `localStorage`/`sessionStorage`**。
3. **Desktop / CLI 安装与首次启动归因**（实现见 [`server/tracking.ts`](../server/tracking.ts)、[`desktop/src/sidecar.ts`](../desktop/src/sidecar.ts)、[`scripts/setup-mcp.ts`](../scripts/setup-mcp.ts)）：
   - `tracking-identity.json`（位于 `~/.opentv/tracking-identity.json`，权限 `0600`，原子写入）普通启动**永不覆写已有首次归因**；仅显式 `npm run setup -- --host <host> --utm-source <channel>` 且遥测开启时创建/更新 `utm_source` 并保留原 `installation_id`。
   - Web API 请求头透传：`web/src/api/client.ts` 在遥测激活且非 DNT 时通过 `X-OpenTV-First-Utm-*` 与 `X-OpenTV-Utm-*` 分别透传首访与当前会话快照，服务端 `extractRequestTrackingContext()` 合并写入后端业务事件。

### 5.2 事件公参归因字段字典

所有前后端与 MCP 事件在存在合法归因时自动附带以下字段（同时写入 `properties` 与标准 `context.attribution`）：

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| `utm_source` | 生效归因（会话优先，否则首次） | 标准渠道标识，与数仓通用字段对齐 |
| `od_utm_source` | 同 `utm_source` | 公司 OpenDesign / OpenGame 数仓兼容字段 |
| `utm_medium` / `utm_campaign` / `utm_content` / `utm_term` | 生效归因 | 标准广告/活动维度（仅在当前生效触达中存在时上报） |
| `utm_ref` | 生效归因的 `ref` | 推荐人/分销标识 |
| `first_touch_source` / `first_utm_*` | `first_touch` | 首次获客归因快照（长期不变） |
| `session_source` / `session_utm_*` | `session_utm` | 当前会话归因快照 |
| `context.attribution` | Tracert 标准上下文 | 结构化归因对象（含 `utm_*`、`od_utm_source`、`referring_domain`、`first_touch`、`session`） |

### 5.3 出站转化链接与 `entry_id` 闭环串联

所有站内指向 OpenDesign Go / 官网套餐 / 订阅升级 / 积分充值的外链统一由 [`buildOpenDesignOutboundUrl`](../shared/tracking-config.ts) 与 [`AttributedOutboundLink`](../web/src/components/common/AttributedOutboundLink.tsx) 生成（**严禁在 `web/src` 中手写裸 `<a>` 链接**）：

| URL 参数 | 值规范 | 用途 |
| --- | --- | --- |
| `workspaceId` | OpenDesign TV 已确认的当前工作区 | 仅用于控制台升级和充值路由，关闭归因时保留，不写入点击事件 |
| `od_origin` | 固定 `opentv` | 对齐 AMR `openDesignAmrSourceProductSchema` |
| `od_entry_source` | `opentv_<hook_id>` | 对齐 AMR `openDesignAmrEntrySourceSchema` |
| `od_entry_id` | 每次点击独立生成的 UUID v4 | 与 `element_viewed.properties.entry_id`、`element_clicked.properties.entry_id` **精确一致**，点击后通过 `onEntryIdRotated` 自动轮换新 UUID |
| `od_entry_at` | 点击时刻 ISO-8601 UTC | 跨端点击-到达时间窗口校验 |
| `hook_id` | 闭集白名单 `OPENTV_HOOK_IDS` | 精确归因到具体页面与按钮位置 |
| `utm_source` | 固定 `opentv` | 客户端引流来源 |
| `utm_medium` | `pricing_modal` / `settings_account` / `settings_usage` 等 | 站内触点模块 |
| `utm_campaign` | `pricing` / `opendesign_go` / `billing_upgrade` / `billing_recharge` | 转化目标分类 |
| `od_placement_id` | 当前项目的模板 ID（可选） | 关闭归因时省略 |
| `plan` | 推荐套餐（可选，当前为 `plus`） | 关闭归因时省略 |
| `utm_content` | 同 `hook_id` | 细粒度按钮位 |

- **曝光→点击→出站/登录 `entry_id` 三段精确对齐**：父组件生成受控 `entryId` 传入 `useElementViewed` 与 `AttributedOutboundLink`（或 `loginOpenDesign({ hookId, entryId })`），保证 `element_viewed.entry_id === element_clicked.entry_id === 出站 URL od_entry_id / account_sign_in_result.entry_id`，点击后通过 `onEntryIdRotated` 轮换新 UUID。
- **隐私退化规则**：关闭遥测开关、开启 DNT/GPC 或环境强制关闭遥测时，外链退化为干净目标 URL（不含 `od_*` / `utm_*`），且点击零上报。
- **闭集 `OPENTV_HOOK_IDS` 清单**：
  - 定价入口：`home_banner_pricing`、`sidebar_pricing`、`canvas_header_pricing`、`settings_usage_pricing`
  - 冷启动与登录触点：`provider_setup_gate`、`sidebar_signin`、`canvas_avatar_signin`、`model_manager_signin`、`session_expired_401`、`agent_auth_signin`、`mcp_account_signin`（`surface=external_mcp`；`opentv_account_login` 与 `opentv_account_status` 每次调用各记录一次 `tool_call_finished`，仅发起登录的调用绑定 `account_sign_in_result`，授权链接、凭据与 vela 输出不得上报）
  - 计费报错与弹窗转化：`pricing_modal_plans`、`pricing_modal_upgrade`、`pricing_modal_recharge`、`pricing_modal_signin`、`agent_topup`、`agent_upgrade`、`toast_billing_topup`、`toast_billing_upgrade`、`node_402_topup`、`node_403_upgrade`、`model_picker_upgrade`、`export_first_upgrade`（只接受校验通过的 OpenDesign HTTPS 地址，未登录独立版用户点击控制台升级或充值入口时打开公开价格页，确认工作区后才可跳转至计费控制台）
  - 设置中心账号与订阅：`settings_account_signin`、`settings_account_console`、`settings_subscription_manage`、`settings_subscription_recharge`

### 5.4 仓库 README 与宣发外链规范

仓库文档中指向 `https://go.open-design.ai/` 的引流链接统一采用以下规范（已有自动化回归测试防漂移）：

- `README.md`：`https://go.open-design.ai/?utm_source=github&utm_medium=referral&utm_campaign=opentv&utm_content=readme_en`
- `README.zh-CN.md`：`https://go.open-design.ai/?utm_source=github&utm_medium=referral&utm_campaign=opentv&utm_content=readme_zh`
- `README.ja.md`：`https://go.open-design.ai/?utm_source=github&utm_medium=referral&utm_campaign=opentv&utm_content=readme_ja`
- `README.ko.md`：`https://go.open-design.ai/?utm_source=github&utm_medium=referral&utm_campaign=opentv&utm_content=readme_ko`
- `install.md`：`https://go.open-design.ai/?utm_source=github&utm_medium=referral&utm_campaign=opentv&utm_content=install_md`

---

## 6. 本地验证与联调

### 自动化验证（零线上污染）

```bash
npm run typecheck
npm run lint:ui
npm run build
node --experimental-strip-types --test --test-reporter=spec tests/tracert-tracking.test.ts
npm --prefix desktop run test:updates
```

[`tests/tracert-tracking.test.ts`](../tests/tracert-tracking.test.ts) 使用本地临时 Mock Collector（完整校验 Collector v1 `schema_version: 1` + `request_id` ACK 协议），覆盖：

1. 配置解析、本地开发静默门禁（`--dev` / `OPENTV_DEV_MODE=1` vs `OPENTV_TRACERT_ENV=test`）、`OPENTV_APP_VERSION`、`toTrackingWorkId` 哈希、白名单归一化（供应商/模型/模板/宿主/反馈原因）与 `classifyTrackingError`（402/403/401 独立拆分）；
2. 默认 `spmA: 9` 配置加载、空白 `.env` 占位符回退，以及显式未配置 / 环境变量锁定 / 自动化测试环境 / 磁盘配置损坏时的 fail-closed 与零磁盘身份写入；
3. 入站 UTM 白名单解析与 PII 清洗、首次/会话归因不串味、`tracking-identity.json` 首次留存与普通启动不覆写；
4. 服务端 & MCP 全链路业务事件：`work_created`（`home_prompt` / `blank` / 外部 MCP）、`WorkflowExecutor` 单点发射 `generation_finished`（含整图批量 `run_scope: 'workflow'` 零双计）与 `workflow_run_finished`、`export_finished`、`turn_finished`（含 `outcome: 'cancelled'` 与诊断字段）、`feedback_submitted`（`rate` → `update`，不泄备注原文）及 `account_sign_in_result`；
5. 出站链接规范、受控 `entry_id` 曝光→点击→URL 三段一致、关闭遥测退化干净 URL 及文档外链防漂移检查；
6. Headless Chrome 实测未配置时零加载 `vendor-tracking`、入站 UTM 落盘、StrictMode `element_viewed` 单次曝光、`draft_edited` 无正文泄漏、`PricingModal` / `ProviderSetupModal` `entry_id` 闭环与 `dismiss` 对称点击、以及隐私开关关闭后的零存储与零发送。

### 手动联调（使用默认 `spmA=9`）

```bash
# 直接运行 npm run dev 默认静默（不发数仓）；显式指定 test 环境才启用联调上报
OPENTV_TRACERT_ENV=test npm run dev
```

打开 DevTools Network 过滤 `/t/events`（确认发往 `spmA: 9`、`environment: "test"`），确认返回 HTTP `200` 且 `results[].status === "accepted"`，再从数仓回读 `context.environment = 'test'`、`properties.product = 'opentv'` 与 `properties.utm_source` / `properties.od_utm_source` 的入库记录。

## Electron 崩溃报告与本地诊断

主进程在取得单实例锁后、创建窗口前启动 Crashpad。主进程、渲染器和 GPU 可生成本地转储，独立 Node sidecar 通过父子 IPC 发送异常摘要或退出状态。无法根据退出状态推断 sidecar 生成了原生转储。

- 仅构建时读取公开的 `OPENTV_SENTRY_DSN`。无有效 HTTPS DSN、未打包、Test API、CI、自动化测试、环境强制禁用、损坏的配置、用户关闭遥测时均不发送。开关与启动健康事件共用主进程的 OpenTvTracker 实例进行授权判断。关闭时取消发送，清除该渠道的重试队列和匿名会话标识。
- Sentry Envelope 使用 `opendesign-tv-desktop@版本号`，按 stable、candidate-test、candidate-prod 区分。异常仅含进程角色、固定原因、异常类型、已知构建文件名与行列、Debug ID、系统与壳版本、架构、诊断编号和最近 50 条结构化异常摘要。每次启动产生随机诊断编号。Release Health 使用随机安装标识和会话 UUID，下次启动确认上次正常退出、崩溃或异常中断。每个渠道每分钟最多尝试发送 20 次，重启不会重置计数，离线保留最近 20 条，最多 7 天。它们独立于 Tracert 事件。
- 仅配置 DSN 时，Crashpad 保持本地模式。原始内存可能包含项目、账号和密钥。启用原生上传前须完成隐私审批、用户告知和 Sentry 服务端内存清除与符号化保留设置，启用 Electron Symbol Server。只有单独设置构建变量 `OPENTV_SENTRY_NATIVE_REPORTS=1` 并在启动时读取到明确保存的 telemetryEnabled=true 且满足授权条件才会直传。撤回授权后本次运行不再开启原生上传。
- 桌面候选构建使用隐藏的 Web source map 和外置的壳与服务端 source map。构建后移出打包目录，按平台归档为 `desktop-symbols-*`，保留 14 天。正式版组装期间，只有 main 上非演练、非预发布且配置了 DSN、`SENTRY_ORG`、`SENTRY_PROJECT` 及机密 `SENTRY_AUTH_TOKEN` 时才上传。符号归档不得加入发布资产。

通过「帮助 → 导出诊断包」或 Ctrl/Cmd+Shift+D 收集诊断。启动失败提示、运行期恢复页和恢复页无法显示时的原生对话框共用同一个导出入口和诊断编号。自动重载和本地服务重启期间不另弹诊断框。一次本地服务故障以首次异常或退出信息为准，重试失败只写日志，恢复健康后再记录新故障。默认 ZIP 仅含脱敏日志、转储清单、GPU 和运行环境摘要，以及可用时由本地服务提供的白名单 JSON。仅在手动选择包含转储后附带最多 32 MiB 原始内存，含转储的压缩包只能私下交给支持人员。用 manifest.json 的 incidentId 搜索 Sentry 的 incident_id，再核对 crash-marker.json、logs/sidecar.previous.log 和 recent-events.json。服务不可用时 manifest.json 记录缺失原因。

「帮助 → 打开日志文件夹」可查看 main、renderer、updater 和 sidecar 四路日志。每个文件最多 2 MiB，保留上次启动日志及两份 sidecar 滚动归档。日志级别由 `OPENTV_LOG_LEVEL` 控制，可选 debug、info（默认）、warn、error。原始进程输出只提取已知状态和错误分类，调试级别同样不保存自由文本。

macOS 手动导出诊断包时只读取当前渠道 ShipIt_stderr.log 的最后 64 KiB，仅输出最近 256 个固定信号（permission、read_only、disk_full、signature、installed、failure），不复制原文，不上传。
