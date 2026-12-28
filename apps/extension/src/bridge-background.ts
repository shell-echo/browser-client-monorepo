import { browserOriginMatchPattern } from "@browser-client/browser-agent"
import { createBroker } from "@browser-client/extension-sdk/broker"
import { BridgeError, PORT_NAME } from "@browser-client/extension-sdk/protocol"
import { webMatches, webOrigins } from "./bridge-policy"
import { readWorkspaceName, validateWorkspaceName } from "./lib/settings"
import { createViewportCapture } from "./lib/viewport-capture"
import { createChromeEditorRuntime } from "@browser-client/extension-sdk/editor"
import { editorAdapters } from "./lib/editor-adapters.ts"

const profileScope = chrome.extension.inIncognitoContext ? "private" : "regular"
const grantKey = `bridge:grants:v1:${profileScope}`
const dynamicOriginsKey = `bridge:dynamic-origins:v1:${profileScope}`
const captureViewport = createViewportCapture()
const broker = createBroker({
  instance: chrome.runtime.id,
  editor: createChromeEditorRuntime(editorAdapters, chrome.scripting),
  policy: { extensionId: chrome.runtime.id, origins: webOrigins, incognito: chrome.extension.inIncognitoContext },
  loadGrants: async () => (await chrome.storage.session.get(grantKey))[grantKey],
  saveGrants: async (value) => {
    await chrome.storage.session.set({ [grantKey]: value })
  },
  clearGrants: async () => {
    await chrome.storage.session.remove(grantKey)
  },
  loadDynamicOrigins: async () => (await chrome.storage.local.get(dynamicOriginsKey))[dynamicOriginsKey],
  saveDynamicOrigins: async (origins) => {
    await chrome.storage.local.set({ [dynamicOriginsKey]: origins })
  },
  revokeOriginPermission: async (origin) => {
    const pattern = browserOriginMatchPattern(origin)
    if (webMatches.includes(pattern)) return
    const remaining = (await chrome.storage.local.get(dynamicOriginsKey))[dynamicOriginsKey]
    if (
      Array.isArray(remaining) &&
      remaining.some((item) => typeof item === "string" && browserOriginMatchPattern(item) === pattern)
    )
      return
    await chrome.permissions.remove({ origins: [pattern] })
  },
  listTabs: async () => {
    const tabs = await chrome.tabs.query({})
    return tabs
      .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === "number")
      .map((tab) => ({
        tabId: tab.id,
        url: tab.url,
        pendingUrl: tab.pendingUrl,
        title: tab.title,
        active: Boolean(tab.active),
        windowId: typeof tab.windowId === "number" && tab.windowId >= 0 ? tab.windowId : undefined,
      }))
  },
  focusTab: async (tabId) => {
    const tab = await chrome.tabs.update(tabId, { active: true })
    if (typeof tab?.windowId === "number" && tab.windowId >= 0) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
    }
  },
  openTab: async (url, active) => {
    const tab = await chrome.tabs.create({ url, active })
    if (typeof tab.id !== "number") throw new BridgeError("ACTION_FAILED", "Unable to open tab")
    return { tabId: tab.id }
  },
  workspace: readWorkspaceName,
  setWorkspace: async (value) => {
    await chrome.storage.local.set({ workspaceName: validateWorkspaceName(value) })
  },
  authorizeOrigin: async (origin) => {
    const url = new URL(origin)
    return chrome.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] })
  },
  capturePage: async (tabId, { signal, assertAuthorized }) => {
    const tab = await chrome.tabs.get(tabId)
    const assertVisible = async () => {
      const current = await chrome.tabs.query({ active: true, windowId: tab.windowId })
      if (current[0]?.id !== tabId) throw new BridgeError("TAB_NOT_ACTIVE", "The selected tab is no longer visible")
    }
    const frame = await captureViewport(async () => {
      await assertVisible()
      assertAuthorized()
      const frame = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 40 })
      await assertVisible()
      assertAuthorized()
      return frame
    }, signal)
    await assertVisible()
    assertAuthorized()
    return { ...frame, mimeType: "image/jpeg" as const }
  },
  navigatePage: async (tabId, url) => {
    await chrome.tabs.update(tabId, { url })
  },
  activeTab: async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    if (tab?.id === undefined) throw new Error("No selected tab")
    return tab.id
  },
  preparePage: async (tabId) => {
    const scripts = chrome.runtime.getManifest().content_scripts?.[0]?.js
    if (!scripts?.length) throw new Error("Content agent entry is missing")
    const result = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: scripts })
    const documentId = result[0]?.documentId
    if (!documentId) throw new Error("Document identity is unavailable")
    await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      func: async () => {
        // CRXJS's isolated loader can finish its module import asynchronously.
        const scope = globalThis as typeof globalThis & { __browserClientPageAgent?: { connect(): void } }
        for (let attempt = 0; attempt < 20; attempt++) {
          if (scope.__browserClientPageAgent) {
            scope.__browserClientPageAgent.connect()
            return
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        throw new Error("Page agent did not initialize")
      },
    })
    return documentId
  },
})

// Register synchronously; initialization promises must not delay MV3 listeners.
chrome.runtime.onConnect.addListener((port) => broker.attach(port, port.sender, false, port.name))
chrome.runtime.onConnectExternal.addListener((port) => broker.attach(port, port.sender, true, port.name))
const report = (error: unknown) => console.error("Bridge state update failed", error instanceof Error ? error.name : "Error")
chrome.tabs.onRemoved.addListener((tabId) => {
  void broker.invalidateTab(tabId).catch(report)
})
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" || change.url) void broker.invalidateTab(tabId).catch(report)
})
chrome.permissions.onRemoved.addListener((permissions) => {
  if (!permissions?.origins?.length) {
    void broker.revokeAll().catch(report)
    return
  }
  void broker.revokeOriginPatterns(permissions.origins).catch(report)
})
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.hasOwn(changes, "workspaceName")) broker.workspaceChanged()
})
// Expose only a typed channel name to the content entry; no public raw API proxy.
export { PORT_NAME }
