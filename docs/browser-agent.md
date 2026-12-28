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

- `workspace.read`: optional starter capability to read the extension's bounded workspace value (omitted automatically from `bridge.capabilities` when a downstream broker does not configure `workspace` / `setWorkspace`);
- `page.read`: read title, URL and the current selection from the approved top-level document;
- `page.observe`: read viewport geometry, scroll position, an optional bounded interactive element snapshot (`includeSnapshot`, `maxElements` up to 120) with short `ref` handles (`e1`, `e2`, …) and `snapshotId`, and a bounded compressed screenshot when no sensitive fields are detected;
- `page.click`: click either a viewport coordinate (`{ x, y }`) or a snapshot element target (`{ target: { snapshotId, ref } }`) after document, origin, liveness (`ELEMENT_STALE`), and sensitivity checks;
- `page.scroll`: scroll by a bounded delta;
- `page.type`: type into the focused non-sensitive text control or a targeted snapshot element (`target: { snapshotId, ref }`);
- `page.keypress`: dispatch a bounded key to the focused control;
- `page.navigate`: navigate an allowed tab only with explicit confirmation;
- `page.wait`: bounded declarative wait (`100..5000ms`) for visible non-sensitive text (`kind: "text"`) or a snapshot element ref state (`kind: "ref"`, `detached | enabled | disabled`), aborted immediately on cancellation, navigation, or revocation;
- `tabs.read`: list bounded summaries (`tabId`, `origin`, truncated title, `active`) exclusively for tabs within the caller's authorized origin policy (Web callers see only their approved origin; extension UI sees static + explicitly granted dynamic origins without requiring Chrome's static `"tabs"` permission; tabs whose `url` and `pendingUrl` differ in origin fail closed, falling back to `pendingUrl` only when `url` is absent);
- `tabs.control`: focus an authorized tab (`tabs.focus`, rechecking the tab origin before and after focus and failing with `TAB_CHANGED` on drift) or open a new tab (`tabs.open`, requiring `confirm: true`) within the caller's authorized origin policy; newly opened tabs never inherit existing grants;
- `editor.state.read`: discover a registered editor and its short-lived document reference;
- `editor.selection.read`: read the bounded selected text and selection fingerprint;
- `editor.content.read`: read bounded content under a separate authorization;
- `editor.content.insert` and `editor.content.replace`: propose confirmed writes guarded by a revision and selection fingerprint;
- `chrome-port`: the default control transport;
- `native-messaging`: optional external host transport (Chrome Native Messaging 4-byte LE framed JSON via `nativeMessagingTransport`, `createNativeHostPort`, and `broker.attachNative`). The default extension template does **not** declare the `"nativeMessaging"` permission or wire a default host; downstream extensions opt in by adding `"nativeMessaging"` and configuring `nativeHosts` (preferred exact-`hostId` allowlist with per-host capability sets, taking precedence over `nativeCapabilities`) or `nativeCapabilities` (defaulting to empty / fail-closed);
- `authorizationModels` (optional on the v1 `BrowserAgentDescriptor` interface for backward compatibility, always populated on `browserAgentDescriptor` alongside the v1-compatible `authorization: "document-scoped"` summary): explicitly distinguishes `web: "document-scoped"` (exact origin + tab + document grants on static `externally_connectable` origins), `native: "host-capability-scoped"` (per-host allowlist on authorized static or optional dynamic sites), and `ui: "extension-management"` (packaged extension popup/options/side-panel control plane);
- `browserAgentErrorCodes` & safe error summaries: frozen canonical list of machine-readable error codes shared across `@browser-client/browser-agent`, `@browser-client/extension-sdk/protocol` (`bridgeErrorCodes`), broker/agent/client envelopes, and MCP tool failures (`BrowserAgentError`, `readBrowserAgentError`, `sanitizeBrowserAgentErrorMessage`, `extractBrowserAgentError`, `formatSafeErrorSummary`). Wire error frames and MCP tool summaries default to 240 single-line UTF-16-safe characters (`browserAgentErrorLimits.maxMessageLength`), while direct helper callers may pass an explicit `maxLength` clamped to `1..1024`. Registered editor adapters may still declare custom internal keys in `adapter.errors`; non-canonical custom keys are mapped to `ACTION_FAILED` with sanitized messages at the protocol boundary. `BrowserAgentError` (and its subclasses `BrowserAgentToolError` and `BridgeError`) snapshot their `code` and `message` into a module-private `WeakMap` at construction time; `formatSafeErrorSummary` and `extractBrowserAgentError` only trust genuine `BrowserAgentError` instances via direct `WeakMap` identity lookup (collapsing `INTERNAL`, plain objects, arbitrary `Error` subclasses, forged prototypes/symbols, and hostile proxies to fixed safe summaries with zero prototype-chain traversal or getter reads).

The catalog is deliberately conservative. The template does not advertise arbitrary script execution, debugger access, cookies, network proxying, downloads or durable write jobs. `@browser-client/extension-sdk/page-policy` applies one shared privacy and high-impact policy across selection reading (`page.read`), viewport observation and interactive snapshots (`page.observe`), declarative waits (`page.wait`), and page actions (`page.click`, `page.type`, `page.keypress`). Interactive snapshots resolve short `ref` handles strictly through an isolated `WeakRef<Element>` map in the content script (cleared on `pagehide` and invalidated on every new snapshot), omit sensitive elements and controls containing sensitive descendants (including Shadow DOM hosts, reporting only `suppressedCount`), skip tainted `label` / `aria-labelledby` sources, fail closed if root scanning truncates, never leak non-button input values, and re-verify visibility, sensitivity, and confirmation rules live before executing an action. Screenshots are viewport-only, compressed and never persisted by the SDK; recognized sensitive controls (password/payment/OTP/secret metadata, `[data-browser-client-sensitive]`, or extension-configured hooks) suppress selection reads, omit interactive snapshot entries, fail closed for `page.wait` text matching, block control actions, and suppress screenshots alongside any top-frame `iframe` because the top-frame agent cannot inspect another origin. This protection covers recognized or extension-configured controls rather than arbitrary undocumented custom DOM widgets, closed Shadow DOM trees, or opaque `<canvas>` content. Because Chrome's `captureVisibleTab` API does not accept a `documentId`, screenshot capture relies on pre- and post-capture visibility, origin, sensitivity, and viewport checks rather than kernel-atomic document binding; downstream extensions handling highly sensitive views can disable screenshots across all sessions by passing `allowScreenshots: false` to `createBroker`. Screenshot dimensions are encoded image pixels; the Chrome adapter limits the long edge to 1280 pixels. `pixelRatio` is encoded width divided by CSS viewport width; `viewport.devicePixelRatio` remains the display DPR. Convert image coordinates using `x * viewport.width / screenshot.width` and `y * viewport.height / screenshot.height`; actions use CSS viewport pixels. High-impact page actions (`page.click`, `page.type`, `page.keypress`, `page.navigate`) require **caller-supplied** `confirm: true` (a request-level safety check, extensible via `createPagePrivacyPolicy` hooks for custom or localized labels), whereas controlled editor writes require **separate in-extension user approval** in the packaged extension UI. Web navigation stays on the approved origin. A future capability must be added to the catalog and implemented in the template runtime only after its permission, identity binding, limits, audit and browser coverage are defined.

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

Runtime continuity and discovery details in `@browser-client/extension-sdk`:

- **Pause and revocation continuity**: pause state is persisted alongside session grants in the `version: 1` grant envelope (corrupted persisted state fails closed to `paused: true` with empty grants). If grant revocation persistence fails, live sessions fail closed immediately, `clearGrants` (when configured and not paused) or an empty paused envelope is attempted as a durable fail-closed fallback, and unpersisted revocations remain retryable. Dynamic site revocations follow the same fail-closed and retryable pattern for both storage and Chrome host permission removal.
- **v1-compatible capability discovery**: `bridge.info` and `access` snapshots retain their exact v1 response keys so older v1 clients continue to negotiate cleanly against newer brokers. Newer clients calling optional methods (`bridge.capabilities`, `access.status`, or `createBrowserAgentClient().access.ensure()`) require a broker that implements them.
- **Authoritative `access.ensure()`**: `access.ensure()` defaults to a 125-second timeout, binds the returned `access.request` ID, ignores pre-request cached snapshots, and confirms live approval outcomes via `access.status` (verifying that a granted receipt is still active, rejecting immediately with `NOT_AUTHORIZED` on denial or `EXPIRED` when revoked or when the broker's active approval expiration timer fires).

## Tool adapters

The capability package includes dependency-free schemas for three common Agent integrations:

- `createMcpBrowserAgentTools(options?)` returns MCP-style `name`, `description`, and `inputSchema` entries (pass `{ capabilities }` to filter tools to a runtime's discovered capability set; omitting `options` exposes the full catalog);
- `createMcpBrowserAgentServer(request, options?)` provides a dependency-free **single-request** MCP JSON-RPC 2.0 handler (`initialize`, `ping`, `tools/list`, `tools/call`) so external hosts (stdio / Native Messaging / IDE clients) can bridge local MCP clients into the extension broker without installing third-party MCP or LLM SDKs in the extension; it explicitly rejects array batch requests (aligned with newer MCP spec revisions), enforces 128 KiB incoming request / 144 KiB response framing limits (`mcpJsonRpcLimits.maxMessageBytes` / `maxResponseBytes`, depth 12, 4,096 nodes, bounded method/tool/ID lengths), splits `browser_page_observe` screenshots into a metadata `text` block (without raw `dataUrl`) plus a native MCP `image` content block, optionally filters both `tools/list` and `tools/call` when `{ capabilities }` is provided, formats tool errors through `formatSafeErrorSummary()` (canonical codes with 240-char sanitized summaries; unknown downstream exceptions collapse to `UNKNOWN` without leaking raw messages), returns a fixed `"Method not found"` message without echoing input, and checks final response size bounds;
- `createOpenAiBrowserAgentTools(options?)` returns OpenAI-compatible function tool definitions (with optional `{ capabilities }` filtering);
- `createLangChainBrowserAgentTools(request, options?)` returns tool objects with a JSON schema and `invoke` method that can be wrapped by a LangChain `StructuredTool` without adding LangChain to the extension runtime (with optional `{ capabilities }` filtering).

All three adapters use the same catalog. `invokeBrowserAgentTool` validates each action's bounded input before calling the SDK request function. The adapter does not grant access, retry commands, or bypass the extension's consent, document binding, sensitive-field checks or quota checks.

The tool adapter and Chrome protocol share the input rules for snapshot bounds, click coordinates or element ref targets (mutually exclusive), keypress values, wait conditions (`100..5000ms`), tab IDs, and navigation/open-tab URLs. The adapter rejects malformed input with `INVALID_INPUT` before sending a request and reports a missing navigation or tab-open confirmation separately from an invalid URL.

## Minimal connection

The Chrome implementation remains the concrete adapter for this repository. Using the optional high-level client lets you discover runtime-supported capabilities (`bridge.capabilities`), filter tool adapters dynamically, and await authoritative approval (`access.ensure`):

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
// Prefer ref-based targeting from the latest interactive snapshot when available,
// falling back to viewport coordinates when needed. Re-observe on ELEMENT_STALE.
const first = observation.snapshot?.elements[0]
if (observation.snapshot && first) {
  // High-impact controls (first.requiresConfirmation) must receive explicit confirmation before passing confirm: true.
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

### Thin downstream extension content script

Downstream MV3 extensions do not need to copy DOM hit-testing, WeakRef snapshot handles, or MutationObserver waits. Mount the reusable isolated-world DOM agent directly from `@browser-client/extension-sdk/dom-agent`:

```ts
import { mountDomPageAgent } from "@browser-client/extension-sdk/dom-agent"
import { PORT_NAME } from "@browser-client/extension-sdk/protocol"

mountDomPageAgent({
  connect: () => chrome.runtime.connect({ name: PORT_NAME }),
  autoConnectOrigins: ["https://app.example.com"],
  isProtectedTarget: (el) => el instanceof Element && isMyEditorElement(el),
})
```

Similarly, downstream brokers that do not use the starter `workspace.*` demo can omit `workspace` and `setWorkspace` in `createBroker(...)`; `bridge.capabilities` automatically excludes `workspace.read`, `workspace.get` returns `UNSUPPORTED`, and `workspace.set` remains UI-only (`FORBIDDEN` for non-UI callers, `UNSUPPORTED` for UI callers when `setWorkspace` is omitted).

The Web example must be approved in the packaged extension UI before a document can observe or act. A tool adapter should surface `NOT_AUTHORIZED`, `PAUSED`, `CONFIRMATION_REQUIRED`, `SENSITIVE_FIELD`, `ELEMENT_STALE`, `TAB_CHANGED`, `DISCONNECTED`, `CANCELLED`, `TIMEOUT`, and `BUSY` as structured tool errors rather than retrying actions. Users can pause or resume all external (`web` and `native`) automation or revoke all active grants and external connections at any time from the packaged extension's **Active session controls** bar (`control.state`, `control.pause`, `control.revokeAll`). Pausing aborts queued and in-flight external page actions (sending `agent.cancel` best-effort) and returns `PAUSED` without auto-retry; browser side effects that already executed cannot be undone. The normal model loop is observe → choose one action → wait/observe again; the SDK does not run an autonomous model or replay an ambiguous action.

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

- `@browser-client/extension-sdk/dom-agent`: reusable isolated-world DOM handlers (`createDomPageHandlers`) and BFCache-aware singleton mounter (`mountDomPageAgent`) so extension templates and downstream products keep content scripts thin.
- `@browser-client/extension-sdk/high-level`: optional domain-neutral wrapper (`createBrowserAgentClient`, `classifyBridgeError`) over the low-level `request()` transport, providing `bridge.capabilities()`, authoritative `access.ensure()` / `access.status()`, `page.*`, `tabs.*`, `sites.*`, `control.*`, optional `workspace.*`, and stateful `editor.discover()` handles with `needsReconcile()` / `reconcile()`.
- Redacted diagnostics: `createClient({ onDiagnostic })` and `client.diagnostics()` report connection state transitions, worker epoch changes, request latency, cancellation/timeout/rate-limit counters, and editor conflict/unknown-outcome counts without recording page content, screenshots, URLs, or payloads.
- `@browser-client/extension-sdk/testing`: reusable fixtures (`createMemoryPortPair`, `createMemoryBridgeHarness`, `verifyEditorAdapterCompliance`, `verifyEditorAdapterComplianceAsync`) to validate custom adapters (including sync and async `mainWorld` self-containment checks) and authorization flows without copying repository scripts.
