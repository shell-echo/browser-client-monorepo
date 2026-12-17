# `@browser-client/extension-sdk`

Chrome / Edge Manifest V3 native Port client, Service Worker broker, isolated page agent, unified privacy policy, optional high-level client, and reusable in-memory test fixtures.

## Subpaths

- `@browser-client/extension-sdk`: low-level `createClient`, `chromeTransport`, `BridgeError`, and redacted diagnostics
- `@browser-client/extension-sdk/high-level`: optional `createBrowserAgentClient` and `classifyBridgeError`
- `@browser-client/extension-sdk/page-policy`: shared `createPagePrivacyPolicy` for selection, screenshot, and high-impact action protection
- `@browser-client/extension-sdk/protocol`: wire envelope decoders and limits
- `@browser-client/extension-sdk/broker`: Service Worker broker and document-scoped authorization engine
- `@browser-client/extension-sdk/agent`: isolated content-script page agent
- `@browser-client/extension-sdk/editor`: strict read/write `EditorAdapterRegistration` runtime and page handlers
- `@browser-client/extension-sdk/testing`: `createMemoryPortPair`, `createMemoryBridgeHarness`, and `verifyEditorAdapterCompliance`
