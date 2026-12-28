# `@browser-client/browser-agent`

Product-neutral capability catalog, controlled editor contracts, and shared MCP / OpenAI / LangChain tool definitions for Browser Agent runtimes.

## Subpaths

- `@browser-client/browser-agent`: full public contract entry
- `@browser-client/browser-agent/capabilities`: capability list, descriptor (`authorizationModels` per context — optional on the v1 `BrowserAgentDescriptor` interface, always populated on `browserAgentDescriptor` alongside v1 `authorization`), canonical `browserAgentErrorCodes`, `BrowserAgentError` structured error base class with immutable construction-time snapshots (inherited by `BrowserAgentToolError` and `@browser-client/extension-sdk`'s `BridgeError` via module-private `WeakMap` identity lookup), raw construction-time snapshot reader (`readBrowserAgentError` — returns unsanitized `{ code, message }` for internal routing/classification without prototype traversal), pure text sanitizer (`sanitizeBrowserAgentErrorMessage` — collapses controls/whitespace and drops lone UTF-16 surrogates, defaulting to 240 single-line chars with a `1..1024` explicit `maxLength` cap; does not classify error codes or redact arbitrary strings), structured error boundary helpers (`extractBrowserAgentError`, `formatSafeErrorSummary` — verify genuine `BrowserAgentError` instances via private `WeakMap`, enforce canonical codes, and redact `INTERNAL` plus all untrusted/non-structured errors to fixed safe summaries), and action input validators
- `@browser-client/browser-agent/editor`: controlled editor contracts, limits, and normalized origin/write validators
- `@browser-client/browser-agent/tools`: MCP, OpenAI, and LangChain tool adapters (all accepting optional `{ capabilities }` runtime filtering) plus a dependency-free single-request `createMcpBrowserAgentServer` JSON-RPC 2.0 handler (rejects array batch requests, emits native MCP `image` content blocks for screenshots, scrubs non-canonical errors via `formatSafeErrorSummary`, bounded by `mcpJsonRpcLimits` with 128 KiB request / 144 KiB response framing limits) backed by one shared catalog

## Installation & Compatibility

- Distributed as compiled ESM (`dist/*.mjs` + `dist/*.d.mts`) in lockstep with `@browser-client/extension-sdk` under `sdk-vX.Y.Z` GitHub Releases.
- Verified with zero external runtime dependencies under TypeScript `NodeNext` (minimal Node, `@types/node`, DOM) and `Bundler` + DOM (`skipLibCheck: false`).
- For offline tarball verification, `pnpm-workspace.yaml` `overrides` binding, and a minimal standalone consumer layout, see `docs/upgrading.md` (or `docs/zh-CN/upgrading.md`) in the repository.
