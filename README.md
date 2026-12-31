<p align="center">
  <img src="docs/assets/logo.png" alt="Browser Client — Composable TypeScript Monorepo for Web, Admin, and MV3 Extensions" width="116" />
</p>

<h1 align="center">Browser Client</h1>

<p align="center">
  <strong>Composable TypeScript monorepo for Next.js web apps, React admin dashboards, and Chrome / Edge Manifest V3 extensions — with a permissioned Browser Agent SDK and recoverable framework refreshes.</strong><br/>
  Node.js 26 LTS &amp; pnpm 12 · Shared shadcn/ui (Base UI + Tailwind v4) · Native Chrome Ports &amp; MCP / OpenAI / LangChain tool schemas · Lockstep SDK releases
</p>

<p align="center">
  <a href="https://github.com/shell-echo/browser-client-monorepo/actions/workflows/ci.yml"><img src="https://github.com/shell-echo/browser-client-monorepo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-26%20LTS-339933?logo=node.js&logoColor=white" alt="Node.js 26 LTS" />
  <img src="https://img.shields.io/badge/TypeScript-Monorepo-3178C6?logo=typescript&logoColor=white" alt="TypeScript Monorepo" />
  <img src="https://img.shields.io/badge/Stack-Next.js%2016%20%7C%20Vite%208%20%7C%20MV3-2496ED" alt="Next.js 16 | Vite 8 | MV3" />
  <img src="https://img.shields.io/badge/Browser%20Agent-MCP%20%7C%20OpenAI%20%7C%20LangChain-7C3AED" alt="Browser Agent MCP | OpenAI | LangChain" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> &nbsp;|&nbsp;
  <a href="#quick-start">Quick start</a> ·
  <a href="#live-demo">Live demo</a> ·
  <a href="#previews">Previews</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#browser-agent-capability">Browser Agent</a> ·
  <a href="#reinit">Reinit</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="https://shell-echo.github.io/browser-client">Docs Site</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

## Why Browser Client?

Shipping a website, an admin console, and a Manifest V3 browser extension together usually splits UI themes, lint/TypeScript configs, extension messaging security, and framework upgrades across brittle repositories. **Browser Client** keeps them composable, boundary-safe, and verifiable in one workspace:

- **Three Clients, One Composable Monorepo**: Next.js 16 App Router (`apps/web`), Vite 8 + React 19 Admin (`apps/admin`), and Chrome / Edge Manifest V3 CRXJS Extension (`apps/extension`) managed through `apps.config.json`. Keep all three, keep only one, or stamp multiple independent instances from `templates/*`.
- **Two-Layer Browser Agent & Extension SDK**: A zero-dependency capability contract (`@browser-client/browser-agent` — 16 public capabilities, 18 MCP / OpenAI / LangChain tool definitions plus a built-in single-request MCP JSON-RPC 2.0 server, and 38 canonical error codes) cleanly decoupled from its MV3 runtime (`@browser-client/extension-sdk` — native Chrome Ports, optional Native Messaging, Service Worker broker with exact-origin and document-scoped grants, isolated-world DOM agent, unified `page-policy` privacy shield, and controlled editor contracts).
- **Shared Design System & Strict Tooling**: One `packages/ui` package (`shadcn/ui` preset **b0**, Base UI, bundled **Inter**, Lucide icons, and per-instance light / dark / system themes on Tailwind CSS v4), paired with pnpm 12 workspace catalogs, Turborepo, ESLint 10, Oxlint, and strict TypeScript presets.
- **Recoverable Official Framework Refreshes (`pnpm reinit`)**: Rebuild app scaffolding directly from official `create-next-app` / `create-vite` templates while retaining business code, assets, manifests, and shared UI — protected by write-ahead journals, lock guards, browser acceptance checks, and atomic rollback.
- **Verifiable Delivery & Supply-Chain Hardening**: Per-instance production Extension ZIP packaging (`pnpm extension:package`), SHA-256-verified lockstep SDK tarballs (`pnpm sdk:pack` / immutable `sdk-v*` releases), patch-aware `pnpm audit:security`, WCAG accessibility scans, and real Chromium MV3 acceptance tests.

> **Supported Scope & Honesty Boundary**<br/>
> Start with the clients you need — authentication, business APIs, production hosting, and browser store publication remain integration work for your application. Browser actions stay document-scoped, privacy-filtered, and bounded; arbitrary script execution, debugger access, cookies, network proxying, downloads, and durable write jobs are intentionally outside this contract.

---

## Live demo

[![Real Chrome MV3 extension demo styled with shadcn/ui dark components showing the example workspace alongside the Browser Agent live console](docs/browser-agent-demo-poster.png)](docs/demo.md)

> **Real MV3 extension recording (1:16 · 1440×900 MP4)** — [Watch video & demo guide](docs/demo.md) · [Browser Agent capability contract](docs/browser-agent.md)

Start `pnpm dev` and open **http://127.0.0.1:3000/extension** to try the same flow locally: connect to the unpacked MV3 extension over a native Port, request exact-origin approval, capture visible-tab screenshots with `browser_page_observe`, execute bounded click / scroll / type actions, and verify revocation and navigation boundaries.

---

## Previews

### Web · Welcome

[![Welcome page in dark mode with responsive navigation, GitHub link, and theme switcher](docs/images/web-dark.png)](docs/images/web-dark.png)

### Admin · Login and dashboard

| Login · dark                                                                                     | Dashboard · dark                                                                                             |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| [![Admin login template in dark mode](docs/images/admin-login.png)](docs/images/admin-login.png) | [![Admin dashboard template in dark mode](docs/images/admin-dashboard.png)](docs/images/admin-dashboard.png) |

### Extension · Workspace and settings

<table>
  <tr>
    <th width="36%">Workspace popup</th>
    <th width="64%">Settings</th>
  </tr>
  <tr>
    <td valign="top" align="center"><a href="docs/images/extension-workspace.png"><img src="docs/images/extension-workspace.png" alt="Chrome extension Workspace popup in dark mode with the current workspace and Open settings action" width="300" /></a></td>
    <td valign="top"><a href="docs/images/extension-settings.png"><img src="docs/images/extension-settings.png" alt="Chrome extension Settings page in dark mode with workspace preferences and appearance controls" width="600" /></a></td>
  </tr>
</table>

All previews use dark mode. [See the full screenshot gallery and mobile layouts](docs/previews.md), including screenshot sources and capture sizes.

---

## Quick start

Use **Node.js 26 LTS** and **pnpm 12.29.0**, pinned in [the runtime configuration](.tool-versions) and [package manifest](package.json). With mise installed, run `mise install` to provision Node.

```sh
git clone https://github.com/shell-echo/browser-client-monorepo.git
cd browser-client-monorepo
pnpm install --frozen-lockfile
pnpm dev
```

Open Web at **http://127.0.0.1:3000** and Admin at **http://127.0.0.1:5173**. To use the extension, enable Developer mode in `chrome://extensions` or `edge://extensions` and load **`apps/extension/dist-dev`** as an unpacked extension.

For an ordinary browser preview of extension UI, stop the extension dev service and run `pnpm preview:extension`. Open **http://127.0.0.1:5174** for Workspace or **http://127.0.0.1:5174/options.html** for Settings. Preview preferences are separate from installed-extension preferences.

---

## Architecture

```text
+------------------------------------------------------------------------------+
|  Composable Clients (apps.config.json -> apps/*, seeded from templates/*)    |
|  - Web (Next.js 16 App Router)   :3000  |  Admin (Vite 8 + React 19)  :5173  |
|  - Extension (Vite 8 + CRXJS 3 / MV3)  :5174  (popup / options / sidePanel)  |
+------------------------------------+-----------------------------------------+
                                     |
         Shared UI & Tooling         |        Permissioned Agent Boundary
         (packages/ui, build-config, |
          typescript/eslint/oxlint)  v
+------------------------------------------------------------------------------+
|  Agent / MCP / OpenAI / LangChain Caller                                     |
|    -> @browser-client/browser-agent  (zero-dep contract, 16 capabilities,    |
|                                       18 tool schemas, MCP JSON-RPC server)  |
|    -> @browser-client/extension-sdk  (Chrome Port / Native Messaging client) |
|    -> Extension Service Worker Broker (exact-origin + document-scoped grant) |
|    -> Isolated-World DOM Agent + page-policy (sensitivity shield & bounds)   |
+------------------------------------------------------------------------------+
```

---

## Applications

| Application                 | Start individually       | Default URL / output                            | Included pages                                                         |
| --------------------------- | ------------------------ | ----------------------------------------------- | ---------------------------------------------------------------------- |
| [Web](apps/web)             | `pnpm dev:web`           | `http://127.0.0.1:3000`                         | Welcome, responsive navigation, feature cards, `/extension` connection |
| [Admin](apps/admin)         | `pnpm dev:admin`         | `http://127.0.0.1:5173`                         | Overview, `/login`, `/dashboard`, not-found and route recovery pages   |
| [Extension](apps/extension) | `pnpm dev:extension`     | Load `apps/extension/dist-dev`; dev port `5174` | Workspace popup, Settings, side panel, background service worker       |
| Extension UI preview        | `pnpm preview:extension` | `http://127.0.0.1:5174`                         | Ordinary browser preview of popup and settings                         |

`pnpm dev` starts every currently registered application (the table above shows the default three-instance composition; after removing a default instance, use `pnpm app <command> <id>` and see [templates](templates) for the independent seeds). Extension development and UI preview share port `5174`; run one at a time. All development servers bind to localhost.

Admin is based on the official shadcn [login-05](https://ui.shadcn.com/blocks/login#login-05) and [sidebar-08](https://ui.shadcn.com/blocks/sidebar#sidebar-08) blocks. Its login actions are UI examples; authentication, protected routes, backend services, and production data must be connected by the application. Production Admin hosts need an SPA fallback for routes such as `/dashboard`.

The extension stores workspace preferences locally, synchronizes popup / settings changes, and handles read / write failures. Production output is **`apps/extension/dist`**; unified communication uses `storage`, `activeTab`, `scripting`, and `sidePanel`, with an explicit website allowlist, an isolated content agent, and strict CSP. See [communication and authorization](docs/extension-communication.md) and [development and production setup](docs/development.md#browser-extension).

---

## Browser Agent capability

This repository separates the public contract from the Chrome template runtime:

- **Capability layer — `@browser-client/browser-agent`:** zero-dependency protocol version, 16-capability catalog, controlled editor contracts, canonical `BrowserAgentError` codes, and shared MCP / OpenAI / LangChain tool definitions (including `createMcpBrowserAgentServer`). Agent adapters can depend on this contract without importing starter UI screens.
- **Template implementation — `@browser-client/extension-sdk`:** Chrome / Edge Manifest V3 runtime built on that contract, supplying the native Port and optional Native Messaging transports, Service Worker authorization broker, isolated DOM page agent (`dom-agent`), unified `page-policy` privacy shield, high-level client (`high-level`), and in-memory test harness (`testing`).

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

See the [Browser Agent integration guide](docs/browser-agent.md), [extension communication guide](docs/extension-communication.md), and [downstream upgrade guide](docs/upgrading.md) for lockstep tarball consumption (`sdk-vX.Y.Z`).

---

## Extension SDK

`@browser-client/extension-sdk` connects Web, popup, options, and side panel through native Chrome Ports. The extension Service Worker validates sender identity, routes requests, and grants access to a specific origin, tab, and document. An isolated content agent handles approved page reads and bounded interactions.

To try it, load the extension, open the Web app's `/extension` page, enter its Extension ID, request access, and approve that page in the extension's **Connections** UI. Navigation or revocation ends that grant immediately.

Production origins and custom ports require an explicit allowlist entry and an extension rebuild. Screenshots are compressed viewport observations, suppressed for sensitive fields and top-frame `iframe` views, and never persisted by the SDK. [Setup, SDK examples, permissions, and traffic limits](docs/extension-communication.md).

---

## Composable applications

Keep only Admin, add multiple Web/Admin instances, or retain the default three clients. Instance names and template types are independent. [Application registry, lifecycle and recovery](docs/applications.md).

```sh
pnpm app list
pnpm app add portal --type web --port 3001        # Preview only
pnpm app add portal --type web --port 3001 --apply
pnpm app dev portal
pnpm app remove extension                         # Preview only
```

---

## Reinit

Refresh selected applications from official templates while retaining application code and the shared design system.

```sh
pnpm reinit                     # Preview only; no network access or file writes
pnpm reinit web --dry-run       # Preview a single application
pnpm reinit --apply             # Rebuild all applications and update managed dependencies
pnpm reinit admin --apply       # Rebuild Admin; validate every application
pnpm reinit --apply --offline   # Replay recorded, cached versions
```

| Preserved                                                                                | Rebuilt / updated                                                                        |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Business source, public assets, environment files, HTML entries, and extension manifest  | Official template foundations, application framework configuration, and standard scripts |
| Shared shadcn/ui, b0 preset, Inter, theme components, editor settings, and documentation | Managed dependency manifests, catalogs, lockfile, and version receipts                   |

Online rebuilds require the latest stable Next.js / Vite / CRXJS for the selected targets and choose the highest compatible stable shared dependencies. **ESLint cannot fall below 10**, including offline replay. Offline mode uses recorded versions and caches; it does not query current releases.

Stop development / build processes and pause editing before `--apply`. Reinit validates strict peer compatibility, builds, and every registered instance's browser assertions before replacement. Validation failures preserve or restore the original project; unconfirmed process termination retains the lock and recovery state. Never remove a lock blindly.

[Workflow and dependency policy](docs/reinit.md) · [Failure recovery and backups](docs/reinit.md#failure-recovery-and-backups) · [Cleanup and retention](docs/reinit.md#cleaning-old-successful-workspaces)

---

## Workspace

```text
apps/
  web/                    Next.js App Router
  admin/                  Vite + React + React Router
  extension/              Vite + React + CRXJS / Manifest V3
packages/
  ui/                     Shared shadcn/ui, bundled fonts, and themes
  browser-agent/          Zero-dep Agent capability contract & tool adapters
  extension-sdk/          MV3 Port / Native Messaging clients, broker, DOM agent & fixtures
  build-config/           Private Next.js / Vite / CRXJS build adapters
  typescript-config/      TypeScript presets
  eslint-config/          Shared ESLint rules
  oxlint-config/          Shared Oxlint rules
templates/                Independent seeds for web, admin, extension & web-extension-demo
scripts/                  Lifecycle, reinit, dependency policies, tests & browser verification
docs/                     Bilingual guides, demo video, and screenshots
apps.config.json          Active application instance registry
browser-tests.config.mts  Application browser assertions and HMR hooks
template-versions.json    Generator versions and dependency receipts
```

---

## Validation & development commands

Run commands from the repository root. The single `pnpm-lock.yaml` and workspace catalogs keep shared dependencies consistent.

| Command                             | Purpose                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| `pnpm check`                        | Doctor, formatting, compatibility, unit tests, lint, types, builds, and extension check |
| `pnpm test:browser`                 | Sequential acceptance of every registered instance with strict coverage aggregation     |
| `pnpm test:web-admin`               | Production browser checks for Web and Admin                                             |
| `pnpm test:extension`               | Real extension loading, settings, themes, HMR, production build, and UI preview         |
| `pnpm test:accessibility`           | Check the real accessibility engine using valid and deliberately invalid pages          |
| `pnpm audit:security`               | Audit locked dependencies and verify local security patches                             |
| `pnpm sdk:pack`                     | Build, pack, checksum, and verify offline pnpm installation of lockstep SDK tarballs    |
| `pnpm extension:package <id>`       | Validate a built Extension and create a private production ZIP and receipt              |
| `pnpm ui:add dialog`                | Add a shadcn primitive to the shared UI package                                         |
| `pnpm format` / `pnpm format:check` | Format or check source and documentation                                                |
| `pnpm lint` / `pnpm typecheck`      | Check all workspaces                                                                    |
| `pnpm typecheck:scripts`            | Strictly check engineering scripts, regression tests, and browser assertions            |
| `pnpm verify:low --guard check`     | Wait for CPU/memory headroom and monitor owned verification processes                   |
| `pnpm test:reinit`                  | Slower real online / offline rebuild acceptance in an isolated copy                     |

Before the first browser test, run `pnpm exec playwright install chromium`; Linux CI also installs browser system dependencies. `pnpm check` does not launch browsers. [Test coverage, setup, and reports](docs/testing.md).

---

## Documentation

| Guide                                                      | Contents                                                                                      |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [Development](docs/development.md)                         | Templates, shared configuration, shadcn/ui, themes, editor setup, and extension workflow      |
| [Application lifecycle](docs/applications.md)              | Registry, instance identity, adding, removing, restoring, and composing clients               |
| [Extension communication](docs/extension-communication.md) | SDK usage, exact-origin trust, page approval, routing, recovery, and traffic limits           |
| [Browser Agent capability](docs/browser-agent.md)          | Template-independent capability contract and integration boundary                             |
| [Browser Agent demo](docs/demo.md)                         | Real extension video, SDK integration, and reproducible recording                             |
| [Reinit and upgrades](docs/reinit.md)                      | Preservation contract, compatible dependencies, offline mode, timeouts, recovery, and cleanup |
| [Downstream upgrades](docs/upgrading.md)                   | Versioned SDK tarballs, SHA-256 verification, pnpm overrides, and derivative upgrades         |
| [Testing and CI](docs/testing.md)                          | Browser assertions, regression suites, real reinit acceptance, reports, and workflows         |
| [Deployment and delivery](docs/deployment.md)              | Web hosting, Admin routing, environment inputs, and per-instance Extension ZIPs               |
| [Dependency security](docs/security.md)                    | Audits, local patches, and scheduled checks                                                   |
| [Screenshot gallery](docs/previews.md)                     | Dark / mobile previews and screenshot capture notes                                           |

Every guide is also available in [Simplified Chinese](docs/zh-CN/README.md) and on the [Docs Site](https://shell-echo.github.io/browser-client). Keep each page in one language and update both versions when commands or behavior change. Product UI labels and code identifiers retain their original spelling.

---

## Contributing & License

- **Contributing**: See [CONTRIBUTING.md](CONTRIBUTING.md) for infrastructure boundaries, local verification (`pnpm check`, browser acceptance, and SDK checks), and pull request guidelines.
- **Security**: See [SECURITY.md](SECURITY.md) for private vulnerability reporting and [docs/security.md](docs/security.md) for dependency audit policies and local mitigations.
- **License**: Released under the [MIT License](LICENSE).
