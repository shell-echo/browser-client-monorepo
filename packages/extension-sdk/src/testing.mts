import { attachPageAgent } from "./agent.mts"
import type { PageAgentHandlers } from "./agent.mts"
import { createBroker } from "./broker.mts"
import type { BrokerOptions, Sender } from "./broker.mts"
import { createClient } from "./client.mts"
import type { BridgeClient } from "./client.mts"
import { createEditorPageHandlers, createEditorRuntime } from "./editor.mts"
import type { EditorAdapterRegistration } from "./editor.mts"
import { decodeEditorIdentity } from "./protocol.mts"
import type { Capability, Port } from "./protocol.mts"

export interface MemoryPortPair {
  client: Port
  server: Port
  delivered: [number, number]
  stopped(): boolean
}

export function createMemoryPortPair(): MemoryPortPair {
  let stopped = false
  const messages = [new Set<(value: unknown) => void>(), new Set<(value: unknown) => void>()]
  const disconnects = [new Set<() => void>(), new Set<() => void>()]
  const delivered: [number, number] = [0, 0]
  const ports: Port[] = [0, 1].map((index) => ({
    postMessage(value) {
      if (stopped) throw new Error("Port disconnected")
      const wire = JSON.parse(JSON.stringify(value))
      queueMicrotask(() => {
        if (!stopped) {
          delivered[index]++
          for (const listener of messages[1 - index]) listener(wire)
        }
      })
    },
    disconnect() {
      if (!stopped) {
        stopped = true
        queueMicrotask(() => {
          for (const group of disconnects) for (const listener of [...group]) listener()
        })
      }
    },
    onMessage: {
      addListener: (fn) => {
        messages[index].add(fn)
      },
      removeListener: (fn) => {
        messages[index].delete(fn)
      },
    },
    onDisconnect: {
      addListener: (fn) => {
        disconnects[index].add(fn)
      },
      removeListener: (fn) => {
        disconnects[index].delete(fn)
      },
    },
  }))
  return { client: ports[0], server: ports[1], delivered, stopped: () => stopped }
}

export interface MemoryBridgeHarnessOptions {
  extensionId?: string
  origin?: string
  tabId?: number
  documentId?: string
  workspaceName?: string
  timeoutMs?: number
  brokerOverrides?: Partial<BrokerOptions>
}

export function createMemoryBridgeHarness(options: MemoryBridgeHarnessOptions = {}) {
  const extensionId = options.extensionId ?? "a".repeat(32)
  const origin = options.origin ?? "http://127.0.0.1:3000"
  const tabId = options.tabId ?? 7
  const documentId = options.documentId ?? "document-one"
  const webSender: Sender = {
    url: `${origin}/`,
    origin,
    documentId,
    documentLifecycle: "active",
    frameId: 0,
    tab: { id: tabId, incognito: false },
  }
  const uiSender: Sender = {
    id: extensionId,
    url: `chrome-extension://${extensionId}/options.html`,
  }
  let storedGrants: unknown
  let workspaceName = options.workspaceName ?? "Workspace"
  const brokerOptions: BrokerOptions = {
    instance: extensionId,
    policy: { extensionId, origins: [origin], incognito: false },
    loadGrants: async () => structuredClone(storedGrants),
    saveGrants: async (value) => {
      storedGrants = structuredClone(value)
    },
    workspace: async () => workspaceName,
    setWorkspace: async (value) => {
      workspaceName = value
    },
    activeTab: async () => tabId,
    authorizeOrigin: async () => true,
    preparePage: async () => documentId,
    ...options.brokerOverrides,
  }
  const broker = createBroker(brokerOptions)
  const clients: BridgeClient[] = []
  const disposers: Array<() => void> = []

  function client(sender: Sender = webSender, external = true): BridgeClient {
    const sdk = createClient({
      connect: () => {
        const pair = createMemoryPortPair()
        broker.attach(pair.server, sender, external)
        return pair.client
      },
      timeoutMs: options.timeoutMs ?? 1000,
    })
    clients.push(sdk)
    return sdk
  }

  const admin = client(uiSender, false)

  async function approve(sdk: BridgeClient, requested: Capability[] = ["workspace.read", "page.read"]) {
    const request = await sdk.request("access.request", { capabilities: requested })
    if (request.status === "granted") return request
    await admin.request("access.decide", { id: request.id, allow: true })
    return request
  }

  function attachAgent(handlers: PageAgentHandlers, sender: Sender = webSender) {
    const pair = createMemoryPortPair()
    broker.attach(pair.server, { ...sender, id: extensionId }, false)
    const dispose = attachPageAgent(pair.client, handlers)
    disposers.push(dispose)
    return { pair, dispose }
  }

  function close() {
    for (const dispose of disposers.splice(0)) dispose()
    for (const sdk of clients.splice(0)) sdk.close()
    broker.close()
  }

  return {
    extensionId,
    origin,
    webSender,
    uiSender,
    broker,
    admin,
    client,
    approve,
    attachAgent,
    close,
  }
}

export function verifyEditorAdapterCompliance(adapter: EditorAdapterRegistration) {
  const handlers = createEditorPageHandlers([adapter])
  const runtime = createEditorRuntime([adapter], async () => ({}))
  const identity = handlers.editorIdentity()
  if (identity !== null) decodeEditorIdentity(identity)
  if (adapter.isTarget !== undefined) {
    const rawTargetCheck: unknown = adapter.isTarget(null)
    if (typeof rawTargetCheck !== "boolean") throw new Error("Editor adapter isTarget must return a boolean")
  }
  return {
    descriptor: runtime.descriptors[0],
    writable: adapter.descriptor.capabilities.some(
      (capability) => capability === "editor.content.insert" || capability === "editor.content.replace",
    ),
    identity,
  }
}
