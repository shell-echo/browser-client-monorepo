import { editorJsonMatches, editorLimits } from "@browser-client/browser-agent"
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
        const peerDisconnects = disconnects[1 - index]
        queueMicrotask(() => {
          for (const listener of [...peerDisconnects]) listener()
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

function compileSelfContainedMainWorld(fn: (...args: never[]) => unknown) {
  const source = Function.prototype.toString.call(fn).trim()
  if (source.includes("[native code]"))
    throw new Error("Editor adapter mainWorld function must be serializable (cannot be bound or native)")
  let expression: string
  if (
    /^async\s+function\b/.test(source) ||
    /^function\b/.test(source) ||
    /^async\s*\(/.test(source) ||
    /^\(/.test(source) ||
    /^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(source)
  ) {
    expression = `(${source})`
  } else if (/^async\s+[A-Za-z_$][\w$]*\s*\(/.test(source)) {
    expression = `(async function ${source.slice("async".length).trimStart()})`
  } else if (/^[A-Za-z_$][\w$]*\s*\(/.test(source)) {
    expression = `(function ${source})`
  } else {
    throw new Error("Editor adapter mainWorld function must be serializable (unsupported function form)")
  }
  const browserGlobals = [
    "window",
    "self",
    "document",
    "location",
    "navigator",
    "Element",
    "HTMLElement",
    "HTMLTextAreaElement",
    "HTMLInputElement",
    "Node",
    "Document",
    "Selection",
    "Range",
    "MutationObserver",
    "Event",
    "CustomEvent",
    "InputEvent",
  ] as const
  try {
    const factory = new Function(...browserGlobals, `"use strict"; return ${expression};`)
    return factory as (...args: unknown[]) => (operation: unknown, limits: typeof editorLimits) => unknown
  } catch (error) {
    throw new Error("Editor adapter mainWorld function must be serializable (syntax error after serialization)", {
      cause: error,
    })
  }
}

function prepareComplianceCheck(adapter: EditorAdapterRegistration) {
  const handlers = createEditorPageHandlers([adapter])
  const runtime = createEditorRuntime([adapter], async () => ({}))
  const mainWorldFactory = compileSelfContainedMainWorld(adapter.mainWorld as (...args: never[]) => unknown)
  const rawIdentity: unknown = adapter.identity()
  const identity = decodeEditorIdentity(rawIdentity)
  if (identity !== null && (identity.id !== adapter.descriptor.id || identity.version !== adapter.descriptor.version))
    throw new Error("Editor adapter identity does not match its descriptor id and version")
  const registeredRawIdentity: unknown = handlers.editorIdentity()
  const registeredIdentity = decodeEditorIdentity(registeredRawIdentity)
  const locOrigin = (globalThis as { location?: { origin?: unknown } }).location?.origin
  const originMatches =
    typeof locOrigin !== "string" || !/^https?:\/\//.test(locOrigin) || adapter.descriptor.origins.includes(locOrigin)
  if (originMatches) {
    if (identity === null ? registeredIdentity !== null : registeredIdentity === null)
      throw new Error("Registered editor page handler failed to resolve adapter identity")
    if (
      identity &&
      registeredIdentity &&
      (registeredIdentity.id !== identity.id ||
        registeredIdentity.version !== identity.version ||
        registeredIdentity.instance !== identity.instance)
    )
      throw new Error("Registered editor page handler identity did not match adapter identity")
  }
  if (adapter.isTarget !== undefined) {
    const rawTargetCheck: unknown = adapter.isTarget(null)
    if (typeof rawTargetCheck !== "boolean") throw new Error("Editor adapter isTarget must return a boolean")
    if (rawTargetCheck !== false) throw new Error("Editor adapter isTarget(null) must return false")
  }
  if (handlers.isRegisteredEditorTarget(null) !== false)
    throw new Error("Registered editor page handler isRegisteredEditorTarget(null) must return false")
  const sampleReference = {
    adapterId: adapter.descriptor.id,
    adapterVersion: adapter.descriptor.version,
    tabId: 1,
    documentId: "document-compliance-check",
    origin: adapter.descriptor.origins[0],
    instanceId: "instance_compliance",
  }
  // Smoke-test the serialized mainWorld function against a fresh function scope with stubbed browser globals
  // so captured outer closures or hoisted bundler helpers fail fast. Intended for trusted adapter tests (not an untrusted sandbox).
  const fakeWindow = {}
  const fakeDoc = {
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  const fakeLocation = { origin: sampleReference.origin, pathname: "/", href: `${sampleReference.origin}/` }
  class StubNode {}
  class StubElement extends StubNode {}
  class StubHTMLElement extends StubElement {}
  class StubHTMLTextAreaElement extends StubHTMLElement {}
  class StubHTMLInputElement extends StubHTMLElement {}
  const isolatedMainWorld = mainWorldFactory(
    fakeWindow,
    fakeWindow,
    fakeDoc,
    fakeLocation,
    {},
    StubElement,
    StubHTMLElement,
    StubHTMLTextAreaElement,
    StubHTMLInputElement,
    StubNode,
    class StubDocument {},
    class StubSelection {},
    class StubRange {},
    class StubMutationObserver {},
    class StubEvent {},
    class StubCustomEvent {},
    class StubInputEvent {},
  )
  for (const method of adapter.mainWorldMethods) {
    const sampleOperation = {
      method: method.name,
      reference: sampleReference,
      expiresAt: Date.now() + 60_000,
      salt: "compliance-salt",
    }
    if (!editorJsonMatches(method.inputSchema, sampleOperation))
      throw new Error(`Editor adapter inputSchema for ${method.name} rejects a valid EditorOperation`)
  }
  const probeOperation = {
    method: "editor.state.read",
    reference: sampleReference,
    expiresAt: Date.now() + 60_000,
    salt: "compliance-salt",
  }
  const summary = {
    descriptor: runtime.descriptors[0],
    writable: adapter.descriptor.capabilities.some(
      (capability) => capability === "editor.content.insert" || capability === "editor.content.replace",
    ),
    identity,
  }
  return { isolatedMainWorld, probeOperation, summary }
}

/**
 * Synchronous adapter compliance check. For adapters whose `mainWorld` function is `async`,
 * use `verifyEditorAdapterComplianceAsync` so rejected `ReferenceError`s from outer closures are awaited and reported.
 */
export function verifyEditorAdapterCompliance(adapter: EditorAdapterRegistration) {
  const { isolatedMainWorld, probeOperation, summary } = prepareComplianceCheck(adapter)
  try {
    const probe = isolatedMainWorld(probeOperation, editorLimits)
    if (probe && typeof (probe as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(probe).catch(() => undefined)
    }
  } catch (error) {
    if (error instanceof ReferenceError) {
      throw new Error(`Editor adapter mainWorld function must be self-contained without outer closures (${error.message})`, {
        cause: error,
      })
    }
  }
  return summary
}

/**
 * Asynchronous adapter compliance check that also awaits async `mainWorld` probes so outer-closure
 * `ReferenceError` rejections fail fast with a clear compliance error.
 */
export async function verifyEditorAdapterComplianceAsync(adapter: EditorAdapterRegistration) {
  const { isolatedMainWorld, probeOperation, summary } = prepareComplianceCheck(adapter)
  try {
    await isolatedMainWorld(probeOperation, editorLimits)
  } catch (error) {
    if (error instanceof ReferenceError) {
      throw new Error(`Editor adapter mainWorld function must be self-contained without outer closures (${error.message})`, {
        cause: error,
      })
    }
  }
  return summary
}
