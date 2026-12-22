# `@browser-client/browser-agent`

Product-neutral capability catalog, controlled editor contracts, and shared MCP / OpenAI / LangChain tool definitions for Browser Agent runtimes.

## Subpaths

- `@browser-client/browser-agent`: full public contract entry
- `@browser-client/browser-agent/capabilities`: capability list, descriptor, and action input validators
- `@browser-client/browser-agent/editor`: controlled editor contracts, limits, and normalized origin/write validators
- `@browser-client/browser-agent/tools`: MCP, OpenAI, and LangChain tool adapters plus a dependency-free single-request `createMcpBrowserAgentServer` JSON-RPC 2.0 handler (rejects array batch requests, bounded by `mcpJsonRpcLimits`) backed by one shared catalog
