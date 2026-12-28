# `@browser-client/extension-sdk`

Chrome / Edge Manifest V3 native Port client, Service Worker broker, isolated page agent, unified privacy policy, optional high-level client, and reusable in-memory test fixtures.

## Subpaths

- `@browser-client/extension-sdk`: low-level `createClient`, `chromeTransport`, `nativeMessagingTransport`, `createNativeHostPort`, `BridgeError`, canonical `bridgeErrorCodes` / `isBridgeErrorCode` / `sanitizeBridgeErrorMessage` / `formatSafeBridgeErrorSummary`, and redacted diagnostics
- `@browser-client/extension-sdk/high-level`: optional `createBrowserAgentClient` (`bridge`, `access` with authoritative `ensure`/`status`, `workspace`, `page`, `tabs`, `sites`, `control`, `editor`) and `classifyBridgeError`
- `@browser-client/extension-sdk/page-policy`: shared `createPagePrivacyPolicy` for selection, screenshot, interactive snapshot, tri-state declarative wait, and high-impact action protection
- `@browser-client/extension-sdk/protocol`: wire envelope decoders (`decodeAgentObservation`, `decodeObservation`, `decodeScreenshot`), canonical error code guards (`bridgeErrorCodes`, `isBridgeErrorCode`), Native Messaging 4-byte LE framing (`encodeNativeMessageFrame`, `createNativeMessageDecoder`), and limits
- `@browser-client/extension-sdk/broker`: Service Worker broker, document-scoped authorization, optional starter `workspace`/`setWorkspace` callbacks, dynamic site policy, scoped origin revocation (`revokeOriginPatterns`), v1-compatible `bridge.capabilities` / `access.status`, optional Native Messaging host attachment (`attachNative` with `nativeHosts` allowlist or `nativeCapabilities`; default extension templates do **not** enable `"nativeMessaging"` permission), and persisted Pause/Revoke-all takeover controls
- `@browser-client/extension-sdk/agent`: low-level isolated content-script page agent transport
- `@browser-client/extension-sdk/dom-agent`: reusable isolated-world DOM handlers (`createDomPageHandlers`) and singleton BFCache-aware content-script mounter (`mountDomPageAgent`)
- `@browser-client/extension-sdk/editor`: strict read/write `EditorAdapterRegistration` runtime and page handlers
- `@browser-client/extension-sdk/testing`: `createMemoryPortPair`, `createMemoryBridgeHarness`, `verifyEditorAdapterCompliance`, and `verifyEditorAdapterComplianceAsync`
