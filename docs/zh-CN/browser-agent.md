# 浏览器 Agent 能力层

[English](../browser-agent.md) · [扩展通信](extension-communication.md)

这个仓库同时承担模板和受控浏览器能力参考实现，但两种职责保持分离：

| 层          | 包或目录                        | 负责内容                                                                 |
| ----------- | ------------------------------- | ------------------------------------------------------------------------ |
| 能力契约    | `@browser-client/browser-agent` | 协议版本、公开能力名称、传输方式和授权模型                               |
| Chrome 实现 | `@browser-client/extension-sdk` | 原生 Port 客户端、MV3 Service Worker 路由器、隔离页面 Agent 和运行时校验 |
| 模板体验    | `apps/*`、`templates/*`         | 网站示例、弹出页、设置页、侧边栏、工作区存储、品牌和 manifest 策略       |

能力包保持很小，不引入 React、Chrome 全局对象、模板存储键或起始页面。Agent 集成可以依赖这个契约，再自行选择工具适配器。扩展 SDK 是本仓库模板提供的具体实现。

## 当前契约

`@browser-client/browser-agent` 当前公开：

- `workspace.read`：可选的起始示例能力，读取扩展中有长度限制的工作区名称（下游路由器省略 `workspace` / `setWorkspace` 回调时，会自动从 `bridge.capabilities` 中排除）；
- `page.read`：读取已批准顶层文档的标题、URL 和当前选中文本；
- `page.observe`：读取视口尺寸、滚动位置、可选的有界交互元素快照（`includeSnapshot`、`maxElements` 上限 120，附带短 `ref` 句柄 `e1`/`e2` 与 `snapshotId`），并在未检测到敏感字段时返回有界压缩截图；
- `page.click`：在完成文档、来源、元素有效性（`ELEMENT_STALE`）与敏感字段校验后，按视口坐标（`{ x, y }`）或快照元素目标（`{ target: { snapshotId, ref } }`）执行点击；
- `page.scroll`：按有界增量滚动；
- `page.type`：向当前聚焦的非敏感文本控件或指定的快照元素（`target: { snapshotId, ref }`）输入文字；
- `page.keypress`：向当前聚焦控件发送有界按键；
- `page.navigate`：仅在明确确认后导航到允许的标签页；
- `page.wait`：有界声明式等待（`100..5000ms`），等待可见非敏感文本（`kind: "text"`）或快照元素状态（`kind: "ref"`，`detached | enabled | disabled`），在取消、导航或授权撤销时立即中止；
- `tabs.read`：仅列出调用方已授权来源策略范围内的标签页有界摘要（`tabId`、`origin`、截断标题、`active`；Web 调用方仅可见同源标签页，扩展受信任界面可见静态策略及显式授予的动态站点，且无需 Chrome 静态 `"tabs"` 权限；当 `url` 与 `pendingUrl` 不同源时 fail-closed，仅在缺少 `url` 时回退 `pendingUrl`）；
- `tabs.control`：聚焦已授权标签页（`tabs.focus`，在聚焦前后复核目标标签页 origin，发生漂移时返回 `TAB_CHANGED`）或以 `confirm: true` 打开已授权来源内的新标签页（`tabs.open`）；新标签页不会继承任何已有授权；
- `editor.state.read`：发现已登记的编辑器和短期文档引用；
- `editor.selection.read`：读取有界选区文本和选区指纹；
- `editor.content.read`：在单独授权下读取有界正文；
- `editor.content.insert`、`editor.content.replace`：在版本和选区指纹保护下提出需确认的纯文本写入；
- `chrome-port`：默认控制传输；
- `native-messaging`：可选的外部宿主传输（Chrome Native Messaging 4 字节小端长度前缀 JSON，提供 `nativeMessagingTransport`、`createNativeHostPort` 与 `broker.attachNative`）。默认扩展模板**不**声明 `"nativeMessaging"` 权限，也不默认接入 Native Messaging 宿主；下游扩展按需声明 `"nativeMessaging"`，并优先通过 `nativeHosts` 配置精确 `hostId` 白名单与按宿主最小能力集合（存在时优先于 `nativeCapabilities`），否则使用 `nativeCapabilities`（默认空集合 fail-closed）；
- `authorizationModels`（在 v1 `BrowserAgentDescriptor` 接口上保持可选以兼容旧版构造代码，在导出的 `browserAgentDescriptor` 上始终提供，并与 v1 兼容的 `authorization: "document-scoped"` 摘要字段并存）：显式区分 `web: "document-scoped"`（基于静态 `externally_connectable` 来源的精确来源/标签页/文档授权）、`native: "host-capability-scoped"`（按宿主能力白名单作用于静态或可选动态站点）与 `ui: "extension-management"`（打包扩展弹出页/设置页/侧边栏管理控制面）；
- `browserAgentErrorCodes` 与安全错误摘要：冻结的公开标准错误码集合，统一作用于 `@browser-client/browser-agent`、`@browser-client/extension-sdk/protocol`（`bridgeErrorCodes`）、路由器/页面 Agent/客户端信封校验以及 MCP 工具错误输出（提供 `BrowserAgentError`、`readBrowserAgentError`、`sanitizeBrowserAgentErrorMessage`、`extractBrowserAgentError` 与 `formatSafeErrorSummary`）。协议错误信封与 MCP 工具摘要默认限制为 240 个单行合法 UTF-16 字符（`browserAgentErrorLimits.maxMessageLength`），直接调用公开清洗/摘要辅助函数时可显式传入 `maxLength`（范围限定在 `1..1024`）。已注册编辑器适配器仍可在 `adapter.errors` 声明内部自定义错误键，并在协议边界自动映射为 `ACTION_FAILED` 与清洗后消息。`BrowserAgentError` 基类及其子类（`BrowserAgentToolError`、`BridgeError`）在构造期将 `code` 与 `message` 不可变快照写入模块私有 `WeakMap`；`formatSafeErrorSummary` 与 `extractBrowserAgentError` 仅通过直接 `WeakMap` 对象身份查找信任真实的 `BrowserAgentError` 实例（将 `INTERNAL`、普通对象、任意其他 `Error` 子类、伪造原型/符号及恶意 Proxy 零原型遍历、零 getter 读取地收敛为固定安全摘要，不会向模型泄露原始文本）。

能力目录保持保守。本模板不会公开任意脚本执行、调试器、Cookie、网络代理、下载或持久写入任务。`@browser-client/extension-sdk/page-policy` 为选区读取（`page.read`）、视口观察与交互元素快照（`page.observe`）、声明式等待（`page.wait`）和页面动作（`page.click`、`page.type`、`page.keypress`）提供统一的隐私与高影响操作策略。交互快照中的短 `ref` 句柄仅在隔离内容脚本内通过 `WeakRef<Element>` 映射解析（`pagehide` 时清空、新快照生成时覆盖旧快照），会自动省略敏感元素及包含敏感后代的交互控件（含 Shadow DOM 宿主，仅回报 `suppressedCount`），跳过受污染的 `label` / `aria-labelledby` 引用节点，在根遍历被截断时 fail-closed，不泄露非按钮输入框的 `value`，并在执行动作前实时复核可见性、敏感性与高影响确认规则。截图只覆盖当前视口、经过压缩，并且 SDK 不会持久化；识别到敏感控件（密码/支付/验证码/密钥属性、`[data-browser-client-sensitive]` 或扩展配置的自定义规则）时会抑制选区读取、省略快照条目、让 `page.wait` 文本匹配 fail-closed、拒绝交互并在页面存在敏感控件或 `iframe` 时抑制截图（顶层 Agent 无法检查跨源内容）。该保护覆盖已识别或扩展显式配置的控件，不承诺自动识别任意未标记的自定义 DOM 组件、closed Shadow DOM 或 `<canvas>` 像素内容。由于 Chrome `captureVisibleTab` API 本身不接受 `documentId`，截图依赖捕获前后的可见性、来源、敏感性与视口一致性检查，而非内核原子级文档绑定；面向高敏感业务视图的下游扩展可通过 `createBroker({ allowScreenshots: false })` 在策略层统一禁用截图。截图尺寸是编码后图片的像素数，Chrome 适配器将长边限制为 1280 像素。`pixelRatio` 是图片宽度与 CSS 视口宽度之比，`viewport.devicePixelRatio` 仍是屏幕 DPR。图片坐标通过 `x * viewport.width / screenshot.width` 和 `y * viewport.height / screenshot.height` 换算；动作使用 CSS 视口像素。高影响页面动作（`page.click`、`page.type`、`page.keypress`、`page.navigate`）采用**调用方参数确认**（`confirm: true`，可通过 `createPagePrivacyPolicy` 钩子扩展自定义组件和多语言文案），而受控编辑器写入要求在打包的扩展界面内完成**独立的人工审批**。Web 导航限制在已批准来源内。新增能力前，必须先定义权限、身份、取消、限额、审计和浏览器覆盖，再加入公开目录并实现。

## Agent 接入边界

接入方负责自己的 Agent 工具适配器，扩展运行时作为本地执行边界：

```text
Agent / 工具框架
        ↓ 接入方选择的适配器
@browser-client/extension-sdk 客户端
        ↓ Chrome 原生 Port
扩展 Service Worker 路由器
        ↓ 已授权的隔离页面 Agent
指定文档
```

模板的 `/extension` 页面只是申请权限的参考界面。生产产品可以替换这个页面，但必须保留运行时约束：扩展界面内明确批准、精确文档绑定、导航或权限移除时撤销、消息有界，以及不自动重放结果不明确的写操作。

`@browser-client/extension-sdk` 运行时连续性与发现机制说明：

- **暂停与撤销连续性**：暂停状态随会话授权一并持久化在 `version: 1` 授权信封中（持久化内容损坏时自动 fail-closed 为 `paused: true` 且清空授权）。若授权撤销持久化失败，当前 Worker 会话会立即 fail-closed，未暂停时尝试通过 `clearGrants`（或在暂停时写入空授权暂停信封）确保撤销跨重启生效，未落盘撤销保持可重试。动态站点撤销在存储写入与 Chrome 主机权限移除两阶段同样遵循 fail-closed 与可重试语义。
- **v1 向后兼容的能力发现**：`bridge.info` 与 `access` 快照严格保留原有的 v1 字段集合，确保旧版 v1 客户端连接新版路由器时握手与订阅完全兼容；新版客户端调用新增可选方法（`bridge.capabilities`、`access.status` 或 `createBrowserAgentClient().access.ensure()`）需要对应版本的路由器支持。
- **权威的 `access.ensure()`**：`access.ensure()` 默认超时 125 秒，绑定 `access.request` 返回的请求 ID，忽略发起请求前的本地缓存快照，并通过 `access.status` 校验当前实时授权状态（仅在对应授权仍然有效时返回成功；拒绝时立即以 `NOT_AUTHORIZED` 失败，已撤销或主动审批过期定时器触发时立即以 `EXPIRED` 失败）。

## 工具适配器

能力包提供三种常见 Agent 接入的无依赖描述：

- `createMcpBrowserAgentTools(options?)` 返回 MCP 风格的 `name`、`description` 和 `inputSchema`（可传入 `{ capabilities }` 按运行时能力集合裁剪；省略时默认公开全部目录）；
- `createMcpBrowserAgentServer(request, options?)` 提供零依赖的**单请求** MCP JSON-RPC 2.0 处理器（`initialize`、`ping`、`tools/list`、`tools/call`），便于外部宿主（stdio / Native Messaging / IDE 客户端）直接把本机 MCP 客户端接入扩展路由器，无需在扩展内引入第三方 MCP 或 LLM SDK；显式拒绝数组批处理请求（对齐新版 MCP 规范），强制校验入站请求 128 KiB / 出站响应 144 KiB（`mcpJsonRpcLimits.maxMessageBytes` / `maxResponseBytes`，深度 12、4,096 节点以及方法名、工具名和 ID 长度上限），将 `browser_page_observe` 截图拆分为剥离 `dataUrl` 的元数据 `text` 块与原生 MCP `image` 内容块，传入 `{ capabilities }` 时同时裁剪 `tools/list` 与 `tools/call`，通过 `formatSafeErrorSummary()` 输出有界单行标准错误（未知下游异常收敛为 `UNKNOWN`，不泄露原始文本），未知方法固定返回 `"Method not found"`（不回显原始输入），并验证最终响应有界性；
- `createOpenAiBrowserAgentTools(options?)` 返回 OpenAI 兼容的 function tool 定义（支持可选 `{ capabilities }` 过滤）；
- `createLangChainBrowserAgentTools(request, options?)` 返回带 JSON Schema 和 `invoke` 方法的工具对象，接入方可以自行包装为 LangChain `StructuredTool`，扩展运行时不需要安装 LangChain（支持可选 `{ capabilities }` 过滤）。

三种适配器共享同一份能力目录。`invokeBrowserAgentTool` 会在调用 SDK 前校验每个动作的有界参数。适配器不会授予权限、重试命令，也不会绕过扩展批准、文档绑定、敏感字段保护和限额。

工具适配器和 Chrome 协议共用快照上限、点击坐标或元素 `ref` 目标（二选一互斥）、按键值、等待条件（`100..5000ms`）、标签页 ID 和导航/开页 URL 的校验规则。适配器会在发送请求前以 `INVALID_INPUT` 拒绝无效参数，并分别提示 URL 无效或缺少导航/开页确认。

## 最小连接示例

本仓库仍由 Chrome 实现提供具体适配器。推荐使用可选高层客户端发现运行时真实支持的能力（`bridge.capabilities`）、按能力裁剪工具目录，并等待权威审批结果（`access.ensure`）：

```ts
import { createMcpBrowserAgentTools, type BrowserAgentCapability } from "@browser-client/browser-agent"
import { chromeTransport } from "@browser-client/extension-sdk"
import { createBrowserAgentClient } from "@browser-client/extension-sdk/high-level"

const browser = createBrowserAgentClient({
  connect: chromeTransport(extensionId),
  reconnect: true,
})

const { capabilities } = await browser.bridge.capabilities()
const tools = createMcpBrowserAgentTools({ capabilities })

const desired: BrowserAgentCapability[] = [
  "page.observe",
  "page.click",
  "page.scroll",
  "page.type",
  "page.keypress",
  "page.wait",
]
const requested = desired.filter((cap) => capabilities.includes(cap))
await browser.access.ensure(requested)

const observation = await browser.page.observe({ includeScreenshot: true, includeSnapshot: true })
// 优先使用最新交互快照中的 ref 目标，必要时再回退视口坐标；收到 ELEMENT_STALE 时重新 observe。
const first = observation.snapshot?.elements[0]
if (observation.snapshot && first) {
  // 高影响控件（first.requiresConfirmation）须先取得明确确认，再传入 confirm: true。
  const confirmed = first.requiresConfirmation ? await askUserToConfirm(first.name) : false
  if (!first.requiresConfirmation || confirmed) {
    await browser.page.click({
      target: { snapshotId: observation.snapshot.snapshotId, ref: first.ref },
      confirm: confirmed,
    })
  }
} else {
  await browser.page.click({ x: 640, y: 420, confirm: false })
}
await browser.page.wait({ kind: "text", text: "Saved", timeoutMs: 2_000 })
browser.close()
```

### 下游极简内容脚本接入

下游 MV3 扩展无需复制 DOM 坐标命中、WeakRef 快照句柄或 MutationObserver 等待逻辑，可直接通过 `@browser-client/extension-sdk/dom-agent` 挂载隔离世界页面 Agent：

```ts
import { mountDomPageAgent } from "@browser-client/extension-sdk/dom-agent"
import { PORT_NAME } from "@browser-client/extension-sdk/protocol"

mountDomPageAgent({
  connect: () => chrome.runtime.connect({ name: PORT_NAME }),
  autoConnectOrigins: ["https://app.example.com"],
  isProtectedTarget: (el) => el instanceof Element && isMyEditorElement(el),
})
```

同样地，不使用起始 `workspace.*` 示例的下游扩展可在 `createBroker(...)` 中省略 `workspace` 与 `setWorkspace` 回调；`bridge.capabilities` 会自动剔除 `workspace.read`，`workspace.get` 返回 `UNSUPPORTED`，`workspace.set` 仍保持仅限扩展 UI 调用（非 UI 调用方返回 `FORBIDDEN`，UI 调用方在未配置 `setWorkspace` 时返回 `UNSUPPORTED`）。

网站示例必须先在已安装扩展的界面中批准，文档才能观察或操作。工具适配器应把 `NOT_AUTHORIZED`、`PAUSED`、`CONFIRMATION_REQUIRED`、`SENSITIVE_FIELD`、`ELEMENT_STALE`、`TAB_CHANGED`、`DISCONNECTED`、`CANCELLED`、`TIMEOUT` 和 `BUSY` 作为结构化工具错误返回，不能对动作盲目重试。用户可随时在打包扩展界面的 **Active session controls** 栏一键暂停/恢复全部外部（`web` 与 `native`）自动化或一键吊销全部授权与外部连接（`control.state`、`control.pause`、`control.revokeAll`）。暂停会立即中止排队中与在途的外部页面动作（尽力发送 `agent.cancel`）并统一返回 `PAUSED`（不自动重试）；已经执行的浏览器副作用无法撤销。正常的模型循环是 observe → 选择一个动作 → wait/再次 observe；SDK 不运行自主模型，也不会重放结果不明确的动作。

## 模板贡献规则

- 先在 `packages/browser-agent/src/capabilities.mts` 添加公开能力。
- 模板专属界面和存储放在 `apps/extension` 或 `templates/extension`。
- Chrome 发送方校验、授权、限额和生命周期处理放在 SDK/运行时实现中。
- 先为协议和授权边界补单测，再为真实 MV3 路径补浏览器覆盖。
- 英文和中文指南同步更新。

这样的边界可以同时吸引模板使用者和浏览器运行时贡献者：使用者从页面和接入流程开始，运行时贡献者则围绕小而清晰的能力契约工作。

## 受控编辑器基础能力

扩展模板默认使用空的、经过审查的适配器注册表。具体应用为自己支持的来源和编辑器 API 注册适配器。公开编辑器契约保持领域中立。隔离页 Agent 识别已注册的编辑器实例。Service Worker 校验 Port、精确来源、标签页、文档、适配器版本、浏览器权限和用户授权，然后只把已注册的方法投递到 Chrome 主世界。协议之外禁止任意选择器、脚本内容和方法路径。仓库的浏览器验收会把本地 textarea 适配器注入临时测试副本，它不属于生产模板。

获得授权后调用 `editor.state.read`，取得编辑器引用，并从 `adapter.capabilities` 查看已安装适配器实现的能力。客户端的 `access` 订阅会返回当前文档已获授权的能力。读取选区和正文须携带该引用，正文读取单独授权。引用包含短期实例标识。读取最多返回 8,192 个 UTF-16 代码单元，并标明是否截断。参考适配器的单次写入上限是 4,096 个 UTF-16 代码单元，文档上限是 32,768。每个已连接文档允许突发读取正文四次，每 1.5 秒恢复一次额度。调用也受 Port 和文档通用限额约束。

1. 读取状态和选区，使用返回的正文版本和选区指纹准备候选内容。
2. 调用 `editor.content.insert` 或 `editor.content.replace`，带上引用、`content: { format: "text", value: text }` 和 `confirm: true`。替换必须提供预期版本，插入位置为当前选区末尾。
3. 在扩展的 **Connections** 面板审阅并确认（界面展示 240 字符预览，并支持在确认前展开查看完整有界待写入正文）。SDK 默认给写入 30 秒。Worker 将审批绑定到单次请求，重新核对目标和授权，并通过复读状态验证结果。
4. 遇到冲突、断线、超时或结果未知时，重新读取。已经投递至 Chrome 的操作可能先于 Worker 的反馈结束。SDK 不会自动重放写入，并会在成功执行 `editor.state.read` 或 `editor.content.read` 之前阻止对该编辑器引用的后续写入。

适配器通过 `mainWorldMethods` 注册读取方法及其 schema，且必须提供 `identity()`；声明写入能力的适配器还必须提供 `commit()` 和 `isTarget()`，以确保普通页面动作不会绕过受控编辑器写入保护。SDK 管理写入检查与准备阶段，并校验它们的输入和输出。确认前的检查只收到动作类型和调用方提供的预期版本或选区指纹。用户批准后，由隔离页 Agent 提交写入。

MCP、OpenAI 和 LangChain 共用五个编辑器工具的定义。编辑器状态、选区和正文按需读取，编辑器变化订阅和富文本操作留待后续实现。`pnpm test:extension extension` 中的本地 textarea 夹具覆盖正文单独授权、人工确认、插入、替换、正文及选区冲突、未就绪和导航。

## 独立 SDK 构建、高层客户端与通用测试夹具

`@browser-client/browser-agent` 与 `@browser-client/extension-sdk` 在 `pnpm build` 时会在各自 `dist/` 目录产出独立的 ESM（`.mjs`）与 TypeScript 类型声明（`.d.mts`），并在外部打包时通过 `publishConfig.exports` 指向构建产物。

- `@browser-client/extension-sdk/dom-agent`：可复用的隔离世界 DOM 处理器（`createDomPageHandlers`）与支持 BFCache 的单例挂载器（`mountDomPageAgent`），让扩展模板和下游项目保持极简内容脚本。
- `@browser-client/extension-sdk/high-level`：构建在底层 `request()` 传输层之上的可选通用高层封装（`createBrowserAgentClient`、`classifyBridgeError`），提供 `bridge.capabilities()`、权威 `access.ensure()` / `access.status()`、`page.*`、`tabs.*`、`sites.*`、`control.*`、可选 `workspace.*` 及带 `needsReconcile()` / `reconcile()` 的 `editor.discover()` 句柄。
- 脱敏诊断与可观测性：`createClient({ onDiagnostic })` 与 `client.diagnostics()` 报告连接状态变更、Worker epoch 变更、请求耗时、超时/取消/限流与编辑器冲突/未知结果计数，默认不记录页面正文、截图、URL 或原始载荷。
- `@browser-client/extension-sdk/testing`：通用内存测试夹具（`createMemoryPortPair`、`createMemoryBridgeHarness`、`verifyEditorAdapterCompliance`、`verifyEditorAdapterComplianceAsync`），下游项目无需复制仓库工程脚本即可验证自定义适配器（含同步/异步 `mainWorld` 自包含检查）与授权流程。
