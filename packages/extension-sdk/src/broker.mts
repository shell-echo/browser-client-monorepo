import { editorCapabilities, editorLimits, validEditorDescriptor } from "@browser-client/browser-agent"
import type { EditorReference, EditorWriteApproval, EditorWriteInput } from "@browser-client/browser-agent"
import {
  boundedJson,
  BridgeError,
  capabilities,
  decodeActionResult,
  decodeEditorIdentity,
  decodeEditorCommit,
  validEditorCommitSnapshot,
  validEditorWriteRange,
  decodeEditorResult,
  editorMethod,
  editorWriteMethod,
  decodeIncoming,
  decodeObservation,
  decodePage,
  fail,
  identifier,
  PORT_NAME,
  record,
  VERSION,
  MAX_SCREENSHOT_CHARS,
} from "./protocol.mts"
import type {
  AccessRequest,
  Capability,
  EditorMethod,
  EditorCommitOperation,
  EditorOperation,
  EditorRuntime,
  Incoming,
  Json,
  PageAction,
  Port,
  Request,
  Topic,
} from "./protocol.mts"

export interface Sender {
  id?: string
  url?: string
  origin?: string
  documentId?: string
  documentLifecycle?: string
  frameId?: number
  tab?: { id?: number; incognito?: boolean }
}
export interface Identity {
  kind: "ui" | "web" | "agent"
  key: string
  origin: string
  tabId: number
  documentId: string
}
export interface Policy {
  extensionId: string
  origins: string[]
  incognito: boolean
}
export function identify(sender: Sender | undefined, external: boolean, policy: Policy): Identity {
  if (!sender?.url || (sender.documentLifecycle && sender.documentLifecycle !== "active"))
    fail("FORBIDDEN", "Inactive or missing document identity")
  const url = new URL(sender.url)
  if (
    !external &&
    sender.id === policy.extensionId &&
    url.protocol === "chrome-extension:" &&
    url.hostname === policy.extensionId &&
    ["/index.html", "/options.html", "/sidepanel.html"].includes(url.pathname)
  ) {
    return {
      kind: "ui",
      key: `ui:${url.pathname}`,
      origin: `chrome-extension://${policy.extensionId}`,
      tabId: -1,
      documentId: "",
    }
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    sender.origin !== url.origin ||
    sender.frameId !== 0 ||
    !Number.isSafeInteger(sender.tab?.id) ||
    Number(sender.tab?.id) < 0 ||
    !sender.documentId ||
    sender.documentId.length > 128 ||
    Boolean(sender.tab?.incognito) !== policy.incognito
  )
    fail("FORBIDDEN", "Only an active top-level document may connect")
  if (external ? Boolean(sender.id) || !policy.origins.includes(url.origin) : sender.id !== policy.extensionId)
    fail("FORBIDDEN", "Origin is not allowed")
  const kind = external ? "web" : "agent"
  return {
    kind,
    key: `${kind}:${url.origin}:${sender.tab!.id}:${sender.documentId}`,
    origin: url.origin,
    tabId: sender.tab!.id!,
    documentId: sender.documentId,
  }
}
interface Grant extends AccessRequest {
  key: string
}
interface Session {
  port: Port
  editorInstance: string
  editorSalt: string
  identity: Identity
  topics: Set<Topic>
  pending: Map<string, AbortController>
  seen: Map<string, number>
  tokens: number
  tokenAt: number
  dirty: Set<Topic>
  flushing: boolean
  timer?: ReturnType<typeof setTimeout>
  dispose: () => void
}
export interface BrokerOptions {
  instance: string
  editor?: EditorRuntime
  policy: Policy
  loadGrants(): Promise<unknown>
  saveGrants(value: unknown): Promise<void>
  workspace(): Promise<string>
  setWorkspace(name: string): Promise<void>
  activeTab(): Promise<number>
  preparePage(tabId: number): Promise<string>
  authorizeOrigin(origin: string): Promise<boolean>
  capturePage?(
    tabId: number,
    context: { signal: AbortSignal; assertAuthorized(): void },
  ): Promise<{ dataUrl: string; mimeType: "image/jpeg" | "image/png"; width?: number; height?: number }>
  navigatePage?(tabId: number, url: string): Promise<void>
}
export function createBroker(options: BrokerOptions) {
  const epoch = crypto.randomUUID()
  const sessions = new Set<Session>()
  const approvals = new Map<string, { request: AccessRequest; session: Session }>()
  const agents = new Map<string, Session>()
  const agentCalls = new Map<string, { session: Session; resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  const actionTails = new Map<string, Promise<void>>()
  const buckets = new Map<string, { tokens: number; at: number }>()
  let grants: Grant[] = []
  const editorApprovals = new Map<
    string,
    {
      summary: EditorWriteApproval
      fullText: string
      session: Session
      agent: Session
      grant: Grant
      finish(error?: BridgeError): void
    }
  >()
  const editorCalls = new Map<string, symbol>()
  const unknownEditors = new Map<string, number>()
  let editorSeq = 0
  const contentBuckets = new WeakMap<Session, { tokens: number; at: number }>()
  const descriptors = options.editor?.descriptors ?? []
  if (!descriptors.every(validEditorDescriptor) || new Set(descriptors.map((item) => item.id)).size !== descriptors.length)
    throw new Error("Invalid editor adapter registry")
  let revision = 0
  let grantRevision = 0
  let revokeEpoch = 0
  let globalTokens = 120
  let globalAt = Date.now()
  let uiGlobalTokens = 120
  let uiGlobalAt = Date.now()
  let writes: Promise<unknown> = Promise.resolve()
  const invalidatedTabs = new Set<number>()
  let invalidation: Promise<void> | undefined
  let closed = false
  let revokedDuringLoad = false
  const ready = options.loadGrants().then((value) => {
    if (
      !revokedDuringLoad &&
      boundedJson(value) &&
      record(value) &&
      value.version === 1 &&
      Array.isArray(value.grants) &&
      value.grants.length <= 64
    ) {
      grants = value.grants.filter(
        (g): g is Grant =>
          record(g) &&
          identifier(g.id) &&
          typeof g.key === "string" &&
          g.key.length < 512 &&
          typeof g.origin === "string" &&
          options.policy.origins.includes(g.origin) &&
          Number.isSafeInteger(g.tabId) &&
          Number(g.tabId) >= 0 &&
          typeof g.documentId === "string" &&
          g.documentId.length > 0 &&
          g.documentId.length <= 128 &&
          Array.isArray(g.capabilities) &&
          g.capabilities.length > 0 &&
          new Set(g.capabilities).size === g.capabilities.length &&
          g.capabilities.every((c) => capabilities.includes(c as Capability)) &&
          typeof g.expiresAt === "number" &&
          g.expiresAt > Date.now() &&
          g.expiresAt <= Date.now() + 3_600_000 &&
          (g.editor === undefined ||
            descriptors.some(
              (item) =>
                record(g.editor) &&
                g.editor.id === item.id &&
                g.editor.version === item.version &&
                item.origins.includes(g.origin as string),
            )) &&
          (!g.capabilities.some(editorMethod) || g.editor !== undefined) &&
          g.key === `web:${g.origin}:${g.tabId}:${g.documentId}`,
      )
    }
  })
  // Keep a rejected initialization observable to each request without an unhandled rejection.
  void ready.catch(() => undefined)
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = writes.then(action)
    writes = result.catch(() => undefined)
    return result
  }
  function persist(receipts = grants) {
    const value = { version: 1, grants: receipts }
    if (!boundedJson(value)) fail("BUSY", "Stored authorization capacity exceeded")
    return options.saveGrants(value)
  }
  function activeGrant(session: Session, capability: Capability, editor?: AccessRequest["editor"]): Grant | undefined {
    if (session.identity.kind === "ui" || invalidatedTabs.has(session.identity.tabId)) return undefined
    return grants.find(
      (grant) =>
        grant.key === session.identity.key &&
        grant.expiresAt > Date.now() &&
        grant.capabilities.includes(capability) &&
        (!editor || (grant.editor?.id === editor.id && grant.editor.version === editor.version)),
    )
  }
  function granted(session: Session, capability: Capability, editor?: AccessRequest["editor"]) {
    return session.identity.kind === "ui" || activeGrant(session, capability, editor) !== undefined
  }
  function requireUI(session: Session) {
    if (session.identity.kind !== "ui") fail("FORBIDDEN", "Open the extension to manage access")
  }
  function requireCapability(session: Session, capability: Capability) {
    if (!granted(session, capability)) fail("NOT_AUTHORIZED", "Approve this capability in the extension first")
  }
  function requireGrant(session: Session, capability: Capability, expected?: Grant): Grant | undefined {
    if (!sessions.has(session)) fail("CANCELLED", "Request cancelled")
    if (session.identity.kind === "ui") return undefined
    const current = activeGrant(session, capability)
    if (!current || (expected !== undefined && current !== expected))
      fail("NOT_AUTHORIZED", "Approve this capability in the extension first")
    return current
  }
  function send(session: Session, value: unknown) {
    if (!sessions.has(session)) return
    if (!boundedJson(value)) {
      session.dispose()
      return
    }
    try {
      session.port.postMessage(value)
    } catch {
      session.dispose()
    }
  }
  function error(session: Session, id: string, reason: unknown) {
    send(session, {
      v: VERSION,
      kind: "error",
      id,
      code: reason instanceof BridgeError ? reason.code : "INTERNAL",
      message: reason instanceof BridgeError ? reason.message : "Extension request failed",
    })
  }
  function accessSnapshot(session: Session): Json {
    if (session.identity.kind === "ui")
      return {
        pending: [...approvals.values()].filter((a) => a.request.expiresAt > Date.now()).length,
        grants: grants.filter((g) => g.expiresAt > Date.now()).length,
        grantRevision,
      }
    return { capabilities: capabilities.filter((c) => granted(session, c)) }
  }
  async function snapshot(session: Session, name: Topic): Promise<Json> {
    await ready
    if (session.identity.kind === "web" && !(await options.authorizeOrigin(session.identity.origin))) {
      if (name === "access") return { capabilities: [] }
      fail("FORBIDDEN", "Browser website access is unavailable")
    }
    if (name === "access") return accessSnapshot(session)
    requireCapability(session, "workspace.read")
    const nameValue = await options.workspace()
    requireCapability(session, "workspace.read")
    return { name: nameValue }
  }
  function queue(session: Session, name: Topic) {
    session.dirty.add(name)
    if (session.timer || session.flushing || !sessions.has(session)) return
    session.timer = setTimeout(() => {
      session.timer = undefined
      const dirty = [...session.dirty]
      session.dirty.clear()
      session.flushing = true
      void (async () => {
        for (const item of dirty) {
          if (!session.topics.has(item) || !sessions.has(session)) continue
          if (item === "workspace" && !granted(session, "workspace.read")) continue
          const currentRevision = revision
          try {
            const value = await snapshot(session, item)
            if (session.topics.has(item) && (item !== "workspace" || granted(session, "workspace.read")))
              send(session, { v: VERSION, kind: "event", topic: item, epoch, revision: currentRevision, value })
          } catch {
            // Do not silently drop "access" subscriptions; disconnect so the client reconnects and resynchronizes.
            if (item !== "workspace") session.dispose()
          }
        }
      })().finally(() => {
        session.flushing = false
        if (session.dirty.size && sessions.has(session)) queue(session, [...session.dirty][0])
      })
    }, 100)
  }
  function changed(name: Topic) {
    revision++
    for (const session of sessions) {
      if (session.topics.has(name)) queue(session, name)
      if (name === "access" && session.topics.has("workspace") && granted(session, "workspace.read"))
        queue(session, "workspace")
    }
  }
  function cleanupApprovals() {
    for (const [id, entry] of approvals)
      if (entry.request.expiresAt <= Date.now() || !sessions.has(entry.session)) approvals.delete(id)
  }
  function agentKey(tabId: number, documentId: string) {
    return `${tabId}:${documentId}`
  }
  async function pageTarget(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    let tabId = session.identity.tabId
    let documentId = session.identity.documentId
    if (session.identity.kind === "ui") {
      tabId = await options.activeTab()
      if (params.tabId !== undefined && params.tabId !== tabId)
        fail("FORBIDDEN", "Only the selected active tab may be controlled")
      documentId = await options.preparePage(tabId)
    } else if (params.tabId !== undefined) fail("FORBIDDEN", "Web access is limited to its own document")
    if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
    if (session.identity.kind === "web" && !agents.has(agentKey(tabId, documentId))) {
      const prepared = await options.preparePage(tabId)
      if (prepared !== documentId) fail("FORBIDDEN", "The approved page has navigated")
    }
    for (let attempt = 0; attempt < 40 && !agents.has(agentKey(tabId, documentId)); attempt++) {
      if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    const agent = agents.get(agentKey(tabId, documentId))
    if (!agent || agentCalls.size >= 32)
      fail("PAGE_UNAVAILABLE", "Page agent is unavailable; select a permitted page and try again")
    if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
    if (session.identity.kind === "web" && agent.identity.origin !== session.identity.origin)
      fail("FORBIDDEN", "Page origin changed")
    return { tabId, documentId, agent }
  }
  async function requestAgent<T>(
    agent: Session,
    message:
      | { v: 1; kind: "agent.read" | "agent.observe" | "agent.editor.identity"; id: string }
      | { v: 1; kind: "agent.action"; id: string; action: PageAction }
      | { v: 1; kind: "agent.editor.commit"; id: string; operation: EditorCommitOperation },
    decode: (value: unknown) => T,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) fail("CANCELLED", "Request cancelled")
    const id = message.id
    const result = await new Promise<unknown>((resolve, reject) => {
      const finish = (value?: unknown, reason?: Error) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", cancel)
        agentCalls.delete(id)
        if (reason) reject(reason)
        else resolve(value)
      }
      const cancel = () => {
        send(agent, { v: VERSION, kind: "agent.cancel", id })
        finish(undefined, new BridgeError("CANCELLED", "Request cancelled"))
      }
      const timer = setTimeout(() => finish(undefined, new BridgeError("TIMEOUT", "Page agent did not respond")), 4_000)
      agentCalls.set(id, { session: agent, resolve: (value) => finish(value), reject: (reason) => finish(undefined, reason) })
      signal.addEventListener("abort", cancel, { once: true })
      send(agent, message)
    })
    return decode(result)
  }
  async function pageRead(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    requireCapability(session, "page.read")
    const { agent } = await pageTarget(session, params, signal)
    const result = await requestAgent(agent, { v: VERSION, kind: "agent.read", id: crypto.randomUUID() }, decodePage, signal)
    if (new URL(result.url).origin !== agent.identity.origin) fail("FORBIDDEN", "Page identity changed")
    requireCapability(session, "page.read")
    return result
  }
  async function pageObserve(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    requireCapability(session, "page.observe")
    const { tabId, agent } = await pageTarget(session, params, signal)
    const assertAuthorized = () => {
      if (signal.aborted) fail("CANCELLED", "Observation cancelled")
      if (!sessions.has(session)) fail("DISCONNECTED", "The requesting document disconnected")
      requireCapability(session, "page.observe")
      if (agents.get(agentKey(tabId, agent.identity.documentId)) !== agent)
        fail("FORBIDDEN", "The approved page navigated during observation")
    }
    const observation = await requestAgent(
      agent,
      { v: VERSION, kind: "agent.observe", id: crypto.randomUUID() },
      decodeObservation,
      signal,
    )
    if (new URL(observation.page.url).origin !== agent.identity.origin) fail("FORBIDDEN", "Page identity changed")
    assertAuthorized()
    if (params.includeScreenshot === false) return observation
    if (observation.sensitiveFields) return { ...observation, screenshotSuppressedReason: "sensitive-fields" as const }
    if (!options.capturePage) return { ...observation, screenshotSuppressedReason: "unavailable" as const }
    const beforeCapture = await requestAgent(
      agent,
      { v: VERSION, kind: "agent.observe", id: crypto.randomUUID() },
      decodeObservation,
      signal,
    )
    assertAuthorized()
    if (beforeCapture.sensitiveFields) return { ...beforeCapture, screenshotSuppressedReason: "sensitive-fields" as const }
    if (agents.get(agentKey(tabId, agent.identity.documentId)) !== agent)
      fail("FORBIDDEN", "The approved page navigated during observation")
    let latestObservation = beforeCapture
    try {
      const screenshot = await options.capturePage(tabId, { signal, assertAuthorized })
      assertAuthorized()
      if (agents.get(agentKey(tabId, agent.identity.documentId)) !== agent)
        fail("FORBIDDEN", "The approved page navigated during screenshot capture")
      if (screenshot.dataUrl.length > MAX_SCREENSHOT_CHARS)
        throw new BridgeError("PAYLOAD_TOO_LARGE", "Viewport image exceeds bridge limits")
      const afterCapture = await requestAgent(
        agent,
        { v: VERSION, kind: "agent.observe", id: crypto.randomUUID() },
        decodeObservation,
        signal,
      )
      latestObservation = afterCapture
      assertAuthorized()
      if (afterCapture.sensitiveFields) return { ...afterCapture, screenshotSuppressedReason: "sensitive-fields" as const }
      if (new URL(afterCapture.page.url).origin !== agent.identity.origin)
        fail("FORBIDDEN", "Page identity changed during screenshot capture")
      for (const key of ["width", "height", "scrollX", "scrollY", "devicePixelRatio"] as const)
        if (beforeCapture.viewport[key] !== afterCapture.viewport[key])
          fail("PAGE_CHANGED", "The viewport changed during screenshot capture; observe again")
      if ((screenshot.width === undefined) !== (screenshot.height === undefined))
        fail("PROTOCOL", "Screenshot dimensions must be provided together")
      const observed = decodeObservation({
        ...afterCapture,
        screenshot: {
          ...screenshot,
          width: screenshot.width ?? Math.round(afterCapture.viewport.width * afterCapture.viewport.devicePixelRatio),
          height: screenshot.height ?? Math.round(afterCapture.viewport.height * afterCapture.viewport.devicePixelRatio),
          pixelRatio:
            screenshot.width === undefined
              ? afterCapture.viewport.devicePixelRatio
              : screenshot.width / afterCapture.viewport.width,
        },
      })
      // Ensure the full response envelope (with worst-case 80-char request id) stays within MAX_BYTES.
      if (!boundedJson({ v: VERSION, kind: "result", id: "x".repeat(80), value: observed }))
        throw new BridgeError("PAYLOAD_TOO_LARGE", "Viewport observation exceeds bridge limits")
      return observed
    } catch (reason) {
      assertAuthorized()
      if (reason instanceof BridgeError && reason.code === "PAYLOAD_TOO_LARGE")
        return { ...latestObservation, screenshotSuppressedReason: "too-large" as const }
      if (reason instanceof BridgeError) throw reason
      return { ...observation, screenshotSuppressedReason: "unavailable" as const }
    }
  }
  async function pageAction(
    session: Session,
    capability: Capability,
    action: PageAction,
    signal: AbortSignal,
    expectedGrant?: Grant,
  ) {
    const grant = requireGrant(session, capability, expectedGrant)
    const selectedTab = session.identity.kind === "ui" ? await options.activeTab() : undefined
    const key = selectedTab !== undefined ? `tab:${selectedTab}` : agentKey(session.identity.tabId, session.identity.documentId)
    const previous = actionTails.get(key) ?? Promise.resolve()
    let release!: () => void
    const turn = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => turn)
    actionTails.set(key, tail)
    try {
      await previous
      if (signal.aborted) fail("CANCELLED", "Request cancelled")
      requireGrant(session, capability, grant)
      const { agent } = await pageTarget(session, selectedTab === undefined ? {} : { tabId: selectedTab }, signal)
      if (signal.aborted) fail("CANCELLED", "Request cancelled")
      requireGrant(session, capability, grant)
      const result = await requestAgent(
        agent,
        { v: VERSION, kind: "agent.action", id: crypto.randomUUID(), action },
        decodeActionResult,
        signal,
      )
      requireGrant(session, capability, grant)
      return result
    } finally {
      release()
      if (actionTails.get(key) === tail) actionTails.delete(key)
    }
  }
  async function pageNavigate(session: Session, params: Record<string, unknown>, signal: AbortSignal, expectedGrant?: Grant) {
    const grant = requireGrant(session, "page.navigate", expectedGrant)
    if (params.confirm !== true) fail("CONFIRMATION_REQUIRED", "Navigation requires explicit confirmation")
    const target = new URL(String(params.url))
    if (session.identity.kind === "web" && target.origin !== session.identity.origin)
      fail("FORBIDDEN", "Web navigation is limited to the approved origin")
    if (!(await options.authorizeOrigin(target.origin))) fail("FORBIDDEN", "Navigation origin is not permitted")
    requireGrant(session, "page.navigate", grant)
    if (!options.navigatePage) fail("UNSUPPORTED", "Navigation is unavailable in this extension build")
    const { tabId } = await pageTarget(session, {}, signal)
    if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
    requireGrant(session, "page.navigate", grant)
    await options.navigatePage(tabId, target.href)
    return { accepted: true as const, action: "navigate" as const, url: target.href }
  }
  async function editorTarget(session: Session, signal: AbortSignal) {
    if (session.identity.kind !== "web" || !options.editor)
      fail("ADAPTER_NOT_FOUND", "No editor adapter is available for this connection")
    if (!descriptors.some((item) => item.origins.includes(session.identity.origin)))
      fail("ADAPTER_NOT_FOUND", "No editor adapter is registered for this origin")
    const { tabId, documentId, agent } = await pageTarget(session, {}, signal)
    const identity = await requestAgent(
      agent,
      { v: VERSION, kind: "agent.editor.identity", id: crypto.randomUUID() },
      decodeEditorIdentity,
      signal,
    )
    const descriptor = descriptors.find((item) => item.id === identity?.id && item.origins.includes(session.identity.origin))
    if (!descriptor) fail("ADAPTER_NOT_FOUND", "This document has no registered editor")
    if (descriptor.version !== identity?.version)
      fail("ADAPTER_VERSION_UNSUPPORTED", "This editor adapter version is unavailable")
    return {
      agent,
      descriptor,
      reference: {
        adapterId: descriptor.id,
        adapterVersion: descriptor.version,
        tabId,
        documentId,
        origin: session.identity.origin,
        instanceId: `${agent.editorInstance}_${identity.instance}`,
      },
    }
  }

  function sameReference(left: EditorReference, right: EditorReference) {
    return (
      left.adapterId === right.adapterId &&
      left.adapterVersion === right.adapterVersion &&
      left.tabId === right.tabId &&
      left.documentId === right.documentId &&
      left.origin === right.origin &&
      left.instanceId === right.instanceId
    )
  }

  async function editorGuard(session: Session, agent: Session, grant: Grant, signal: AbortSignal) {
    if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Editor request expired or was cancelled")
    if (agents.get(agentKey(agent.identity.tabId, agent.identity.documentId)) !== agent)
      fail("DOCUMENT_CHANGED", "The editor document is no longer connected")
    if (!(await options.authorizeOrigin(session.identity.origin))) fail("NOT_AUTHORIZED", "Browser website access was revoked")
    if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Editor request expired or was cancelled")
    if (agents.get(agentKey(agent.identity.tabId, agent.identity.documentId)) !== agent)
      fail("DOCUMENT_CHANGED", "The editor document is no longer connected")
    if (invalidatedTabs.has(agent.identity.tabId) || !grants.includes(grant) || grant.expiresAt <= Date.now())
      fail("NOT_AUTHORIZED", "Editor approval expired or was replaced")
  }

  function confirmEditorWrite(
    session: Session,
    agent: Session,
    operation: EditorCommitOperation["write"],
    reference: EditorReference,
    range: { start: number; end: number },
    grant: Grant,
    deadline: number,
    signal: AbortSignal,
  ) {
    if (signal.aborted || Date.now() >= deadline) fail("CANCELLED", "Editor confirmation expired")
    if (editorApprovals.size >= 8) fail("BUSY", "Too many editor writes are awaiting approval")
    const id = crypto.randomUUID()
    const summary: EditorWriteApproval = {
      id,
      reference,
      action: operation.action,
      length: operation.text.length,
      preview: operation.text.slice(0, editorLimits.previewChars),
      start: range.start,
      end: range.end,
      expiresAt: deadline,
    }
    return new Promise<void>((resolve, reject) => {
      const cancel = () => finish(new BridgeError("CANCELLED", "Editor confirmation expired or was cancelled"))
      function finish(error?: BridgeError) {
        if (!editorApprovals.delete(id)) return
        signal.removeEventListener("abort", cancel)
        changed("access")
        if (error) reject(error)
        else resolve()
      }
      editorApprovals.set(id, { summary, fullText: operation.text, session, agent, grant, finish })
      signal.addEventListener("abort", cancel, { once: true })
      changed("access")
    })
  }

  async function invokeEditor(operation: EditorOperation, signal: AbortSignal) {
    if (signal.aborted) fail("CANCELLED", "Editor request expired or was cancelled")
    const key = agentKey(operation.reference.tabId, operation.reference.documentId)
    if (editorCalls.has(key) || editorCalls.size >= 8) fail("BUSY", "Editor is handling another request")
    const token = Symbol()
    editorCalls.set(key, token)
    return new Promise<unknown>((resolve, reject) => {
      const release = () => {
        if (editorCalls.get(key) === token) editorCalls.delete(key)
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
      }
      const end = (code: "CANCELLED" | "TIMEOUT") => {
        // An abandoned read or preparation must not occupy an editor slot.
        release()
        reject(new BridgeError(code, code === "TIMEOUT" ? "Editor call timed out" : "Editor call cancelled"))
      }
      const abort = () => end("CANCELLED")
      const timer = setTimeout(() => end("TIMEOUT"), Math.max(0, operation.expiresAt - Date.now()) + 300)
      signal.addEventListener("abort", abort, { once: true })
      void Promise.resolve()
        .then(() => {
          if (signal.aborted) fail("CANCELLED", "Editor request expired or was cancelled")
          return options.editor!.invoke(operation)
        })
        .then(resolve, reject)
        .finally(release)
    })
  }

  async function editorRequest(session: Session, method: EditorMethod, request: Request, signal: AbortSignal) {
    if (session.identity.kind !== "web") fail("FORBIDDEN", "Editor access requires an approved Web document")
    requireCapability(session, method)
    const { agent, descriptor, reference } = await editorTarget(session, signal)
    if (!descriptor.capabilities.includes(method))
      fail("UNSUPPORTED", "This adapter does not support the requested editor capability")
    if (request.params.reference && !sameReference(request.params.reference as unknown as EditorReference, reference))
      fail("DOCUMENT_CHANGED", "The editor reference is no longer current")
    const grant = grants.find(
      (item) =>
        item.key === session.identity.key &&
        item.expiresAt > Date.now() &&
        item.capabilities.includes(method) &&
        item.editor?.id === reference.adapterId &&
        item.editor.version === reference.adapterVersion,
    )
    if (!grant) fail("NOT_AUTHORIZED", "Approve the current editor adapter in the extension first")
    const guard = () => editorGuard(session, agent, grant, signal)
    const revalidateTarget = async () => {
      const target = await editorTarget(session, signal)
      if (target.agent !== agent || !sameReference(target.reference, reference))
        fail("DOCUMENT_CHANGED", "The editor instance changed")
    }
    const operation = (maxDuration: number) => ({
      reference,
      salt: agent.editorSalt,
      expiresAt: Math.min(request.deadline, grant.expiresAt, Date.now() + maxDuration),
    })
    if (method === "editor.content.read") {
      const now = Date.now()
      const bucket = contentBuckets.get(agent) ?? { tokens: 4, at: now }
      bucket.tokens = Math.min(4, bucket.tokens + Math.max(0, now - bucket.at) / 1500)
      bucket.at = now
      contentBuckets.set(agent, bucket)
      if (bucket.tokens < 1) fail("BUSY", "Editor content read rate exceeded")
      bucket.tokens--
    }
    let result: unknown
    if (editorWriteMethod(method)) {
      if (unknownEditors.has(reference.instanceId))
        fail("EDITOR_RESULT_UNKNOWN", "Previous editor write outcome is unknown; reread before editing")
      const input = request.params as unknown as EditorWriteInput
      const normalizedText = input.content.value.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
      if (input.content.value.length > descriptor.maxInputChars || normalizedText.length > descriptor.maxInputChars)
        fail("PAYLOAD_TOO_LARGE", "Editor input exceeds adapter limit")
      const action = method === "editor.content.insert" ? "insert" : "replace"
      const write = {
        action,
        ...(input.expectedRevision !== undefined && { revision: input.expectedRevision }),
        ...(input.expectedSelectionFingerprint !== undefined && { selectionFingerprint: input.expectedSelectionFingerprint }),
      } as const
      await guard()
      const context = await invokeEditor({ ...operation(1_500), phase: "check", write }, signal)
      if (!validEditorWriteRange(context)) fail("PROTOCOL", "Invalid editor write context")
      if (write.revision !== undefined && write.revision !== context.revision)
        fail("REVISION_CONFLICT", "Editor content changed; read the current revision again")
      if (write.selectionFingerprint !== undefined && write.selectionFingerprint !== context.selectionFingerprint)
        fail("SELECTION_CONFLICT", "Editor selection changed; read the current selection again")
      const checked = {
        ...write,
        text: normalizedText,
        revision: context.revision,
        selectionFingerprint: context.selectionFingerprint,
      }
      await guard()
      await confirmEditorWrite(
        session,
        agent,
        checked,
        reference,
        { start: context.start, end: context.end },
        grant,
        Math.min(request.deadline, grant.expiresAt),
        signal,
      )
      await revalidateTarget()
      await guard()
      if (unknownEditors.has(reference.instanceId))
        fail("EDITOR_RESULT_UNKNOWN", "Previous editor write outcome is unknown; reread before editing")
      const prepared = await invokeEditor({ ...operation(1_500), phase: "prepare", write: checked }, signal)
      if (
        !boundedJson(prepared) ||
        !validEditorCommitSnapshot(prepared) ||
        prepared.start !== context.start ||
        prepared.end !== context.end
      )
        fail("PROTOCOL", "Invalid editor commit context")
      const digest = async (parts: (string | number)[]) => {
        const bytes = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify([agent.editorSalt, ...parts])),
        )
        return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
      }
      if ((await digest(["revision", reference.instanceId, prepared.before])) !== checked.revision)
        fail("REVISION_CONFLICT", "Editor content changed; read the current revision again")
      if (
        (await digest([
          "selection",
          checked.revision,
          prepared.start,
          prepared.end,
          prepared.before.slice(prepared.start, prepared.end),
        ])) !== checked.selectionFingerprint
      )
        fail("SELECTION_CONFLICT", "Editor selection changed; read the current selection again")
      const text = checked.text
      const from = action === "insert" ? prepared.end : prepared.start
      const after = prepared.before.slice(0, from) + text + prepared.before.slice(prepared.end)
      const revision = await digest(["revision", reference.instanceId, after])
      const offset = from + text.length
      const fingerprint = await digest(["selection", revision, offset, offset, ""])
      if (prepared.nextRevision !== revision || prepared.nextSelection !== fingerprint)
        fail("PROTOCOL", "Invalid editor commit digest")
      await revalidateTarget()
      await guard()
      const commit = decodeEditorCommit({ ...operation(500), method, write: checked, commit: prepared })
      const message = { v: VERSION, kind: "agent.editor.commit", id: crypto.randomUUID(), operation: commit } as const
      if (!boundedJson(message)) fail("PAYLOAD_TOO_LARGE", "Editor context exceeds the bridge limit")
      let written: unknown
      try {
        const key = agentKey(reference.tabId, reference.documentId)
        if (editorCalls.has(key) || editorCalls.size >= 8) fail("BUSY", "Editor is handling another request")
        const lease = Symbol()
        editorCalls.set(key, lease)
        try {
          written = await requestAgent(agent, message, (value) => value, signal)
        } finally {
          if (editorCalls.get(key) === lease) editorCalls.delete(key)
        }
      } catch (error) {
        if (
          error instanceof BridgeError &&
          [
            "REVISION_CONFLICT",
            "SELECTION_CONFLICT",
            "DOCUMENT_CHANGED",
            "NOT_EDITABLE",
            "EDITOR_NOT_READY",
            "PAYLOAD_TOO_LARGE",
            "CONFIRMATION_REQUIRED",
            "UNSUPPORTED",
          ].includes(error.code)
        )
          throw error
        unknownEditors.set(reference.instanceId, ++editorSeq)
        fail("EDITOR_RESULT_UNKNOWN", "Editor write outcome is unknown; reread before editing")
      }
      try {
        const receipt = decodeEditorResult(method, written)
        if (
          !sameReference(receipt.reference, reference) ||
          receipt.previousRevision !== checked.revision ||
          receipt.revision !== revision ||
          receipt.selectionFingerprint !== fingerprint ||
          receipt.length !== checked.text.length
        )
          fail("PROTOCOL", "Invalid editor write receipt")
        await revalidateTarget()
        await guard()
        const state = decodeEditorResult(
          "editor.state.read",
          await invokeEditor({ ...operation(1_500), method: "editor.state.read" }, signal),
        )
        await guard()
        if (!sameReference(state.reference, reference) || state.revision !== revision)
          fail("EDITOR_RESULT_UNKNOWN", "Editor changed after writing")
        return receipt
      } catch {
        // Any post-commit verification failure leaves the document state uncertain; never replay.
        unknownEditors.set(reference.instanceId, ++editorSeq)
        fail("EDITOR_RESULT_UNKNOWN", "Editor write result could not be verified; reread before editing")
      }
    } else {
      const readSeq = ++editorSeq
      await guard()
      result = await invokeEditor({ ...operation(1_500), method }, signal)
      await revalidateTarget()
      await guard()
      const decoded = decodeEditorResult(method, result)
      if (
        !sameReference(decoded.reference, reference) ||
        ("text" in decoded && decoded.text.length > descriptor.maxOutputChars)
      )
        fail("PROTOCOL", "Editor result differs from the registered target or limits")
      if (method === "editor.state.read" || method === "editor.content.read") {
        const unknownSince = unknownEditors.get(reference.instanceId)
        if (unknownSince !== undefined && readSeq > unknownSince) unknownEditors.delete(reference.instanceId)
      }
      if ("adapter" in decoded) return { ...decoded, adapter: descriptor }
      return decoded
    }
  }

  async function handle(session: Session, request: Request, signal: AbortSignal): Promise<unknown> {
    await ready
    if (!sessions.has(session) || signal.aborted) fail("CANCELLED", "Request cancelled")
    const { method, params } = request
    const actionGrant =
      method === "page.click" ||
      method === "page.scroll" ||
      method === "page.type" ||
      method === "page.keypress" ||
      method === "page.navigate"
        ? requireGrant(session, method)
        : undefined
    if (
      method !== "bridge.info" &&
      session.identity.kind === "web" &&
      !(await options.authorizeOrigin(session.identity.origin))
    )
      fail("FORBIDDEN", "Browser website access is unavailable")
    if (actionGrant) requireGrant(session, method as Capability, actionGrant)
    if (editorMethod(method)) return editorRequest(session, method, request, signal)
    switch (method) {
      case "editor.write.pending":
        requireUI(session)
        return {
          writes: [...editorApprovals.values()].map((entry) => entry.summary).filter((item) => item.expiresAt > Date.now()),
        }
      case "editor.write.detail": {
        requireUI(session)
        const approval = editorApprovals.get(String(params.id))
        if (!approval || !grants.includes(approval.grant) || approval.summary.expiresAt <= Date.now())
          fail("EXPIRED", "Editor confirmation is no longer pending")
        return { id: approval.summary.id, fullText: approval.fullText }
      }
      case "editor.write.decide": {
        requireUI(session)
        const approval = editorApprovals.get(String(params.id))
        if (!approval || !grants.includes(approval.grant) || approval.summary.expiresAt <= Date.now())
          fail("EXPIRED", "Editor confirmation is no longer pending")
        approval.finish(params.allow ? undefined : new BridgeError("CONFIRMATION_REQUIRED", "Editor write was declined"))
        return { accepted: params.allow === true }
      }
      case "bridge.info":
        return { version: VERSION, epoch, instance: options.instance, context: session.identity.kind }
      case "workspace.get": {
        requireCapability(session, "workspace.read")
        const name = await options.workspace()
        requireCapability(session, "workspace.read")
        return { name }
      }
      case "workspace.set":
        requireUI(session)
        return serial(async () => {
          if (signal.aborted) fail("CANCELLED", "Request cancelled")
          const name = String(params.name).trim()
          await options.setWorkspace(name)
          changed("workspace")
          return { name }
        })
      case "page.read":
        return pageRead(session, params, signal)
      case "page.observe":
        return pageObserve(session, params, signal)
      case "page.click":
        return pageAction(
          session,
          "page.click",
          {
            action: "click",
            x: Number(params.x),
            y: Number(params.y),
            ...(params.confirm === undefined ? {} : { confirm: params.confirm as boolean }),
          },
          signal,
          actionGrant,
        )
      case "page.scroll":
        return pageAction(
          session,
          "page.scroll",
          { action: "scroll", deltaX: Number(params.deltaX), deltaY: Number(params.deltaY) },
          signal,
          actionGrant,
        )
      case "page.type":
        return pageAction(
          session,
          "page.type",
          {
            action: "type",
            text: String(params.text),
            ...(params.replace === undefined ? {} : { replace: params.replace as boolean }),
          },
          signal,
          actionGrant,
        )
      case "page.keypress":
        return pageAction(
          session,
          "page.keypress",
          {
            action: "keypress",
            key: String(params.key),
            ...(params.confirm === undefined ? {} : { confirm: params.confirm as boolean }),
          },
          signal,
          actionGrant,
        )
      case "page.navigate":
        return pageNavigate(session, params, signal, actionGrant)
      case "access.request": {
        if (session.identity.kind !== "web") fail("FORBIDDEN", "Only a Web document requests access")
        const requested = params.capabilities as Capability[]
        if (!requested.some(editorMethod) && requested.every((c) => granted(session, c)))
          return { id: "existing", status: "granted" }
        cleanupApprovals()
        const previous = [...approvals.values()].find((entry) => entry.session === session)
        if (previous) {
          const sameCaps =
            previous.request.capabilities.length === requested.length &&
            requested.every((cap) => previous.request.capabilities.includes(cap))
          if (sameCaps) return { id: previous.request.id, status: "pending" }
          fail("BUSY", "A different access request is already pending for this document")
        }
        if (approvals.size >= 20) fail("BUSY", "Too many pending access requests")
        let editor: AccessRequest["editor"]
        if (requested.some((item) => editorCapabilities.some((capability) => capability === item))) {
          const { descriptor } = await editorTarget(session, signal)
          if (
            requested.some(
              (item) =>
                editorCapabilities.some((capability) => capability === item) &&
                !descriptor.capabilities.some((capability) => capability === item),
            )
          )
            fail("UNSUPPORTED", "Editor adapter does not offer all requested capabilities")
          editor = { id: descriptor.id, version: descriptor.version }
          if (requested.every((capability) => granted(session, capability, editorMethod(capability) ? editor : undefined)))
            return { id: "existing", status: "granted" }
          if (approvals.size >= 20 || [...approvals.values()].some((entry) => entry.session === session))
            fail("BUSY", "An access request is already pending")
        }
        const requestValue: AccessRequest = {
          id: crypto.randomUUID(),
          origin: session.identity.origin,
          tabId: session.identity.tabId,
          documentId: session.identity.documentId,
          capabilities: requested,
          expiresAt: Date.now() + 120_000,
          ...(editor && { editor }),
        }
        approvals.set(requestValue.id, { request: requestValue, session })
        changed("access")
        return { id: requestValue.id, status: "pending" }
      }
      case "access.pending":
        requireUI(session)
        cleanupApprovals()
        return { requests: [...approvals.values()].map((entry) => entry.request) }
      case "access.decide":
        requireUI(session)
        return serial(async () => {
          const startRevokeEpoch = revokeEpoch
          cleanupApprovals()
          const entry = approvals.get(String(params.id))
          if (!entry || !sessions.has(entry.session)) fail("EXPIRED", "The requesting document is no longer connected")
          if (params.allow) {
            if (!(await options.authorizeOrigin(entry.request.origin)))
              fail("FORBIDDEN", "Enable this website in the browser's extension permissions first")
            if (entry.request.editor) {
              const { reference } = await editorTarget(entry.session, signal)
              if (reference.adapterId !== entry.request.editor.id || reference.adapterVersion !== entry.request.editor.version)
                fail("DOCUMENT_CHANGED", "The editor changed before approval")
            }
            if (!sessions.has(entry.session) || signal.aborted || revokeEpoch !== startRevokeEpoch)
              fail("EXPIRED", "The requesting document or permission changed")
            const previous = grants
            const candidate = grants.filter((g) => g.expiresAt > Date.now() && g.key !== entry.session.identity.key)
            if (candidate.length >= 64) fail("BUSY", "Revoke an existing grant first")
            candidate.push({ ...entry.request, key: entry.session.identity.key, expiresAt: Date.now() + 3_600_000 })
            await persist(candidate)
            // Permission removal clears live receipts immediately, even during persistence.
            if (
              revokeEpoch !== startRevokeEpoch ||
              grants !== previous ||
              !sessions.has(entry.session) ||
              invalidatedTabs.has(entry.request.tabId)
            ) {
              await persist()
              fail("EXPIRED", "The requesting document or permission changed")
            }
            grants = candidate
            grantRevision++
            for (const approval of editorApprovals.values())
              if (!grants.includes(approval.grant))
                approval.finish(new BridgeError("NOT_AUTHORIZED", "Editor approval was replaced"))
          }
          approvals.delete(String(params.id))
          changed("access")
          return { accepted: Boolean(params.allow) }
        })
      case "access.grants":
        requireUI(session)
        return {
          grants: grants
            .filter((g) => g.expiresAt > Date.now())
            .map((g) => ({
              id: g.id,
              origin: g.origin,
              tabId: g.tabId,
              documentId: g.documentId,
              capabilities: g.capabilities,
              expiresAt: g.expiresAt,
              ...(g.editor && { editor: g.editor }),
            })),
        }
      case "access.revoke":
        requireUI(session)
        return serial(async () => {
          const revoked = grants.find((g) => g.id === params.id)
          grants = grants.filter((g) => g.id !== params.id)
          if (revoked) grantRevision++
          for (const approval of editorApprovals.values())
            if (approval.session.identity.key === revoked?.key)
              approval.finish(new BridgeError("NOT_AUTHORIZED", "Editor access was revoked"))
          await persist()
          changed("access")
          return { accepted: true }
        })
    }
  }
  function budget(session: Session) {
    const now = Date.now()
    if (session.identity.kind === "ui") {
      uiGlobalTokens = Math.min(120, uiGlobalTokens + Math.max(0, now - uiGlobalAt) / 10)
      uiGlobalAt = now
      session.tokens = Math.min(30, session.tokens + Math.max(0, now - session.tokenAt) / 200)
      session.tokenAt = now
      if (uiGlobalTokens < 1 || session.tokens < 1) return false
      uiGlobalTokens--
      session.tokens--
      return true
    }
    globalTokens = Math.min(120, globalTokens + Math.max(0, now - globalAt) / 10)
    globalAt = now
    const bucket = buckets.get(session.identity.key) ?? { tokens: 30, at: now }
    bucket.tokens = Math.min(30, bucket.tokens + Math.max(0, now - bucket.at) / 200)
    bucket.at = now
    buckets.set(session.identity.key, bucket)
    session.tokens = Math.min(30, session.tokens + Math.max(0, now - session.tokenAt) / 200)
    session.tokenAt = now
    if (globalTokens < 1 || bucket.tokens < 1 || session.tokens < 1) return false
    globalTokens--
    bucket.tokens--
    session.tokens--
    return true
  }
  function attach(port: Port, sender: Sender | undefined, external: boolean, name = PORT_NAME) {
    let identity: Identity
    try {
      if (closed || name !== PORT_NAME) fail("FORBIDDEN", "Unknown bridge channel")
      identity = identify(sender, external, options.policy)
    } catch {
      port.disconnect()
      return
    }
    if (identity.kind === "ui") {
      const uiCount = [...sessions].filter((s) => s.identity.kind === "ui").length
      if (uiCount >= 16) {
        port.disconnect()
        return
      }
    } else {
      const nonUiCount = [...sessions].filter((s) => s.identity.kind !== "ui").length
      if (nonUiCount >= 64 || [...sessions].filter((s) => s.identity.key === identity.key).length >= 4) {
        port.disconnect()
        return
      }
      if (buckets.size >= 128 && !buckets.has(identity.key)) {
        for (const [key, bucket] of buckets) if (Date.now() - bucket.at > 60_000) buckets.delete(key)
        if (buckets.size >= 128) {
          port.disconnect()
          return
        }
      }
    }
    const session: Session = {
      port,
      identity,
      editorInstance: crypto.randomUUID(),
      editorSalt: crypto.randomUUID(),
      topics: new Set(),
      pending: new Map(),
      seen: new Map(),
      tokens: 30,
      tokenAt: Date.now(),
      dirty: new Set(),
      flushing: false,
      dispose,
    }
    function dispose() {
      if (!sessions.delete(session)) return
      if (session.timer) clearTimeout(session.timer)
      port.onMessage.removeListener(receive)
      port.onDisconnect.removeListener(dispose)
      for (const controller of session.pending.values()) controller.abort()
      for (const [id, call] of agentCalls)
        if (call.session === session) {
          call.reject(new BridgeError("DISCONNECTED", "Page navigated or disconnected"))
          agentCalls.delete(id)
        }
      const key = agentKey(identity.tabId, identity.documentId)
      if (agents.get(key) === session) {
        agents.delete(key)
        editorCalls.delete(key)
        const prefix = `${session.editorInstance}_`
        for (const instanceId of [...unknownEditors.keys()]) {
          if (instanceId.startsWith(prefix)) unknownEditors.delete(instanceId)
        }
      }
      for (const approval of editorApprovals.values())
        if (approval.session === session || approval.agent === session)
          approval.finish(new BridgeError("DISCONNECTED", "Editor document or connection closed"))
      let removedApproval = false
      for (const [id, entry] of approvals)
        if (entry.session === session) {
          approvals.delete(id)
          removedApproval = true
        }
      try {
        port.disconnect()
      } catch {
        /* Already gone. */
      }
      if (removedApproval) changed("access")
    }
    function receive(value: unknown) {
      if (identity.kind === "agent") {
        try {
          if (!record(value) || !boundedJson(value) || value.v !== VERSION || !identifier(value.id))
            fail("PROTOCOL", "Invalid agent response")
          if (value.kind !== "agent.result" && value.kind !== "agent.error") fail("PROTOCOL", "Invalid agent response")
          const pending = agentCalls.get(value.id)
          if (!pending || pending.session !== session) {
            if (!budget(session)) dispose()
            return
          }
          if (value.kind === "agent.error") {
            if (typeof value.code !== "string" || typeof value.message !== "string") fail("PROTOCOL", "Invalid agent error")
            pending.reject(new BridgeError(value.code, value.message))
          } else if (value.kind === "agent.result") {
            pending.resolve(value.value)
          } else fail("PROTOCOL", "Invalid agent response")
        } catch (reason) {
          for (const [id, pending] of agentCalls)
            if (pending.session === session) {
              pending.reject(reason instanceof Error ? reason : new BridgeError("PROTOCOL", "Invalid agent response"))
              agentCalls.delete(id)
            }
          dispose()
        }
        return
      }
      if (!budget(session)) {
        dispose()
        return
      }
      let message: Incoming
      try {
        message = decodeIncoming(value)
      } catch {
        dispose()
        return
      }
      if (message.kind === "cancel") {
        session.pending.get(message.id)?.abort()
        return
      }
      if (message.kind === "subscribe" || message.kind === "unsubscribe") {
        if (message.kind === "unsubscribe") {
          session.topics.delete(message.topic)
          return
        }
        session.topics.add(message.topic)
        if (message.topic !== "workspace" || granted(session, "workspace.read")) queue(session, message.topic)
        return
      }
      if (message.kind !== "request") return
      const now = Date.now()
      for (const [id, deadline] of session.seen) if (deadline < now) session.seen.delete(id)
      if (message.deadline < now || message.deadline > now + 30_000) {
        error(session, message.id, new BridgeError("EXPIRED", "Request deadline is invalid"))
        return
      }
      if (session.seen.has(message.id)) {
        error(session, message.id, new BridgeError("DUPLICATE", "Request ID already used"))
        return
      }
      if (session.pending.size >= 8 || session.seen.size >= 256) {
        error(session, message.id, new BridgeError("BUSY", "Request capacity exceeded"))
        return
      }
      session.seen.set(message.id, message.deadline)
      const controller = new AbortController()
      session.pending.set(message.id, controller)
      const timer = setTimeout(() => controller.abort(), message.deadline - now)
      void handle(session, message, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) fail("CANCELLED", "Request deadline elapsed or caller cancelled")
          send(session, { v: VERSION, kind: "result", id: message.id, value: result })
        })
        .catch((reason: unknown) => error(session, message.id, reason))
        .finally(() => {
          clearTimeout(timer)
          session.pending.delete(message.id)
        })
    }
    sessions.add(session)
    port.onMessage.addListener(receive)
    port.onDisconnect.addListener(dispose)
    if (identity.kind === "agent") {
      const key = agentKey(identity.tabId, identity.documentId)
      agents.get(key)?.dispose()
      agents.set(key, session)
    }
  }
  return {
    attach,
    workspaceChanged: () => changed("workspace"),
    invalidateTab(tabId: number) {
      for (const session of [...sessions]) if (session.identity.tabId === tabId) session.dispose()
      invalidatedTabs.add(tabId)
      // Browser navigation bursts share one pending write instead of growing a promise queue.
      invalidation ??= serial(async () => {
        await ready
        while (invalidatedTabs.size) {
          const batch = new Set(invalidatedTabs)
          invalidatedTabs.clear()
          const previousLength = grants.length
          grants = grants.filter((g) => !batch.has(g.tabId))
          if (previousLength !== grants.length) {
            grantRevision++
            await persist()
            changed("access")
          }
        }
      }).finally(() => {
        invalidation = undefined
      })
      return invalidation
    },
    revokeAll() {
      revokeEpoch++
      revokedDuringLoad = true
      if (grants.length) grantRevision++
      grants = []
      for (const approval of editorApprovals.values())
        approval.finish(new BridgeError("NOT_AUTHORIZED", "Editor access was revoked"))
      return serial(async () => {
        await ready
        if (grants.length) grantRevision++
        grants = []
        await persist()
        changed("access")
      })
    },
    close() {
      closed = true
      for (const session of [...sessions]) session.dispose()
    },
    // Bounded counters aid tests/diagnostics without exposing document or payload data.
    counts: () => ({ sessions: sessions.size, approvals: approvals.size, reads: agentCalls.size, buckets: buckets.size }),
  }
}
