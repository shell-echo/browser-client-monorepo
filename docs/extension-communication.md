# Extension communication

[English documentation](README.md) · [简体中文](zh-CN/extension-communication.md)

The template's Chrome implementation is `@browser-client/extension-sdk`; its public capability contract lives in the template-independent `@browser-client/browser-agent` package. Web, popup, options and side panel use the SDK, while an isolated content script provides a small page agent. Each installed extension has its own Service Worker broker; Chrome native Ports are the default transport. There is no server, WebRTC dependency, global page event bus, all-tab broadcast or background heartbeat.

## Try the complete flow

1. Build and load an Extension instance using the normal extension instructions. Open its popup or options and copy the Extension ID from **Connections**.
2. Visit `/extension` in a Web instance, enter that ID, and choose **Connect and request access**.
3. In the extension, check the requesting origin, tab and capabilities, then choose **Allow this page**. The Web page can now request a viewport observation and one bounded action at a time. Selection is not streamed automatically.
4. Change the existing workspace setting to see the subscription update. Revoke the grant in the extension, navigate the Web document, or close its tab to end access. **Disconnect** closes the SDK connection; it is not the same as revoking a document grant.

The popup's **Open side panel** button opens the same controls alongside the selected tab. **Read selected page** is an explicit user action and depends on Chrome's `activeTab` access. Restricted browser pages cannot be inspected. The control layer exposes viewport metadata, an optional bounded interactive element snapshot (`includeSnapshot` with short `ref` handles), and a compressed visible-tab screenshot through `page.observe`, plus bounded click/type (by coordinate/focus or snapshot `ref`), scroll, keypress, declarative `page.wait`, and confirmed navigation actions. It does not expose raw page HTML, cookies, arbitrary script execution, debugger commands, network proxies or downloads. Sensitive controls are omitted from snapshots, fail closed in `page.wait` text matching, and suppress screenshots alongside iframes; screenshots are never persisted by the SDK. Action coordinates use CSS viewport pixels. Screenshots are encoded at up to 1280 pixels on the long edge while retaining the 100,000-character image limit. The returned width/height describe the encoded image; `pixelRatio` is image width divided by CSS viewport width. Map image coordinates with `x * viewport.width / screenshot.width` and `y * viewport.height / screenshot.height`.

## Workspace settings (optional starter state)

The starter extension stores `workspaceName` in `chrome.storage.local` and passes `workspace` / `setWorkspace` callbacks to `createBroker`. Downstream products that do not need starter workspace state can omit both callbacks; `bridge.capabilities` automatically excludes `workspace.read`. Popup/options views and the broker serving side panel and Web SDK clients share [the same read function](../templates/extension/src/lib/settings.ts) (copied into each Extension instance, such as `apps/extension/src/lib/settings.ts` in the default three-app composition). Reads expose at most the first 80 UTF-16 code units, matching JavaScript string length. Missing, non-string or whitespace-only values use the existing `Browser Client` default. Other existing whitespace is preserved.

Reading never rewrites the stored value or changes its key. An existing longer name stays intact in storage while every view receives the same bounded name. Explicit saves keep the existing validation: trim surrounding whitespace and require 1–80 UTF-16 code units. Ordinary browser preview uses a namespace-isolated `browser-client-workspace-name:<app-namespace>` localStorage key (falling back read-only to legacy `browser-client-workspace-name` only for marked legacy starter instances with a valid namespace; missing or blank namespaces isolate under `browser-client-workspace-name::unscoped` without reading or overwriting the legacy key) with the same read rule. Regression tests cover existing values and read-side data preservation; browser acceptance compares popup, options, side panel, Web subscriptions and SDK results against the original stored value.

## Configure trusted websites

Each extension's `src/bridge-policy.ts` owns its static allowlist. The independent Extension seed has its own copy. Defaults permit only `http://127.0.0.1:3000` and `http://localhost:3000`. A custom Web port or production HTTPS origin must be added deliberately and the extension rebuilt for `externally_connectable` Web access. Do not automatically trust every registered instance or use wildcard production `host_permissions`. In addition, the manifest declares `optional_host_permissions` (`https://*/*`, `http://127.0.0.1/*`, `http://localhost/*`) so users can explicitly grant or revoke individual exact origins from the packaged extension **Connections** screen (`sites.list`, `sites.allow`, `sites.revoke`) without adding static broad host permissions or Chrome's `"tabs"` permission. Note the authorization boundary called out in **Connections**: static policy origins enable document-scoped external Web SDK connections via `externally_connectable`, whereas optional dynamic site origins authorize packaged extension UI and Native Host tab access without adding external Web `externally_connectable` access. If the **Connections** UI positively observes that a host permission was newly granted for this request and the broker's `sites.allow` subsequently fails (e.g., permission check error, dynamic-origin limit, storage persistence failure, or broker-side cancellation), the broker rolls back that host permission inside its serialized site queue (and `withSiteLock` / Web Locks within the profile) only when no static origin, sibling port in the same profile, or dynamic origin in the other profile shares that host pattern (pre-existing, unknown, or pre-request disconnect states leave the host permission intact; if a revert write fails, the broker falls back to `clearDynamicOrigins` so a cancelled origin cannot remain on disk and resurrect if another profile later re-grants the host, and only if clearing also fails while host permission remains held does live state stay aligned with persisted storage; across Chrome's split-incognito contexts, `chrome.permissions.onRemoved` reconciles asynchronous browser-level removals via `broker.revokeOriginPatterns`). Revoking a dynamic site removes its optional browser host permission (when not shared with another allowed origin) and immediately revokes active grants for that origin.

The manifest derives its `externally_connectable.matches` and initial `content_scripts.matches` from this list. Chrome match patterns are broader than an exact origin, especially for ports. The broker independently checks the exact `MessageSender.origin`, URL, top-level frame, tab, active document ID and profile. Matching a manifest pattern alone never grants a capability. Browser permissions and business consent are both required. Content agents cannot call UI management methods even though their sender has the same extension ID.

Grant approval happens inside packaged extension UI, not in a webpage dialog. Grants live in `chrome.storage.session`, scoped to extension installation/profile, exact origin, tab and document ID, with a one-hour maximum. Navigation invalidates them; `chrome.permissions.onRemoved` revokes only matching origin patterns via `broker.revokeOriginPatterns` (falling back to `broker.revokeAll()` only when `origins` are missing or a broad pattern such as `<all_urls>` is removed), avoiding unrelated site or Native host disruptions. Approval requests expire after two minutes and disappear on disconnect. They are not durable jobs. Same-origin website scripts share the website's authority: an allowlist does not protect a site from its own XSS. Incognito uses split extension contexts and a separate grant key; Chrome must first allow the extension in incognito. The default extension template does not declare `"nativeMessaging"` permission; downstream extensions opt in explicitly and configure `nativeHosts` (preferred exact-`hostId` allowlist) or `nativeCapabilities`.

## SDK

```ts
import type { BrowserAgentCapability } from "@browser-client/browser-agent"
import { chromeTransport } from "@browser-client/extension-sdk"
import { createBrowserAgentClient } from "@browser-client/extension-sdk/high-level"

// Web supplies the installed extension ID. Extension UI omits this argument.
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
// Wait for authoritative user approval inside the extension (rejects immediately on denial or expiry).
await sdk.access.ensure(requested)
const observation = await sdk.page.observe({ includeScreenshot: true, includeSnapshot: true })
await sdk.page.scroll({ deltaX: 0, deltaY: 480 })
// Observe again before choosing the next coordinate or snapshot ref.
// Component teardown:
stopWorkspace()
sdk.close()
```

Each extension's isolated content script (`src/content.ts`) and background entry (`src/bridge-background.ts`) consume one application-level policy assembly module (`src/lib/agent-policy.ts`), which brings together static site allowlists (`src/bridge-policy.ts`), reviewed controlled-editor registrations (`src/lib/editor-adapters.ts`), and `PagePrivacyPolicyOptions` / protected-target hooks for `@browser-client/extension-sdk/dom-agent` (`mountDomPageAgent`).

Use one client per mounted application context and dispose it on teardown. `diagnostics()` reports bounded request/waiter counts without document IDs or payload data. The SDK is safe to import during SSR; calling Chrome is deferred until connecting. Next.js integrations keep it in `transpilePackages`. `apps/web/src/app/extension` is a client-component example. Web page control is limited to the explicitly granted observation/action capabilities. `workspace.set` and all `access.*` management methods except `access.request` require packaged UI identity. A Web request cannot name a different tab; UI control is limited to the currently selected tab, and code injection uses the packaged, isolated agent, never an arbitrary string supplied by a webpage.

`request` supports an `AbortSignal`. Timeouts, cancellation and disconnect stop local waiting and send a best-effort cancellation to the page agent; they cannot undo a browser side effect that already happened. Commands are never automatically replayed. After an ambiguous action, observe the page and decide whether to continue. Sensitive fields fail closed, high-impact controls require explicit confirmation, and Web navigation cannot leave the approved origin. This version has no general durable write/job API and makes no exactly-once guarantee.

## Recovery and traffic limits

Wire envelopes are versioned and runtime-validated with exact key checks across requests, results, errors, events, and agent frames; TypeScript types do not replace validation. Wire errors are constrained to canonical `bridgeErrorCodes` (`browserAgentErrorCodes`) with single-line bounded messages (non-canonical wire codes are scrubbed to `UNKNOWN` on the client, `ACTION_FAILED` from page agents, and `INTERNAL` from broker callbacks). Requests carry bounded IDs and deadlines. Each broker boot has a new epoch. Subscriptions receive revisioned snapshots, not a promise to replay every event missed while disconnected. Duplicate responses/events are ignored and received events are never emitted back into the broker.

The worker registers listeners synchronously and can be terminated normally. Document grants reload from session storage. Clients with live subscriptions can attempt at most five exponential/jittered reconnects; there is no polling or keepalive. A manual request can reconnect afterwards. A disconnected page agent is bootstrapped on an explicit authorized read. Browser-trusted pagehide suspends its Port; a cached document retains its bootstrap hook, static allowlisted origins reconnect on a trusted persisted pageshow, and dynamically allowed origins stay dormant until the next authorized operation wakes them on demand via `preparePage()`. Synthetic website lifecycle events cannot trigger reconnection or teardown. Popup closure is normal teardown.

Limits are intentional: 128 KiB JSON envelopes (including a compressed viewport image capped at 100,000 characters), depth 12, 4,096 JSON nodes, 32 pending client calls (including callers waiting for negotiation), 16 connection observers, 8 in-flight calls per broker connection, 64 total connections, 4 per identity, 20 pending approvals and 64 stored grants. Token buckets allow a burst of 30 messages and replenish 5/second per external connection and document identity (packaged extension UI views use a separate 90 burst / 20-per-second management budget); global budgets permit 120 burst and 100/second. Flooding closes the offending connection. Workspace/access events coalesce for 100 ms, with at most one in-flight snapshot per connection and a bounded set of dirty topics. No subscribers means no delivery. Navigation persistence is coalesced, and unknown or malformed authority is rejected.

Do not use these logical limits as a process memory cap or a guarantee against a compromised browser. Optional future bulk-data transports must preserve the same authorization, document binding and backpressure; a P2P mesh would not improve the default control path.

## Templates, maintenance and verification

`packages/extension-sdk` depends only on the workspace capability contract `@browser-client/browser-agent`; it has no runtime third-party dependency. Web and Extension manifests reference both workspace packages with `workspace:*`; reinit restores those dependencies and Next's transpilation settings. Source trees, manifest, side-panel HTML and the shared packages survive the existing preservation chain. Seeds are synchronized explicitly; adding an instance does not clone an existing business app. No maintenance command may broaden an origin allowlist automatically.

`scripts/tests/extension-sdk.test.mts` covers protocol attacks, origin/frame/document identity, consent, revocation, worker-state reconstruction, selected-document routing, observation/action routing, screenshot suppression, confirmation gates, duplicates, deadlines, disconnect cleanup and message bursts/slow consumers. Production manifest checks include the external entry policy, content-agent assets and side-panel HTML. Real Chromium acceptance additionally verifies Web→worker→agent→Web, popup/options/side-panel subscriptions, revoked/navigated documents, dynamic-origin BFCache `pageshow(persisted=true)` on-demand recovery (using a disposable isolated-world probe that verifies zero auto-connect on load or `pageshow`, clean `pagehide` suspension, preserved bootstrap identity, exact `preparePage()` reconnect counts, and exact-origin revocation while sharing the local `http://127.0.0.1/*` host pattern), and worker termination/recovery. Mock Ports and modeled trusted lifecycle callbacks verify protocol behavior; they do not substitute for actual browser lifecycle acceptance or Chrome/Edge manual checks.

Run validation with enough host headroom; the project's resource guard is available for local verification. See [testing](testing.md) and [deployment](deployment.md). This feature's implementation, unit tests and real-browser acceptance must be reported separately until each has actually run.

Chrome references: [messaging](https://developer.chrome.com/docs/extensions/develop/concepts/messaging), [worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle), [external connections](https://developer.chrome.com/docs/extensions/reference/manifest/externally-connectable), [scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting), [side panel](https://developer.chrome.com/docs/extensions/reference/api/sidePanel).
