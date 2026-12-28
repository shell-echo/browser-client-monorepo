import { mountDomPageAgent } from "@browser-client/extension-sdk/dom-agent"
import { PORT_NAME } from "@browser-client/extension-sdk/protocol"
import { extensionAgentPolicy } from "./lib/agent-policy.ts"

// ISOLATED world only. No window.postMessage/CustomEvent bridge into page scripts.
mountDomPageAgent({
  connect() {
    const port = chrome.runtime.connect({ name: PORT_NAME })
    port.onDisconnect.addListener(() => {
      try {
        void chrome.runtime.lastError
      } catch {
        /* Extension context was reloaded. */
      }
    })
    return port
  },
  autoConnectOrigins: extensionAgentPolicy.staticOrigins,
  policyOptions: extensionAgentPolicy.privacyPolicyOptions,
  editorIdentity: extensionAgentPolicy.editorIdentity,
  editorCommit: extensionAgentPolicy.editorCommit,
  isProtectedTarget: extensionAgentPolicy.isProtectedTarget,
})
