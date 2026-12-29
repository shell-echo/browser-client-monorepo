# 扩展通信

[English](../extension-communication.md) · [中文文档](README.md) · [项目首页](../../README.zh-CN.md)

模板的 Chrome 实现是 `@browser-client/extension-sdk`，对外能力契约位于与模板无关的 `@browser-client/browser-agent`。网站、弹出页、设置页和侧边栏共用 SDK，隔离内容脚本提供受控的页面观察与动作执行，每个已安装扩展由自己的 Service Worker 集中路由，默认传输是 Chrome 原生 Port。无需服务端、WebRTC、全局页面事件总线、全标签页广播或后台心跳。

## 体验完整流程

1. 按扩展开发说明构建并加载实例，在弹出页或设置页的 **Connections** 中复制扩展 ID。
2. 打开网站实例的 `/extension`，输入 ID，选择 **Connect and request access**。
3. 在扩展中核对来源、标签页和能力，选择 **Allow this page**。网站随后可以按次请求视口观察，并执行一个有界动作；文本不会自动持续上传。
4. 修改工作区设置可看到订阅更新。在扩展中撤销、导航该文档或关闭标签页都会结束授权。**Disconnect** 仅关闭 SDK 连接，不等于撤销文档授权。

弹出页的 **Open side panel** 在所选标签页旁打开同样的控制界面。**Read selected page** 需要用户主动触发，并依赖 Chrome `activeTab`；受限制的浏览器页面无法读取。控制层通过 `page.observe` 暴露视口元数据、可选的有界交互元素快照（`includeSnapshot`，附带短 `ref` 句柄）和压缩的可见标签页截图，并提供有界点击/输入（支持坐标/聚焦或快照 `ref` 目标）、滚动、按键、声明式等待（`page.wait`）和确认后导航。不提供原始页面 HTML、cookie、任意脚本、调试器命令、网络代理或下载。敏感控件会从交互快照中省略、在 `page.wait` 文本匹配中 fail-closed，并在存在敏感字段或 iframe 时抑制截图；SDK 不会持久化截图。动作坐标使用 CSS 视口像素。截图长边最多 1280 像素，并保留 100,000 字符的图片上限。返回的宽高是编码后图片尺寸，`pixelRatio` 是图片宽度与 CSS 视口宽度之比；图片坐标通过 `x * viewport.width / screenshot.width` 和 `y * viewport.height / screenshot.height` 换算。

## 工作区设置（可选起始示例状态）

起始扩展模板将 `workspaceName` 保存在 `chrome.storage.local` 中并向 `createBroker` 传入 `workspace` / `setWorkspace` 回调；不需要起始工作区语义的下游产品可直接省略这两个回调，`bridge.capabilities` 会自动排除 `workspace.read`。弹出页、设置页和服务于侧边栏及网站 SDK 的后台共用[同一个读取函数](../../templates/extension/src/lib/settings.ts)（每个扩展实例均包含独立副本，默认三端组合中位于 `apps/extension/src/lib/settings.ts`）。读取最多返回前 80 个 UTF-16 代码单元，与 JavaScript 字符串长度规则一致。缺失、非字符串或仅含空白的值使用既有默认名称 `Browser Client`；其他已有空白保持原样。

读取不会改写存储值或更换存储键。已有的超长名称仍完整保留在存储中，各端看到相同的截取结果。显式保存沿用原有校验：去掉首尾空白，长度须为 1–80 个 UTF-16 代码单元。普通网页预览按实例命名空间使用独立的 `browser-client-workspace-name:<app-namespace>` localStorage 键（仅具有有效命名空间且已标记的旧版起始实例在未写入新键时只读回退至旧键 `browser-client-workspace-name`；命名空间缺失或为空时隔离写入 `browser-client-workspace-name::unscoped`，不读取也不覆盖旧键），读取规则相同。回归测试覆盖已有数据及读取时的数据保留；浏览器验收核对弹出页、设置页、侧边栏、网站订阅与 SDK 返回值，并检查原始存储值未变。

## 配置可信网站

每个扩展的 `src/bridge-policy.ts` 管理自己的静态白名单，独立扩展种子也有自己的策略。默认只允许 `http://127.0.0.1:3000` 和 `http://localhost:3000`。需要网页通过 `externally_connectable` 主动连接时，自定义网站端口或生产 HTTPS 来源必须主动加入并重建扩展，不能自动信任全部注册实例或使用生产来源通配 `host_permissions`。同时，manifest 声明按需的 `optional_host_permissions`（`https://*/*`、`http://127.0.0.1/*`、`http://localhost/*`），允许用户在打包的扩展 **Connections** 界面显式按精确 origin 授权或撤销动态站点（`sites.list`、`sites.allow`、`sites.revoke`），全程无需添加静态宽泛主机权限或 Chrome `"tabs"` 权限。注意 **Connections** 面板所标明的授权边界：静态策略来源通过 `externally_connectable` 允许文档级外部 Web SDK 连接，而可选动态站点仅授予扩展 UI 与 Native 宿主访问对应标签页的权限，不会新增外部 Web 的 `externally_connectable` 接入能力。若 **Connections** 界面确认本次操作为新授予的浏览器主机权限且后续路由器内 `sites.allow` 失败（如权限校验异常、动态来源数量超限、存储持久化失败或路由器内取消），路由器会在串行站点队列（以及同配置内的 `withSiteLock` / Web Locks）内检查并仅在没有任何静态 origin、同配置其他端口或另一配置动态 origin 共用该 host 模式时回滚该主机权限（原有权限、状态未知或请求到达路由器前断开连接均保持主机权限不变；若回退写入失败，路由器会降级调用 `clearDynamicOrigins` 清除该配置动态来源键以防止被取消来源在跨配置重新授权后复活，仅在清除同样失败且主机权限仍存在时令内存状态与持久化存储保持一致；在 Chrome 无痕分拆上下文间，`chrome.permissions.onRemoved` 通过 `broker.revokeOriginPatterns` 协调异步浏览器级权限移除）。撤销动态站点时会移除其可选浏览器主机权限（若未与其他已允许 origin 共用模式）并立即吊销该站点的全部活跃文档授权。

manifest 从策略生成 `externally_connectable.matches` 和初始 `content_scripts.matches`。Chrome 匹配模式通常比精确来源更宽，尤其是端口；路由器另外校验精确 `MessageSender.origin`、URL、顶层 frame、标签页、当前 document ID 和浏览器配置身份。匹配 manifest 本身不授予能力，浏览器权限和业务批准必须同时满足。内容脚本即使具有相同扩展 ID，也不能调用界面管理方法。

批准发生在打包的扩展界面中，不是在网页对话框中。授权存于 `chrome.storage.session`，绑定扩展安装与浏览器配置、精确来源、标签页和文档 ID，最长一小时。导航使授权失效；`chrome.permissions.onRemoved` 通过 `broker.revokeOriginPatterns` 按移除的来源模式精准吊销（仅在缺失 `origins` 或移除 `<all_urls>` 等宽泛模式时回退 `broker.revokeAll()`），避免误伤其他站点授权或 Native 宿主会话。批准请求两分钟过期、断开即移除，不是持久任务。同源网站脚本共享该站点的权限，白名单不能防御网站自身的 XSS。无痕模式使用分离的扩展上下文和授权键，且需先在 Chrome 允许扩展用于无痕。默认扩展模板不声明 `"nativeMessaging"` 权限，供下游按需显式启用并通过 `nativeHosts`（推荐的精确 `hostId` 白名单）或 `nativeCapabilities` 授权。

## SDK 使用

```ts
import type { BrowserAgentCapability } from "@browser-client/browser-agent"
import { chromeTransport } from "@browser-client/extension-sdk"
import { createBrowserAgentClient } from "@browser-client/extension-sdk/high-level"

// 网站传入已安装扩展的 ID；扩展界面省略此参数
const sdk = createBrowserAgentClient({ connect: chromeTransport(extensionId), reconnect: true })
const { capabilities } = await sdk.bridge.capabilities()
const desired: BrowserAgentCapability[] = [
  "workspace.read",
  "page.observe",
  "page.click",
  "page.scroll",
  "page.type",
  "page.keypress",
]
const requested = desired.filter((cap) => capabilities.includes(cap))
const stopWorkspace = requested.includes("workspace.read") ? sdk.workspace.subscribe((snapshot) => render(snapshot)) : () => {}
// 等待扩展中权威审批结果（拒绝或过期时会立即报错）
await sdk.access.ensure(requested)
const observation = await sdk.page.observe({ includeScreenshot: true, includeSnapshot: true })
await sdk.page.scroll({ deltaX: 0, deltaY: 480 })
// 在选择下一次坐标或快照 ref 前再次观察
// 组件卸载时释放
stopWorkspace()
sdk.close()
```

扩展实例的隔离内容脚本（`src/content.ts`）与后台入口（`src/bridge-background.ts`）统一消费应用级策略装配模块（`src/lib/agent-policy.ts`），由该模块集中汇聚静态站点白名单（`src/bridge-policy.ts`）、受审受控编辑器注册（`src/lib/editor-adapters.ts`）以及传入 `@browser-client/extension-sdk/dom-agent`（`mountDomPageAgent`）的 `PagePrivacyPolicyOptions` 与受保护目标钩子。

每个挂载的应用上下文使用一个客户端，卸载时释放。`diagnostics()` 只报告有界的请求与等待数量，不暴露文档 ID 或载荷。SDK 可以在 SSR 时导入，连接前不调用 Chrome；Next.js 将其加入 `transpilePackages`。`apps/web/src/app/extension` 提供客户端组件示例。

工作区管理仍要求打包界面身份。网站的页面能力绑定当前文档；扩展界面也只能观察和控制当前所选标签页。敏感字段操作会失败，高影响控件需要显式确认，Web 导航不能离开已批准来源。注入仅使用随包提供的隔离内容脚本，不执行网页传来的任意字符串。

`request` 支持 `AbortSignal`。超时、取消或断开会停止本地等待，并向页面 Agent 发送尽力而为的取消；已经发生的浏览器副作用无法撤销。命令不会自动重放；动作结果不确定时应重新观察页面再决定。本版没有通用持久写任务接口，也不承诺恰好执行一次。

## 恢复与流量限制

通信消息有版本号并在请求、响应、错误、事件与页面 Agent 信封上执行严格字段集运行时校验，不能只依赖 TypeScript 类型。线上传输错误收敛到公开的 `bridgeErrorCodes`（`browserAgentErrorCodes`）与单行有界摘要（非标准错误码在客户端脱敏为 `UNKNOWN`、页面 Agent 错误收敛为 `ACTION_FAILED`、路由器回调异常收敛为 `INTERNAL`）。请求 ID 与截止时间均有界，每次路由器启动产生新的 epoch。订阅提供带修订号的快照，不保证补发断线期间每一个事件；重复响应与事件会忽略，收到的事件不会回传。

Service Worker 同步注册监听器，可正常终止并从会话存储恢复文档授权。有活跃订阅的客户端最多进行五次指数退避并带抖动的重连，不轮询或保活，之后仍可由手动请求重新连接。内容脚本断开后，在显式、已授权的读取时重新引导。浏览器可信的 `pagehide` 暂停 Port，进入往返缓存的文档保留引导钩子：静态白名单来源在可信且 `persisted` 的 `pageshow` 时自动重连，动态授权来源保持休眠并在下一次已授权操作时通过 `preparePage()` 按需唤醒；网站伪造的生命周期事件不能触发这些操作。关闭弹出页属于正常释放。

| 限制               | 数值                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| JSON 消息          | 128KiB，深度 12，最多 4,096 个节点；截图最多 100,000 字符                                                                      |
| 客户端等待         | 32 个请求，包含等待协商的调用；16 个连接观察者                                                                                 |
| 路由并发           | 每连接 8 个进行中请求；总共 64 个连接、每身份 4 个                                                                             |
| 批准与授权         | 20 个待批准请求、64 条已存授权                                                                                                 |
| 连接及文档身份预算 | 外部连接/文档突发 30 条，每秒补充 5 条（同文档多个 Port 共享文档预算）；打包扩展 UI 管理界面独立预算突发 90 条，每秒补充 20 条 |
| 全局预算           | 突发 120 条，每秒补充 100 条                                                                                                   |
| 事件合并           | 100ms；每连接最多一个进行中的快照，待更新主题集合有界                                                                          |

洪泛会关闭违规连接，无订阅时不发送快照。导航持久化也会合并处理，身份不明或格式错误的权限声明被拒绝。上述逻辑限制不是进程内存硬上限，也不能保证抵御已被攻陷的浏览器。未来的大数据通道必须保留相同的授权、文档绑定和背压，P2P 网状连接不会改善默认控制链路。

## 种子、维护与验证

`packages/extension-sdk` 只依赖工作区能力契约 `@browser-client/browser-agent`，没有运行时第三方依赖。网站和扩展通过 `workspace:*` 引用两个包，reinit 恢复这些依赖及 Next.js 转译设置。源码树、manifest、侧边栏 HTML 和共享包由现有保留流程维护。上游起始实例与 `templates/` 的同步校验由根 `package.json#browserClient.starterSync` 显式声明（与 `app-identity.json#legacy` 偏好迁移解耦）；下游项目在定制 `manifest.config.ts`、`src/lib/agent-policy.ts`、`src/content.ts`、`src/bridge-background.ts` 或 `src/pages/connections.tsx` 前省略或清空该配置即可。新实例不复制现有业务应用；维护命令不会自动扩大来源白名单。

`scripts/tests/extension-sdk.test.mts` 覆盖协议攻击、来源/frame/document 身份、批准与撤销、状态重建、文档路由、观察和动作、截图抑制、确认门、重复响应、截止时间、断开清理、突发消息和慢消费者。生产 manifest 检查覆盖外部入口策略、内容脚本资源与侧边栏 HTML。真实 Chromium 另外验证网站到 worker、内容脚本再返回网站的完整链路，界面订阅、撤销、导航、动态授权来源 BFCache `pageshow(persisted=true)` 按需恢复（通过验收副本内的隔离世界探针核对加载与 `pageshow` 零自动重连、`pagehide` 暂停、原引导实例保留、`preparePage()` 精确连接计数以及同主机 `http://127.0.0.1/*` 下的精确来源撤销边界）和 worker 终止恢复。模拟 Port 或可信生命周期回调不能替代真实浏览器验收，以及 Chrome / Edge 人工检查。

执行验证时留足主机资源，按需使用[资源保护](testing.md)。实现、单元测试和真实浏览器验收分别记录，未执行不能表述为通过。[部署与交付](deployment.md)。

Chrome 官方参考：[消息通信](https://developer.chrome.com/docs/extensions/develop/concepts/messaging)、[worker 生命周期](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)、[外部连接](https://developer.chrome.com/docs/extensions/reference/manifest/externally-connectable)、[脚本注入](https://developer.chrome.com/docs/extensions/reference/api/scripting)、[侧边栏](https://developer.chrome.com/docs/extensions/reference/api/sidePanel)。
