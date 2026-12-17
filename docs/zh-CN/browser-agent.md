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

- `workspace.read`：读取扩展中有长度限制的工作区名称；
- `page.read`：读取已批准顶层文档的标题、URL 和当前选中文本；
- `page.observe`：读取视口尺寸、滚动位置，并在未检测到敏感字段时返回有界压缩截图；
- `page.click`：在完成文档和来源校验后点击视口坐标；
- `page.scroll`：按有界增量滚动；
- `page.type`：向当前聚焦的非敏感文本控件输入文字；
- `page.keypress`：向当前聚焦控件发送有界按键；
- `page.navigate`：仅在明确确认后导航到允许的标签页；
- `editor.state.read`：发现已登记的编辑器和短期文档引用；
- `editor.selection.read`：读取有界选区文本和选区指纹；
- `editor.content.read`：在单独授权下读取有界正文；
- `editor.content.insert`、`editor.content.replace`：在版本和选区指纹保护下提出需确认的纯文本写入；
- `chrome-port`：默认控制传输；
- `document-scoped`：授权绑定精确来源、标签页和文档身份。

能力目录保持保守。本模板不会公开任意脚本执行、调试器、Cookie、网络代理、下载或持久写入任务。`@browser-client/extension-sdk/page-policy` 为选区读取（`page.read`）、视口观察（`page.observe`）和页面动作（`page.click`、`page.type`、`page.keypress`）提供统一的隐私与高影响操作策略。截图只覆盖当前视口、经过压缩，并且 SDK 不会持久化；识别到敏感控件（密码/支付/验证码/密钥属性、`[data-browser-client-sensitive]` 或扩展配置的自定义规则）时会抑制选区读取、拒绝交互并在页面存在敏感控件或 `iframe` 时抑制截图（顶层 Agent 无法检查跨源内容）。该保护覆盖已识别或扩展显式配置的控件，不承诺自动识别任意未标记的自定义 DOM 组件。截图尺寸是编码后图片的像素数，Chrome 适配器将长边限制为 1280 像素。`pixelRatio` 是图片宽度与 CSS 视口宽度之比，`viewport.devicePixelRatio` 仍是屏幕 DPR。图片坐标通过 `x * viewport.width / screenshot.width` 和 `y * viewport.height / screenshot.height` 换算；动作使用 CSS 视口像素。高影响页面动作（`page.click`、`page.keypress`、`page.navigate`）采用**调用方参数确认**（`confirm: true`，可通过 `createPagePrivacyPolicy` 钩子扩展自定义组件和多语言文案），而受控编辑器写入要求在打包的扩展界面内完成**独立的人工审批**。Web 导航限制在已批准来源内。新增能力前，必须先定义权限、身份、取消、限额、审计和浏览器覆盖，再加入公开目录并实现。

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

## 工具适配器

能力包提供三种常见 Agent 接入的无依赖描述：

- `createMcpBrowserAgentTools()` 返回 MCP 风格的 `name`、`description` 和 `inputSchema`；
- `createOpenAiBrowserAgentTools()` 返回 OpenAI 兼容的 function tool 定义；
- `createLangChainBrowserAgentTools(request)` 返回带 JSON Schema 和 `invoke` 方法的工具对象，接入方可以自行包装为 LangChain `StructuredTool`，扩展运行时不需要安装 LangChain。

三种适配器共享同一份能力目录。`invokeBrowserAgentTool` 会在调用 SDK 前校验每个动作的有界参数。适配器不会授予权限、重试命令，也不会绕过扩展批准、文档绑定、敏感字段保护和限额。

工具适配器和 Chrome 协议共用点击坐标、按键值和导航 URL 的校验规则。适配器会在发送请求前以 `INVALID_INPUT` 拒绝无效参数，并分别提示 URL 无效或缺少导航确认。

## 最小连接示例

本仓库仍由 Chrome 实现提供具体适配器：

```ts
import { chromeTransport, createClient } from "@browser-client/extension-sdk"

const browser = createClient({
  connect: chromeTransport(extensionId),
  reconnect: true,
})

const requested = ["page.observe", "page.click", "page.scroll", "page.type", "page.keypress"] as const
const ready = new Promise<void>((resolve) => {
  const stop = browser.subscribe("access", (snapshot) => {
    const granted =
      snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && Array.isArray(snapshot.capabilities)
        ? snapshot.capabilities
        : []
    if (requested.every((cap) => granted.includes(cap))) {
      stop()
      resolve()
    }
  })
})

const approval = await browser.request("access.request", { capabilities: [...requested] })
if (approval.status === "pending") await ready

const observation = await browser.request("page.observe", { includeScreenshot: true })
// 把 observation.screenshot?.dataUrl 交给多模态模型，然后执行一个有界动作，
// 再次 observe。不要依据过期画面猜坐标。
await browser.request("page.click", { x: 640, y: 420, confirm: false })
browser.close()
```

网站示例必须先在已安装扩展的界面中批准，文档才能观察或操作。工具适配器应把 `NOT_AUTHORIZED`、`CONFIRMATION_REQUIRED`、`SENSITIVE_FIELD`、`DISCONNECTED`、`CANCELLED`、`TIMEOUT` 和 `BUSY` 作为结构化工具错误返回，不能对动作盲目重试。正常的模型循环是 observe → 选择一个动作 → 再次 observe；SDK 不运行自主模型，也不会重放结果不明确的动作。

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

- `@browser-client/extension-sdk/high-level`：构建在底层 `request()` 传输层之上的可选通用高层封装（`createBrowserAgentClient`、`classifyBridgeError`），提供 `access.ensure()`、`page.*`、`workspace.*` 及带 `needsReconcile()` / `reconcile()` 的 `editor.discover()` 句柄。
- 脱敏诊断与可观测性：`createClient({ onDiagnostic })` 与 `client.diagnostics()` 报告连接状态变更、Worker epoch 变更、请求耗时、超时/取消/限流与编辑器冲突/未知结果计数，默认不记录页面正文、截图、URL 或原始载荷。
- `@browser-client/extension-sdk/testing`：通用内存测试夹具（`createMemoryPortPair`、`createMemoryBridgeHarness`、`verifyEditorAdapterCompliance`），下游项目无需复制仓库工程脚本即可验证自定义适配器与授权流程。
