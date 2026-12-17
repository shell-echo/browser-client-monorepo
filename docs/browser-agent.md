# Browser Agent capability layer

[中文指南](zh-CN/browser-agent.md) · [Extension communication](extension-communication.md)

This repository is both a starter template and a reference implementation for a controlled browser capability layer. Keep those roles separate:

| Layer                 | Package / location              | Responsibility                                                                            |
| --------------------- | ------------------------------- | ----------------------------------------------------------------------------------------- |
| Capability contract   | `@browser-client/browser-agent` | Protocol version, public capability names, supported transport and authorization model    |
| Chrome implementation | `@browser-client/extension-sdk` | Native Port client, MV3 Service Worker broker, isolated page agent and runtime validation |
| Template experience   | `apps/*`, `templates/*`         | Web demo, popup, options, side panel, workspace storage, branding and manifest policy     |

The capability package is intentionally small. It does not import React, Chrome globals, the template's storage keys, or the starter pages. An Agent integration can use it to discover the contract while choosing its own tool adapter. The extension SDK is the implementation supplied by this repository's template.

## Current contract

`@browser-client/browser-agent` currently advertises:

- `workspace.read`: read the extension's bounded workspace value;
- `page.read`: read title, URL and the current selection from the approved top-level document;
- `page.observe`: read viewport geometry, scroll position and a bounded compressed screenshot when no sensitive fields are detected;
- `page.click`: click a viewport coordinate after document and origin checks;
- `page.scroll`: scroll by a bounded delta;
- `page.type`: type into the focused non-sensitive text control;
- `page.keypress`: dispatch a bounded key to the focused control;
- `page.navigate`: navigate an allowed tab only with explicit confirmation;
- `editor.state.read`: discover a registered editor and its short-lived document reference;
- `editor.selection.read`: read the bounded selected text and selection fingerprint;
- `editor.content.read`: read bounded content under a separate authorization;
- `editor.content.insert` and `editor.content.replace`: propose confirmed writes guarded by a revision and selection fingerprint;
- `chrome-port`: the default control transport;
- `document-scoped`: grants are bound to exact origin, tab and document identity.

The catalog is deliberately conservative. The template does not advertise arbitrary script execution, debugger access, cookies, network proxying, downloads or durable write jobs. `@browser-client/extension-sdk/page-policy` applies one shared privacy and high-impact policy across selection reading (`page.read`), viewport observation (`page.observe`), and page actions (`page.click`, `page.type`, `page.keypress`). Screenshots are viewport-only, compressed and never persisted by the SDK; recognized sensitive controls (password/payment/OTP/secret metadata, `[data-browser-client-sensitive]`, or extension-configured hooks) suppress selection reads, block control actions, and suppress screenshots alongside any top-frame `iframe` because the top-frame agent cannot inspect another origin. This protection covers recognized or extension-configured controls rather than arbitrary undocumented custom DOM widgets. Screenshot dimensions are encoded image pixels; the Chrome adapter limits the long edge to 1280 pixels. `pixelRatio` is encoded width divided by CSS viewport width; `viewport.devicePixelRatio` remains the display DPR. Convert image coordinates using `x * viewport.width / screenshot.width` and `y * viewport.height / screenshot.height`; actions use CSS viewport pixels. High-impact page actions (`page.click`, `page.keypress`, `page.navigate`) require **caller-supplied** `confirm: true` (a request-level safety check, extensible via `createPagePrivacyPolicy` hooks for custom or localized labels), whereas controlled editor writes require **separate in-extension user approval** in the packaged extension UI. Web navigation stays on the approved origin. A future capability must be added to the catalog and implemented in the template runtime only after its permission, identity binding, limits, audit and browser coverage are defined.

## Agent integration boundary

An integration should own the Agent-facing adapter and keep the extension runtime as a local execution boundary:

```text
Agent / tool framework
        ↓ adapter chosen by the integrator
@browser-client/extension-sdk client
        ↓ Chrome native Port
Extension Service Worker broker
        ↓ authorized isolated page agent
Selected document
```

The template's `/extension` page is a reference UI for requesting access. A production product can replace it with its own consent and setup experience, but it must preserve the runtime requirements: explicit user approval inside the extension, exact document binding, revocation on navigation or permission removal, bounded messages, and no automatic replay of ambiguous writes.

## Tool adapters

The capability package includes dependency-free schemas for three common Agent integrations:

- `createMcpBrowserAgentTools()` returns MCP-style `name`, `description`, and `inputSchema` entries;
- `createOpenAiBrowserAgentTools()` returns OpenAI-compatible function tool definitions;
- `createLangChainBrowserAgentTools(request)` returns tool objects with a JSON schema and `invoke` method that can be wrapped by a LangChain `StructuredTool` without adding LangChain to the extension runtime.

All three adapters use the same catalog. `invokeBrowserAgentTool` validates each action's bounded input before calling the SDK request function. The adapter does not grant access, retry commands, or bypass the extension's consent, document binding, sensitive-field checks or quota checks.

The tool adapter and Chrome protocol share the input rules for click coordinates, keypress values and navigation URLs. The adapter rejects malformed input with `INVALID_INPUT` before sending a request and reports a missing navigation confirmation separately from an invalid URL.

## Minimal connection

The Chrome implementation remains the concrete adapter for this repository:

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
// Feed observation.screenshot?.dataUrl to the multimodal model, then execute
// one bounded action and observe again. Never infer a coordinate from stale UI.
await browser.request("page.click", { x: 640, y: 420, confirm: false })
browser.close()
```

The Web example must be approved in the packaged extension UI before a document can observe or act. A tool adapter should surface `NOT_AUTHORIZED`, `CONFIRMATION_REQUIRED`, `SENSITIVE_FIELD`, `DISCONNECTED`, `CANCELLED`, `TIMEOUT`, and `BUSY` as structured tool errors rather than retrying actions. The normal model loop is observe → choose one action → observe again; the SDK does not run an autonomous model or replay an ambiguous action.

## Template contribution rules

- Add a public capability to `packages/browser-agent/src/capabilities.mts` first.
- Keep template-specific UI and storage in `apps/extension` or `templates/extension`.
- Keep Chrome sender checks, grants, quotas, and lifecycle handling in the SDK/runtime implementation.
- Add unit coverage for protocol and authorization boundaries, then add browser coverage for the real MV3 path.
- Update the English and Chinese guides together.

This separation lets the repository attract both template users and browser-runtime contributors: users can start from the screens and build setup, while runtime contributors can work against a small, reviewable capability contract.

## Controlled editor foundation

The extension template ships with an empty reviewed adapter registry. An application adds its own adapter registration for its supported origins and editor API. The public editor contract is product-neutral. The isolated page agent identifies the registered editor instance. The worker verifies the Port, exact origin, tab, document, adapter version, browser permission and user grant before dispatching only a registered method into Chrome's MAIN world. Arbitrary selectors, script bodies and method paths are outside the editor protocol. The repository's browser acceptance uses a disposable local textarea adapter that is injected into the temporary test copy and is not part of the production template.

After approval, call `editor.state.read` to discover the editor reference and read `adapter.capabilities` for the operations the installed adapter implements. The client's `access` subscription reports the capabilities granted to the current document. Selection and content reads take the reference, which also names an ephemeral editor instance. Full-content access requires its own grant. Read output is capped at 8,192 UTF-16 code units and reports truncation. The reference adapter accepts up to 4,096 UTF-16 code units per write and a document up to 32,768. Full-content reads allow a burst of four per connected editor document and replenish one request every 1.5 seconds. Calls also share the Port and document budgets.

1. Read state and selection. Use the returned document revision and selection fingerprint when preparing the candidate.
2. Call `editor.content.insert` or `editor.content.replace` with the reference, `content: { format: "text", value: text }` and `confirm: true`. Replacement requires the expected revision. Insert targets the end of the current selection.
3. Review and confirm the proposal in the extension's **Connections** panel (which shows the 240-character preview and lets the user expand the full bounded text before confirming). The default SDK write deadline is 30 seconds. The worker binds the approval to that single request, rechecks the target and grant, and verifies the result with a fresh state read.
4. Reread after a conflict, disconnection, timeout or unknown result. Chrome can finish an already dispatched operation before the worker knows its outcome. The SDK never replays a write and blocks further writes to that editor reference until `editor.state.read` or `editor.content.read` succeeds.

An adapter registers its read methods and schemas in `mainWorldMethods` and must provide `identity()`. Adapters declaring write capabilities must also provide `commit()` and `isTarget()` so general page actions cannot bypass controlled editor writes. The SDK manages the write-check and preparation phases and validates their inputs and outputs. The pre-confirmation check receives only the action and any expected revision or selection fingerprint. An approved write is committed by the isolated page agent.

MCP, OpenAI and LangChain tool definitions share the five editor methods. Editor state, selection and content are read on demand. Editor change subscriptions and rich-text operations are future work. The local textarea fixture in `pnpm test:extension extension` checks separate content authorization, confirmation, insertion, replacement, content and selection conflicts, readiness, and navigation.

## Standalone SDK builds, high-level client and test fixtures

Both `@browser-client/browser-agent` and `@browser-client/extension-sdk` emit standalone ESM (`.mjs`) and TypeScript declaration (`.d.mts`) artifacts under `dist/` during `pnpm build`, and map `publishConfig.exports` to `dist/` when packed for external consumers.

- `@browser-client/extension-sdk/high-level`: optional domain-neutral wrapper (`createBrowserAgentClient`, `classifyBridgeError`) over the low-level `request()` transport, providing `access.ensure()`, `page.*`, `workspace.*`, and stateful `editor.discover()` handles with `needsReconcile()` / `reconcile()`.
- Redacted diagnostics: `createClient({ onDiagnostic })` and `client.diagnostics()` report connection state transitions, worker epoch changes, request latency, cancellation/timeout/rate-limit counters, and editor conflict/unknown-outcome counts without recording page content, screenshots, URLs, or payloads.
- `@browser-client/extension-sdk/testing`: reusable fixtures (`createMemoryPortPair`, `createMemoryBridgeHarness`, `verifyEditorAdapterCompliance`) to validate custom adapters and authorization flows without copying repository scripts.
