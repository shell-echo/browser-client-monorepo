# `@browser-client/extension-sdk`

Chrome / Edge Manifest V3 native Port client, Service Worker broker, isolated page agent, unified privacy policy, optional high-level client, and reusable in-memory test fixtures.

## Subpaths

- `@browser-client/extension-sdk`: low-level `createClient`, `chromeTransport`, `nativeMessagingTransport`, `createNativeHostPort`, `BridgeError`, and redacted diagnostics
- `@browser-client/extension-sdk/high-level`: optional `createBrowserAgentClient` (`access`, `workspace`, `page`, `tabs`, `sites`, `control`, `editor`) and `classifyBridgeError`
- `@browser-client/extension-sdk/page-policy`: shared `createPagePrivacyPolicy` for selection, screenshot, interactive snapshot, declarative wait, and high-impact action protection
- `@browser-client/extension-sdk/protocol`: wire envelope decoders, Native Messaging 4-byte LE framing (`encodeNativeMessageFrame`, `createNativeMessageDecoder`), and limits
- `@browser-client/extension-sdk/broker`: Service Worker broker, document-scoped authorization, dynamic site policy, scoped origin revocation (`revokeOriginPatterns`), optional Native Messaging host attachment (`attachNative` with `nativeHosts` allowlist or `nativeCapabilities`; default extension templates do **not** enable `"nativeMessaging"` permission), and Pause/Revoke-all takeover controls (aborting queued and in-flight external page actions)
- `@browser-client/extension-sdk/agent`: isolated content-script page agent
- `@browser-client/extension-sdk/editor`: strict read/write `EditorAdapterRegistration` runtime and page handlers
- `@browser-client/extension-sdk/testing`: `createMemoryPortPair`, `createMemoryBridgeHarness`, and `verifyEditorAdapterCompliance`
