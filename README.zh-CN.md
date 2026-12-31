<p align="center">
  <img src="docs/assets/logo.png" alt="Browser Client — 面向 Web、管理后台与 MV3 扩展的可组合 TypeScript 单仓库" width="116" />
</p>

<h1 align="center">Browser Client</h1>

<p align="center">
  <strong>面向 Next.js 网站、React 管理后台和 Chrome / Edge Manifest V3 扩展的可组合 TypeScript 单仓库——内置带授权控制的 Browser Agent SDK 与可恢复框架更新流程。</strong><br/>
  Node.js 26 LTS 与 pnpm 12 · 共享 shadcn/ui（Base UI + Tailwind v4）· 原生 Chrome Port 与 MCP / OpenAI / LangChain 工具契约 · 锁步版本 SDK 发布
</p>

<p align="center">
  <a href="https://github.com/shell-echo/browser-client-monorepo/actions/workflows/ci.yml"><img src="https://github.com/shell-echo/browser-client-monorepo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-26%20LTS-339933?logo=node.js&logoColor=white" alt="Node.js 26 LTS" />
  <img src="https://img.shields.io/badge/TypeScript-Monorepo-3178C6?logo=typescript&logoColor=white" alt="TypeScript Monorepo" />
  <img src="https://img.shields.io/badge/Stack-Next.js%2016%20%7C%20Vite%208%20%7C%20MV3-2496ED" alt="Next.js 16 | Vite 8 | MV3" />
  <img src="https://img.shields.io/badge/Browser%20Agent-MCP%20%7C%20OpenAI%20%7C%20LangChain-7C3AED" alt="Browser Agent MCP | OpenAI | LangChain" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT 许可证" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> &nbsp;|&nbsp;
  <a href="#快速开始">快速开始</a> ·
  <a href="#实时演示">实时演示</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#架构总览">架构总览</a> ·
  <a href="#浏览器-agent-能力层">Browser Agent</a> ·
  <a href="#框架更新">框架更新</a> ·
  <a href="#文档">文档</a> ·
  <a href="https://shell-echo.github.io/browser-client">文档站</a> ·
  <a href="SECURITY.md">安全策略</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

---

## 为什么选择 Browser Client？

同时维护网站、管理后台和 Manifest V3 浏览器扩展时，UI 主题、Lint 与 TypeScript 配置、扩展通信安全边界以及框架大版本升级往往分散在多个仓库里、难以同步。**Browser Client** 将三端客户端与底层能力收敛到同一个可组合、可验证的工作区中：

- **三端统一且可自由组合**：通过 `apps.config.json` 统一注册与编排 Next.js 16 App Router 网站（`apps/web`）、Vite 8 + React 19 管理后台（`apps/admin`）以及 Chrome / Edge Manifest V3 CRXJS 扩展（`apps/extension`）。可保留全部三端、仅保留单一客户端，或从独立种子 `templates/*` 创建多个同类型实例。
- **两层解耦的 Browser Agent 与扩展 SDK**：零外部运行时依赖的能力契约层（`@browser-client/browser-agent`——16 项公开能力、18 个 MCP / OpenAI / LangChain 工具定义及内置单请求 MCP JSON-RPC 2.0 服务端、38 个规范错误码）与 MV3 运行时实现层（`@browser-client/extension-sdk`——Chrome 原生 Port、可选 Native Messaging、精确来源与文档级授权的 Service Worker 路由、隔离世界 DOM Agent、统一 `page-policy` 隐私策略与受控编辑器契约）清晰解耦。
- **共享设计系统与严格工具链**：统一 `packages/ui`（shadcn **b0** 预设、Base UI、本地打包的 **Inter** 字体、Lucide 图标及按实例隔离状态的 Tailwind CSS v4 亮/暗/跟随系统主题），配合 pnpm 12 工作区 catalogs、Turborepo、ESLint 10、Oxlint 与严格 TypeScript 预设。
- **可恢复的官方框架更新（`pnpm reinit`）**：直接基于官方 `create-next-app` / `create-vite` 重建应用框架基础，同时保留业务代码、静态资源、manifest 与共享 UI，并通过预写日志、维护锁、浏览器验收和原子回滚保障安全。
- **可验证交付与供应链加固**：支持按实例打包扩展生产 ZIP（`pnpm extension:package`）、SHA-256 校验的锁步 SDK 发布包（`pnpm sdk:pack` 与不可变 `sdk-v*` Release）、补丁感知的 `pnpm audit:security`、WCAG 无障碍扫描以及真实 Chromium MV3 扩展验收测试。

> **能力范围与诚实边界**<br/>
> 按需选用所需客户端即可；身份认证、业务接口、生产托管与浏览器扩展商店发布属于业务项目的集成工作。浏览器动作严格限定在已授权文档内且有界，并受隐私策略过滤；本契约刻意不包含任意脚本执行、调试器访问、Cookie 读取、网络代理、下载或持久写任务。

---

## 实时演示

[![采用 shadcn/ui 暗色风格的真实 Chrome MV3 扩展演示：左侧为示例工作区，右侧为 Browser Agent 实时控制台](docs/browser-agent-demo-poster.png)](docs/zh-CN/demo.md)

> **真实 MV3 扩展录制（1:16 · 1440×900 MP4）** — [观看视频与演示指南](docs/zh-CN/demo.md) · [浏览器 Agent 能力契约](docs/zh-CN/browser-agent.md)

执行 `pnpm dev` 后打开 **http://127.0.0.1:3000/extension** 即可在本地体验同一闭环：通过原生 Port 连接 unpacked MV3 扩展，请求精确来源授权，调用 `browser_page_observe` 获取可见标签页截图，执行有界点击、滚动与输入，并实时验证撤权与导航失效边界。

---

## 界面预览

### 网站首页

[![暗色网站首页，包含响应式导航和主题切换](docs/images/web-dark.png)](docs/images/web-dark.png)

### 管理后台

| 登录页                                                                            | 仪表盘                                                                                    |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [![管理后台暗色登录页](docs/images/admin-login.png)](docs/images/admin-login.png) | [![管理后台暗色仪表盘](docs/images/admin-dashboard.png)](docs/images/admin-dashboard.png) |

### 扩展

<table>
  <tr>
    <th width="36%">工作区弹出页</th>
    <th width="64%">设置页</th>
  </tr>
  <tr>
    <td valign="top" align="center"><a href="docs/images/extension-workspace.png"><img src="docs/images/extension-workspace.png" alt="扩展工作区弹出页" width="300" /></a></td>
    <td valign="top"><a href="docs/images/extension-settings.png"><img src="docs/images/extension-settings.png" alt="扩展设置页" width="600" /></a></td>
  </tr>
</table>

截图统一使用暗色主题。[完整图库与移动端布局](docs/zh-CN/previews.md)包含截图来源和尺寸说明。

---

## 快速开始

使用 **Node.js 26 LTS** 和 **pnpm 12.29.0**，版本以[运行时配置](.tool-versions)和[根包配置](package.json)为准。已安装 mise 时，可执行 `mise install` 准备 Node。

```sh
git clone https://github.com/shell-echo/browser-client-monorepo.git
cd browser-client-monorepo
pnpm install --frozen-lockfile
pnpm dev
```

网站位于 **http://127.0.0.1:3000**，管理后台位于 **http://127.0.0.1:5173**。使用扩展时，在 `chrome://extensions` 或 `edge://extensions` 开启开发者模式，加载 **`apps/extension/dist-dev`**。

只想在普通网页预览扩展界面时，先停止扩展开发服务，再执行 `pnpm preview:extension`。访问 **http://127.0.0.1:5174** 查看弹出页，访问 **http://127.0.0.1:5174/options.html** 查看设置页。预览偏好与已安装扩展的偏好分开存储。

---

## 架构总览

```text
+------------------------------------------------------------------------------+
|  可组合客户端（apps.config.json -> apps/*，由 templates/* 独立种子创建）        |
|  - Web（Next.js 16 App Router） :3000  |  Admin（Vite 8 + React 19）   :5173 |
|  - Extension（Vite 8 + CRXJS 3 / MV3） :5174 （popup / options / sidePanel）  |
+------------------------------------+-----------------------------------------+
                                     |
         共享界面与工具链              |          受控浏览器 Agent 边界
         (packages/ui, build-config, |
          typescript/eslint/oxlint)  v
+------------------------------------------------------------------------------+
|  Agent / MCP / OpenAI / LangChain 调用方                                     |
|    -> @browser-client/browser-agent  （零依赖契约、16 项能力、18 个工具与 MCP） |
|    -> @browser-client/extension-sdk  （Chrome Port / Native Messaging 客户端） |
|    -> Extension Service Worker Broker（精确来源 + 文档级授权校验与路由）        |
|    -> 隔离世界 DOM Agent + page-policy（敏感字段保护与动作边界）                |
+------------------------------------------------------------------------------+
```

---

## 应用

| 应用                   | 单独启动                 | 默认地址或产物                                  | 页面                                              |
| ---------------------- | ------------------------ | ----------------------------------------------- | ------------------------------------------------- |
| [网站](apps/web)       | `pnpm dev:web`           | `http://127.0.0.1:3000`                         | 首页、响应式导航、功能卡片、`/extension` 连接示例 |
| [管理后台](apps/admin) | `pnpm dev:admin`         | `http://127.0.0.1:5173`                         | 概览、`/login`、`/dashboard`、未找到与路由恢复页  |
| [扩展](apps/extension) | `pnpm dev:extension`     | 加载 `apps/extension/dist-dev`；开发端口 `5174` | 工作区弹出页、设置页、侧边栏、后台 Service Worker |
| 扩展网页预览           | `pnpm preview:extension` | `http://127.0.0.1:5174`                         | 普通浏览器中的弹出页与设置页                      |

`pnpm dev` 启动当前注册的全部应用（上表展示默认三端组合；移除默认实例后请改用 `pnpm app <command> <id>`，独立模板种子位于 [templates](templates)）。扩展开发与网页预览共用 `5174`，同一时间只运行一个。开发服务均绑定本机回环地址。

管理后台基于 shadcn 官方 [login-05](https://ui.shadcn.com/blocks/login#login-05) 和 [sidebar-08](https://ui.shadcn.com/blocks/sidebar#sidebar-08) 区块。登录操作是界面示例，尚未接入认证、受保护路由、后端或真实数据。生产托管需为 `/dashboard` 等地址配置单页应用回退。

扩展在本地存储工作区偏好，并同步弹出页与设置页，处理读写失败。生产产物位于 **`apps/extension/dist`**。通信使用 `storage`、`activeTab`、`scripting`、`sidePanel`，保留严格 CSP、明确的网站白名单和隔离内容脚本。详见[通信与授权](docs/zh-CN/extension-communication.md)与[开发与生产配置](docs/zh-CN/development.md#浏览器扩展)。

---

## 浏览器 Agent 能力层

仓库将公开能力契约与 Chrome 模板实现明确分成两层：

- **能力层 — `@browser-client/browser-agent`：** 零外部运行时依赖的协议版本、16 项能力目录、受控编辑器契约、规范 `BrowserAgentError` 错误码以及 MCP / OpenAI / LangChain 工具定义（含 `createMcpBrowserAgentServer`）。Agent 适配器可以只依赖该契约包，不引入起始界面。
- **模板实现 — `@browser-client/extension-sdk`：** 基于能力契约实现的 Chrome / Edge Manifest V3 运行时，提供原生 Port 与可选 Native Messaging 传输、Service Worker 授权路由、隔离世界 DOM Agent（`dom-agent`）、统一隐私策略（`page-policy`）、高阶客户端（`high-level`）以及内存测试夹具（`testing`）。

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

const desired: BrowserAgentCapability[] = ["page.observe", "page.click", "page.wait"]
await browser.access.ensure(desired.filter((cap) => capabilities.includes(cap)))

const observation = await browser.page.observe({ includeScreenshot: true, includeSnapshot: true })
```

参见[浏览器 Agent 接入指南](docs/zh-CN/browser-agent.md)、[扩展通信指南](docs/zh-CN/extension-communication.md)以及面向锁步发布包（`sdk-vX.Y.Z`）的[下游项目升级指南](docs/zh-CN/upgrading.md)。

---

## 扩展通信 SDK

`@browser-client/extension-sdk` 通过 Chrome 原生 Port 连接网站、弹出页、设置页和侧边栏。扩展 Service Worker 校验发送方身份、路由请求，并将授权绑定到精确来源、标签页和文档；隔离内容脚本负责已批准的页面读取与有界交互。

加载扩展后，打开网站的 `/extension`，输入扩展 ID 并请求访问，再到扩展 **Connections** 界面批准当前页面。导航或撤销授权会立即终止该授权。

生产站点和自定义端口必须显式加入白名单并重新构建扩展。截图是压缩后的视口观察，检测到敏感字段或顶层 `iframe` 时自动抑制，SDK 不会持久化。[完整接入、权限、恢复与流量限制](docs/zh-CN/extension-communication.md)。

---

## 应用组合

可以只保留管理后台、增加多个网站或后台实例，也可以继续使用默认三端。实例名称和模板类型相互独立。[实例注册表、生命周期与恢复](docs/zh-CN/applications.md)。

```sh
pnpm app list
pnpm app add portal --type web --port 3001        # 仅预览
pnpm app add portal --type web --port 3001 --apply
pnpm app dev portal
pnpm app remove extension                         # 仅预览
```

---

## 框架更新

`reinit` 从官方模板更新指定应用的框架基础，同时保留业务代码和共享设计系统。

```sh
pnpm reinit                      # 仅预览；不联网、不写文件
pnpm reinit web --dry-run        # 预览单个应用
pnpm reinit --apply              # 重建所有应用并更新托管依赖
pnpm reinit admin --apply        # 重建管理后台，验证全部应用
pnpm reinit --apply --offline    # 重放已有记录与缓存版本
```

| 保留                                                         | 重建或更新                               |
| ------------------------------------------------------------ | ---------------------------------------- |
| 业务源码、静态资源、环境文件、HTML 入口、扩展 manifest       | 官方框架基础、应用框架配置和标准脚本     |
| 共享 shadcn/ui、b0 预设、Inter、主题组件、编辑器设置与根文档 | 托管依赖清单、catalogs、锁文件和版本收据 |

在线更新要求所选应用使用最新稳定版 Next.js / Vite / CRXJS，共享依赖则选择最高兼容稳定版本。**ESLint 不得低于 10**，离线重放也遵守此要求。离线模式使用已有记录和缓存，不查询当前最新版本。

执行 `--apply` 前停止开发与构建服务，并暂停编辑。替换前会验证严格 peer 兼容、构建和全部注册实例的浏览器断言。失败时保留或恢复原项目；无法确认进程退出时保留锁与恢复现场，不能直接删除锁。

[流程与依赖策略](docs/zh-CN/reinit.md) · [失败恢复与备份](docs/zh-CN/reinit.md#失败恢复与备份) · [清理与保留](docs/zh-CN/reinit.md#清理旧的成功工作区)

---

## 工作区结构

```text
apps/
  web/                    Next.js App Router 网站
  admin/                  Vite + React + React Router 管理后台
  extension/              Vite + React + CRXJS / Manifest V3 扩展
packages/
  ui/                     共享组件、本地字体与主题
  browser-agent/          零依赖 Agent 能力契约与工具适配器
  extension-sdk/          MV3 Port / Native Messaging 客户端、授权路由、DOM Agent 与夹具
  build-config/           私有 Next.js / Vite / CRXJS 构建适配包
  typescript-config/      TypeScript 预设
  eslint-config/          共享 ESLint 规则
  oxlint-config/          共享 Oxlint 规则
templates/                web、admin、extension 与 web-extension-demo 独立模板种子
scripts/                  实例管理、模板更新、依赖策略、测试与浏览器验收
docs/                     英文与 zh-CN 中文指南、演示视频与截图
apps.config.json          当前注册的应用实例配置
browser-tests.config.mts  按实例覆盖的浏览器断言与热更新钩子
template-versions.json    生成器版本与依赖收据
```

---

## 验证与开发命令

所有命令从仓库根目录运行。唯一的 `pnpm-lock.yaml` 与工作区 catalogs 统一共享依赖。

| 命令                                | 用途                                                             |
| ----------------------------------- | ---------------------------------------------------------------- |
| `pnpm check`                        | 实例体检、格式、兼容性、单元测试、lint、类型、构建与扩展产物检查 |
| `pnpm test:browser`                 | 串行验收所有注册实例，并严格核对覆盖范围                         |
| `pnpm test:web-admin`               | 网站和管理后台的生产浏览器验收                                   |
| `pnpm test:extension`               | 真实扩展加载、设置、主题、热更新、生产构建与网页预览             |
| `pnpm test:accessibility`           | 用正常与故意违规页面验证真实无障碍引擎                           |
| `pnpm audit:security`               | 审计锁定依赖并验证本地安全补丁                                   |
| `pnpm sdk:pack`                     | 构建、打包、生成校验摘要并执行锁步 SDK 离线消费者安装验证        |
| `pnpm extension:package <id>`       | 校验已构建扩展，生成私有生产 ZIP 与收据                          |
| `pnpm ui:add dialog`                | 向共享界面包添加 shadcn 组件                                     |
| `pnpm format` / `pnpm format:check` | 格式化或检查源码与文档                                           |
| `pnpm lint` / `pnpm typecheck`      | 检查工作区                                                       |
| `pnpm typecheck:scripts`            | 严格检查工程脚本、回归测试与浏览器断言                           |
| `pnpm verify:low --guard check`     | 等待 CPU / 内存余量，并监测本轮拥有的验证进程                    |
| `pnpm test:reinit`                  | 在隔离副本中执行较慢的真实在线、离线更新验收                     |

首次浏览器验收前执行 `pnpm exec playwright install chromium`，Linux CI 还会安装系统依赖。`pnpm check` 本身不启动浏览器。[测试准备、覆盖和报告](docs/zh-CN/testing.md)。

---

## 文档

| 指南                                               | 内容                                             |
| -------------------------------------------------- | ------------------------------------------------ |
| [开发](docs/zh-CN/development.md)                  | 模板、共享配置、组件、主题、编辑器与扩展开发     |
| [应用生命周期](docs/zh-CN/applications.md)         | 注册表、身份、添加、移除、恢复与组合             |
| [扩展通信](docs/zh-CN/extension-communication.md)  | SDK、精确来源白名单、页面批准、路由、恢复与限额  |
| [浏览器 Agent 能力层](docs/zh-CN/browser-agent.md) | 与模板无关的能力契约和接入边界                   |
| [浏览器 Agent 演示](docs/zh-CN/demo.md)            | 真实扩展视频、SDK 接入和可复现录制               |
| [框架更新](docs/zh-CN/reinit.md)                   | 保留契约、兼容依赖、离线模式、超时、恢复与清理   |
| [下游项目升级](docs/zh-CN/upgrading.md)            | 版本化 SDK 发布包、校验、pnpm 覆盖与派生仓库升级 |
| [测试与 CI](docs/zh-CN/testing.md)                 | 浏览器断言、回归测试、真实更新验收、报告和工作流 |
| [部署与交付](docs/zh-CN/deployment.md)             | 网站托管、后台路由、环境输入和按实例扩展 ZIP     |
| [依赖安全](docs/zh-CN/security.md)                 | 审计、安全补丁与定时检查                         |
| [截图库](docs/zh-CN/previews.md)                   | 暗色与移动端预览、截图来源                       |

每份指南均有[英文版本](docs/README.md)，也可在[在线文档站](https://shell-echo.github.io/browser-client)查阅。单页正文统一使用一种语言；命令或行为变化时同步更新两种版本。产品界面标签、代码标识符和命令保留原拼写。

---

## 参与贡献与许可证

- **参与贡献**：请参阅 [CONTRIBUTING.md](CONTRIBUTING.md) 了解基础设施边界原则、本地验证命令（`pnpm check`、浏览器验收与 SDK 打包验证）及 Pull Request 流程。
- **安全策略**：请参阅 [SECURITY.md](SECURITY.md) 了解安全漏洞私密报告流程，以及 [docs/zh-CN/security.md](docs/zh-CN/security.md) 了解依赖审计与本地安全补丁策略。
- **许可证**：基于 [MIT 许可证](LICENSE) 发布。
