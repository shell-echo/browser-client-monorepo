# `@browser-client/browser-agent`

Product-neutral capability catalog, controlled editor contracts, and shared MCP / OpenAI / LangChain tool definitions for Browser Agent runtimes.

## Subpaths

- `@browser-client/browser-agent`: full public contract entry
- `@browser-client/browser-agent/capabilities`: capability list, descriptor, and action input validators
- `@browser-client/browser-agent/editor`: controlled editor contracts, limits, and normalized origin/write validators
- `@browser-client/browser-agent/tools`: MCP, OpenAI, and LangChain tool adapters (all accepting optional `{ capabilities }` runtime filtering) plus a dependency-free single-request `createMcpBrowserAgentServer` JSON-RPC 2.0 handler (rejects array batch requests, emits native MCP `image` content blocks for screenshots, bounded by `mcpJsonRpcLimits` with 128 KiB request / 144 KiB response framing limits) backed by one shared catalog
