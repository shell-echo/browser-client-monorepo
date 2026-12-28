import { mountDomPageAgent } from "@browser-client/extension-sdk/dom-agent"
import { PORT_NAME } from "@browser-client/extension-sdk/protocol"
import { webOrigins } from "./bridge-policy.ts"
import { editorCommit, editorIdentity, isRegisteredEditorTarget } from "./lib/editor-adapters.ts"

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
  autoConnectOrigins: webOrigins,
  editorIdentity,
  editorCommit,
  // Registered editors require explicit editor.* grants rather than general page reads, screenshots, snapshots, or waits.
  isProtectedTarget: (element) => element instanceof Element && isRegisteredEditorTarget(element),
})
