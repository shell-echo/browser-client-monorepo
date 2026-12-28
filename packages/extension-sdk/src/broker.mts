import {
  browserSnapshotLimits,
  browserTabsLimits,
  editorCapabilities,
  editorLimits,
  isBrowserDynamicOrigin,
  isBrowserNativeHostName,
  isBrowserTabId,
  validEditorDescriptor,
} from "@browser-client/browser-agent"
import type {
  BrowserElementTarget,
  BrowserSessionActivity,
  BrowserTabSummary,
  BrowserWaitCondition,
  EditorReference,
  EditorWriteApproval,
  EditorWriteInput,
} from "@browser-client/browser-agent"
import {
  boundedJson,
  BridgeError,
  capabilities,
  decodeActionResult,
  decodeAgentObservation,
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
  decodeScreenshot,
  decodeWaitCondition,
  decodeWaitResult,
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
  kind: "ui" | "web" | "agent" | "native"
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
  requestOutcomes: Map<string, "granted" | "denied" | "expired">
  dispose: () => void
}
export interface BrokerOptions {
  instance: string
  editor?: EditorRuntime
  policy: Policy
  loadGrants(): Promise<unknown>
  saveGrants(value: unknown): Promise<void>
  /** Optional fallback invoked to erase persisted grants if `saveGrants` fails while revoking grants. */
  clearGrants?(): Promise<void>
  /** Optional starter workspace reader. Omit in downstream products that do not use `workspace.*` semantics. */
  workspace?(): Promise<string>
  /** Optional starter workspace writer for extension UI. Omit when `workspace.*` is unused. */
  setWorkspace?(name: string): Promise<void>
  activeTab(): Promise<number>
  preparePage(tabId: number): Promise<string>
  authorizeOrigin(origin: string): Promise<boolean>
  /** Set to `false` to disable viewport screenshots across all sessions even when `capturePage` is configured. */
  allowScreenshots?: boolean
  capturePage?(
    tabId: number,
    context: { signal: AbortSignal; assertAuthorized(): void },
  ): Promise<{ dataUrl: string; mimeType: "image/jpeg" | "image/png"; width?: number; height?: number }>
  navigatePage?(tabId: number, url: string): Promise<void>
  loadDynamicOrigins?(): Promise<unknown>
  saveDynamicOrigins?(origins: string[]): Promise<void>
  revokeOriginPermission?(origin: string): Promise<void>
  listTabs?(): Promise<
    Array<{ tabId: number; url?: string; pendingUrl?: string; title?: string; active: boolean; windowId?: number }>
  >
  focusTab?(tabId: number): Promise<void>
  openTab?(url: string, active: boolean): Promise<{ tabId: number }>
  /** Explicitly permitted capabilities for external Native Messaging hosts when `nativeHosts` is omitted (defaults to empty — fail-closed). */
  nativeCapabilities?: readonly Capability[]
  /** Explicit exact-`hostId` allowlist mapping each Native Messaging host name to its permitted capabilities (takes precedence over `nativeCapabilities`). */
  nativeHosts?: Readonly<Record<string, readonly Capability[]>>
}
function compileOriginPattern(pattern: string): ((origin: string) => boolean) | "all" {
  if (pattern === "<all_urls>") return "all"
  const match = /^(\*|http|https):\/\/([^/?#]+)\/.*$/.exec(pattern)
  if (!match) return "all"
  const [, scheme, rawHost] = match
  const host = rawHost.toLowerCase()
  if (!/^(\*|(\*\.)?[a-z0-9.-]+|\[[0-9a-f:]+\])$/.test(host)) return "all"
  const matchesScheme = (url: URL) =>
    scheme === "*" ? url.protocol === "http:" || url.protocol === "https:" : url.protocol === `${scheme}:`
  if (host === "*") {
    if (scheme === "*") return "all"
    return (origin) => {
      try {
        return matchesScheme(new URL(origin))
      } catch {
        return true
      }
    }
  }
  if (host.startsWith("*.")) {
    const suffix = host.slice(2)
    if (!suffix || suffix.includes("*")) return "all"
    return (origin) => {
      try {
        const url = new URL(origin)
        if (!matchesScheme(url)) return false
        const target = url.hostname.toLowerCase()
        return target === suffix || target.endsWith(`.${suffix}`)
      } catch {
        return true
      }
    }
  }
  return (origin) => {
    try {
      const url = new URL(origin)
      return matchesScheme(url) && url.hostname.toLowerCase() === host
    } catch {
      return true
    }
  }
}
export function createBroker(options: BrokerOptions) {
  const epoch = crypto.randomUUID()
  const sessions = new Set<Session>()
  const approvals = new Map<string, { request: AccessRequest; session: Session }>()
  const approvalTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const agents = new Map<string, Session>()
  const agentCalls = new Map<string, { session: Session; resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  const actionTails = new Map<string, Promise<void>>()
  const buckets = new Map<string, { tokens: number; at: number }>()
  let grants: Grant[] = []
  const dynamicOrigins = new Set<string>()
  const revokedDynamicOrigins = new Set<string>()
  const pendingPermissionRevokes = new Set<string>()
  let dynamicOriginsDirty = false
  const isOriginAllowed = (origin: string) =>
    options.policy.origins.includes(origin) || (dynamicOrigins.has(origin) && !revokedDynamicOrigins.has(origin))
  const nativeCapabilities = new Set<Capability>(
    (options.nativeCapabilities ?? []).filter((cap): cap is Capability => capabilities.includes(cap)),
  )
  const nativeHostMap =
    options.nativeHosts !== undefined
      ? new Map<string, Set<Capability>>(
          Object.entries(options.nativeHosts)
            .filter(([host]) => isBrowserNativeHostName(host))
            .map(([host, caps]) => [
              host,
              new Set<Capability>(
                Array.isArray(caps) ? caps.filter((cap): cap is Capability => capabilities.includes(cap)) : [],
              ),
            ]),
        )
      : undefined
  const nativeCapsFor = (session: Session): ReadonlySet<Capability> => {
    if (nativeHostMap !== undefined) {
      return nativeHostMap.get(session.identity.key.slice("native:".length)) ?? new Set<Capability>()
    }
    return nativeCapabilities
  }
  let paused = false
  let pauseSeq = 0
  let pauseChangedDuringLoad = false
  let persistenceDirty = false
  const revokedGrantIds = new Set<string>()
  let lastActivity: BrowserSessionActivity | undefined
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
  interface ActiveOperation {
    session: Session
    grant?: Grant
    origins: Set<string>
    abort: (code?: "NOT_AUTHORIZED" | "PAUSED") => void
  }
  const activeOps = new Set<ActiveOperation>()
  let invalidation: Promise<void> | undefined
  let closed = false
  let revokedDuringLoad = false
  const ready = (async () => {
    const rawDynamic = options.loadDynamicOrigins ? await options.loadDynamicOrigins() : undefined
    if (!revokedDuringLoad && Array.isArray(rawDynamic)) {
      let pruned = false
      for (const item of rawDynamic) {
        if (dynamicOrigins.size >= browserTabsLimits.maxDynamicOrigins) {
          pruned = true
          break
        }
        if (isBrowserDynamicOrigin(item) && !options.policy.origins.includes(item) && !dynamicOrigins.has(item)) {
          if (await options.authorizeOrigin(item)) dynamicOrigins.add(item)
          else pruned = true
        } else {
          pruned = true
        }
      }
      if (pruned && options.saveDynamicOrigins) await options.saveDynamicOrigins([...dynamicOrigins])
    }
    const value = await options.loadGrants()
    if (value !== undefined) {
      if (record(value) && value.paused === true) {
        paused = true
      }
      if (
        !boundedJson(value) ||
        !record(value) ||
        value.version !== 1 ||
        !Array.isArray(value.grants) ||
        value.grants.length > 64 ||
        (value.paused !== undefined && typeof value.paused !== "boolean")
      ) {
        // Fail closed if persisted authorization state is unreadable or corrupted.
        paused = true
        grants = []
      } else {
        if (!pauseChangedDuringLoad) paused = value.paused === true
        if (!revokedDuringLoad) {
          grants = value.grants.filter(
            (g): g is Grant =>
              record(g) &&
              identifier(g.id) &&
              typeof g.key === "string" &&
              g.key.length < 512 &&
              typeof g.origin === "string" &&
              isOriginAllowed(g.origin) &&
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
      }
    }
  })()
  // Keep a rejected initialization observable to each request without an unhandled rejection.
  void ready.catch(() => undefined)
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = writes.then(action)
    writes = result.catch(() => undefined)
    return result
  }
  function liveGrants() {
    return grants.filter((g) => !revokedGrantIds.has(g.id))
  }
  function liveDynamicOrigins() {
    return [...dynamicOrigins].filter((origin) => !revokedDynamicOrigins.has(origin))
  }
  function abortOpsForPredicate(
    predicate: (op: ActiveOperation) => boolean,
    code: "NOT_AUTHORIZED" | "PAUSED" = "NOT_AUTHORIZED",
  ) {
    for (const op of activeOps) if (predicate(op)) op.abort(code)
  }
  function opMatchesOrigin(op: ActiveOperation, matcher: (origin: string) => boolean): boolean {
    if (op.session.identity.kind === "web" && matcher(op.session.identity.origin)) return true
    for (const origin of op.origins) if (matcher(origin)) return true
    return false
  }
  function trackOperation(
    session: Session,
    parentSignal: AbortSignal,
    config: { grant?: Grant; origins?: readonly string[]; label: string },
  ) {
    const startPauseSeq = pauseSeq
    const controller = new AbortController()
    let abortReason: "NOT_AUTHORIZED" | "PAUSED" | undefined
    const onParentAbort = () => controller.abort()
    parentSignal.addEventListener("abort", onParentAbort, { once: true })
    if (parentSignal.aborted) controller.abort()
    const origins = new Set<string>(config.origins ?? [])
    if (session.identity.kind === "web") origins.add(session.identity.origin)
    const entry: ActiveOperation = {
      session,
      grant: config.grant,
      origins,
      abort: (code: "NOT_AUTHORIZED" | "PAUSED" = "NOT_AUTHORIZED") => {
        abortReason ??= code
        controller.abort()
      },
    }
    activeOps.add(entry)
    return {
      entry,
      signal: controller.signal,
      addOrigin(origin: string) {
        origins.add(origin)
      },
      rethrowIfAborted() {
        if (abortReason === "PAUSED" || (session.identity.kind !== "ui" && (paused || pauseSeq !== startPauseSeq)))
          fail("PAUSED", "Browser Agent automation was paused in the extension")
        if (abortReason === "NOT_AUTHORIZED") fail("NOT_AUTHORIZED", `Access was revoked during ${config.label}`)
      },
      dispose() {
        activeOps.delete(entry)
        parentSignal.removeEventListener("abort", onParentAbort)
      },
    }
  }
  async function persist(receipts = liveGrants(), pausedState = paused) {
    const value = { version: 1, ...(pausedState ? { paused: true } : {}), grants: receipts }
    if (!boundedJson(value)) fail("BUSY", "Stored authorization capacity exceeded")
    await options.saveGrants(value)
    persistenceDirty = false
  }
  async function persistRevocation(nextGrants: Grant[], nextPaused = paused) {
    try {
      await persist(nextGrants, nextPaused)
      grants = nextGrants
      for (const id of [...revokedGrantIds]) {
        if (!grants.some((g) => g.id === id)) revokedGrantIds.delete(id)
      }
    } catch (error) {
      // Security beats convenience: never leave a revoked grant persisted across Worker restart if storage can be wiped.
      if (nextPaused && nextGrants.length > 0) {
        try {
          await persist([], true)
          for (const approval of editorApprovals.values())
            approval.finish(new BridgeError("NOT_AUTHORIZED", "All grants were cleared to persist revocation"))
          abortOpsForPredicate((op) => op.grant !== undefined, "NOT_AUTHORIZED")
          grants = []
          revokedGrantIds.clear()
          persistenceDirty = false
          grantRevision++
          return
        } catch {
          // Fall through to fail-closed dirty state below.
        }
      }
      if (!nextPaused && options.clearGrants) {
        try {
          await options.clearGrants()
          for (const approval of editorApprovals.values())
            approval.finish(new BridgeError("NOT_AUTHORIZED", "All grants were cleared to persist revocation"))
          abortOpsForPredicate((op) => op.grant !== undefined, "NOT_AUTHORIZED")
          grants = []
          revokedGrantIds.clear()
          persistenceDirty = false
          grantRevision++
          return
        } catch {
          // Fall through to fail-closed dirty state below.
        }
      }
      persistenceDirty = true
      throw error
    }
  }
  function activeGrant(session: Session, capability: Capability, editor?: AccessRequest["editor"]): Grant | undefined {
    if (
      persistenceDirty ||
      session.identity.kind === "ui" ||
      session.identity.kind === "native" ||
      invalidatedTabs.has(session.identity.tabId)
    )
      return undefined
    return grants.find(
      (grant) =>
        !revokedGrantIds.has(grant.id) &&
        grant.key === session.identity.key &&
        grant.expiresAt > Date.now() &&
        grant.capabilities.includes(capability) &&
        (!editor || (grant.editor?.id === editor.id && grant.editor.version === editor.version)),
    )
  }
  function granted(session: Session, capability: Capability, editor?: AccessRequest["editor"]) {
    if (session.identity.kind === "ui") return true
    if (persistenceDirty) return false
    if (session.identity.kind === "native") return !paused && nativeCapsFor(session).has(capability)
    return activeGrant(session, capability, editor) !== undefined
  }
  function supportedCapabilities(session: Session): Capability[] {
    const supported: Capability[] = []
    const nativeAllowed = session.identity.kind === "native" ? nativeCapsFor(session) : undefined
    const originEditors =
      session.identity.kind === "web" && options.editor
        ? descriptors.filter((item) => item.origins.includes(session.identity.origin))
        : []
    for (const cap of capabilities) {
      if (nativeAllowed && !nativeAllowed.has(cap)) continue
      if (cap === "workspace.read" && !options.workspace) continue
      if (cap === "tabs.read" && !options.listTabs) continue
      if (cap === "tabs.control" && !options.focusTab && !options.openTab) continue
      if (cap === "page.navigate" && !options.navigatePage) continue
      if (editorMethod(cap)) {
        if (session.identity.kind !== "web" || !originEditors.some((item) => item.capabilities.includes(cap))) continue
      }
      supported.push(cap)
    }
    return supported
  }
  function requireUI(session: Session) {
    if (session.identity.kind !== "ui") fail("FORBIDDEN", "Open the extension to manage access")
  }
  function requireNotPaused(session: Session) {
    if (session.identity.kind === "ui") return
    if (paused) fail("PAUSED", "Browser Agent automation is paused in the extension")
    if (persistenceDirty) fail("NOT_AUTHORIZED", "Authorization storage is out of sync; retry revocation in the extension")
  }
  function requireCapability(session: Session, capability: Capability) {
    requireNotPaused(session)
    if (!granted(session, capability)) fail("NOT_AUTHORIZED", "Approve this capability in the extension first")
  }
  function requireGrant(session: Session, capability: Capability, expected?: Grant): Grant | undefined {
    if (!sessions.has(session)) fail("CANCELLED", "Request cancelled")
    requireNotPaused(session)
    if (session.identity.kind === "ui") return undefined
    if (session.identity.kind === "native") {
      if (!nativeCapsFor(session).has(capability)) fail("NOT_AUTHORIZED", "Capability is not enabled for native hosts")
      return undefined
    }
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
    if (!options.workspace) fail("UNSUPPORTED", "Workspace state is not configured in this extension build")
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
          if (item === "workspace" && (!options.workspace || !granted(session, "workspace.read"))) continue
          const currentRevision = revision
          try {
            const value = await snapshot(session, item)
            if (session.topics.has(item) && (item !== "workspace" || (options.workspace && granted(session, "workspace.read"))))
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
      if (session.topics.has(name) && (name !== "workspace" || options.workspace)) queue(session, name)
      if (name === "access" && options.workspace && session.topics.has("workspace") && granted(session, "workspace.read"))
        queue(session, "workspace")
    }
  }
  function recordRequestOutcome(session: Session, id: string, status: "granted" | "denied" | "expired") {
    session.requestOutcomes.delete(id)
    session.requestOutcomes.set(id, status)
    while (session.requestOutcomes.size > 32) {
      const oldest = session.requestOutcomes.keys().next().value
      if (oldest === undefined) break
      session.requestOutcomes.delete(oldest)
    }
  }
  function clearApprovalTimer(id: string) {
    const timer = approvalTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      approvalTimers.delete(id)
    }
  }
  function scheduleApprovalExpiry(id: string, expiresAt: number) {
    clearApprovalTimer(id)
    const delay = Math.max(0, expiresAt - Date.now())
    const timer = setTimeout(() => {
      approvalTimers.delete(id)
      cleanupApprovals()
    }, delay)
    const timerHandle = timer as unknown as { unref?: () => void }
    if (typeof timerHandle?.unref === "function") timerHandle.unref()
    approvalTimers.set(id, timer)
  }
  function cleanupApprovals() {
    let expiredAny = false
    for (const [id, entry] of approvals) {
      if (entry.request.expiresAt <= Date.now() || !sessions.has(entry.session)) {
        if (sessions.has(entry.session) && entry.request.expiresAt <= Date.now()) {
          recordRequestOutcome(entry.session, entry.request.id, "expired")
          expiredAny = true
        }
        clearApprovalTimer(id)
        approvals.delete(id)
      }
    }
    if (expiredAny) changed("access")
  }
  async function withTabTurn<T>(
    tabId: number,
    signal: AbortSignal,
    rethrowIfAborted: () => void,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = `tab:${tabId}`
    const prior = actionTails.get(key) ?? Promise.resolve()
    let previousDone = false
    void prior.then(() => {
      previousDone = true
    })
    let release!: () => void
    const turn = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prior.then(() => turn)
    actionTails.set(key, tail)
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new BridgeError("CANCELLED", "Request cancelled"))
          return
        }
        const onAbort = () => reject(new BridgeError("CANCELLED", "Request cancelled"))
        signal.addEventListener("abort", onAbort, { once: true })
        void prior.then(() => {
          signal.removeEventListener("abort", onAbort)
          resolve()
        })
      })
      rethrowIfAborted()
      if (signal.aborted) fail("CANCELLED", "Request cancelled")
      return await work()
    } finally {
      release()
      if (previousDone) {
        if (actionTails.get(key) === tail) actionTails.delete(key)
      } else {
        void prior.then(() => {
          if (actionTails.get(key) === tail) actionTails.delete(key)
        })
      }
    }
  }
  function agentKey(tabId: number, documentId: string) {
    return `${tabId}:${documentId}`
  }
  async function pageTarget(
    session: Session,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onOriginResolved?: (origin: string) => void,
  ) {
    let tabId = session.identity.tabId
    let documentId = session.identity.documentId
    if (session.identity.kind === "ui" || session.identity.kind === "native") {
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
    onOriginResolved?.(agent.identity.origin)
    if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
    if (session.identity.kind === "web" && agent.identity.origin !== session.identity.origin)
      fail("FORBIDDEN", "Page origin changed")
    if (session.identity.kind === "native") {
      if (!isOriginAllowed(agent.identity.origin) || !(await options.authorizeOrigin(agent.identity.origin)))
        fail("FORBIDDEN", "Active tab origin is outside the authorized site list")
      if (!isOriginAllowed(agent.identity.origin)) fail("NOT_AUTHORIZED", "Site permission was revoked")
      if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
    }
    return { tabId, documentId, agent }
  }
  async function requestAgent<T>(
    agent: Session,
    message:
      | { v: 1; kind: "agent.read" | "agent.editor.identity"; id: string }
      | { v: 1; kind: "agent.observe"; id: string; includeSnapshot?: boolean; maxElements?: number }
      | { v: 1; kind: "agent.action"; id: string; action: PageAction }
      | { v: 1; kind: "agent.wait"; id: string; condition: BrowserWaitCondition }
      | { v: 1; kind: "agent.editor.commit"; id: string; operation: EditorCommitOperation },
    decode: (value: unknown) => T,
    signal: AbortSignal,
    timeoutMs = 4_000,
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
      const timer = setTimeout(() => {
        send(agent, { v: VERSION, kind: "agent.cancel", id })
        finish(undefined, new BridgeError("TIMEOUT", "Page agent did not respond"))
      }, timeoutMs)
      agentCalls.set(id, { session: agent, resolve: (value) => finish(value), reject: (reason) => finish(undefined, reason) })
      signal.addEventListener("abort", cancel, { once: true })
      send(agent, message)
    })
    return decode(result)
  }
  async function pageRead(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    const grant = requireGrant(session, "page.read")
    const op = trackOperation(session, signal, { grant, label: "page read" })
    try {
      const { agent } = await pageTarget(session, params, op.signal, op.addOrigin)
      op.rethrowIfAborted()
      requireGrant(session, "page.read", grant)
      if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
        fail("NOT_AUTHORIZED", "Site permission was revoked")
      const result = await requestAgent(
        agent,
        { v: VERSION, kind: "agent.read", id: crypto.randomUUID() },
        decodePage,
        op.signal,
      )
      op.rethrowIfAborted()
      if (new URL(result.url).origin !== agent.identity.origin) fail("FORBIDDEN", "Page identity changed")
      requireGrant(session, "page.read", grant)
      if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
        fail("NOT_AUTHORIZED", "Site permission was revoked")
      return result
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
  }
  async function pageObserve(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    const grant = requireGrant(session, "page.observe")
    const op = trackOperation(session, signal, { grant, label: "page observation" })
    try {
      const { tabId, agent } = await pageTarget(session, params, op.signal, op.addOrigin)
      const snapshotOpts =
        params.includeSnapshot === true
          ? {
              includeSnapshot: true as const,
              ...(params.maxElements !== undefined ? { maxElements: Number(params.maxElements) } : {}),
            }
          : {}
      const assertAuthorized = () => {
        op.rethrowIfAborted()
        if (op.signal.aborted) fail("CANCELLED", "Observation cancelled")
        if (!sessions.has(session)) fail("DISCONNECTED", "The requesting document disconnected")
        requireGrant(session, "page.observe", grant)
        if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
          fail("NOT_AUTHORIZED", "Site permission was revoked")
        if (agents.get(agentKey(tabId, agent.identity.documentId)) !== agent)
          fail("FORBIDDEN", "The approved page navigated during observation")
      }
      assertAuthorized()
      const wantScreenshot = params.includeScreenshot !== false
      const observation = await requestAgent(
        agent,
        { v: VERSION, kind: "agent.observe", id: crypto.randomUUID(), ...(wantScreenshot ? {} : snapshotOpts) },
        decodeAgentObservation,
        op.signal,
      )
      if (new URL(observation.page.url).origin !== agent.identity.origin) fail("FORBIDDEN", "Page identity changed")
      assertAuthorized()
      if (!wantScreenshot) return observation
      if (observation.sensitiveFields) {
        const sensitiveObs =
          params.includeSnapshot === true
            ? await requestAgent(
                agent,
                { v: VERSION, kind: "agent.observe", id: crypto.randomUUID(), ...snapshotOpts },
                decodeAgentObservation,
                op.signal,
              )
            : observation
        assertAuthorized()
        return { ...sensitiveObs, screenshotSuppressedReason: "sensitive-fields" as const }
      }
      if (options.allowScreenshots === false || !options.capturePage) {
        const fallbackObs =
          params.includeSnapshot === true
            ? await requestAgent(
                agent,
                { v: VERSION, kind: "agent.observe", id: crypto.randomUUID(), ...snapshotOpts },
                decodeAgentObservation,
                op.signal,
              )
            : observation
        assertAuthorized()
        return { ...fallbackObs, screenshotSuppressedReason: "unavailable" as const }
      }
      const beforeCapture = await requestAgent(
        agent,
        { v: VERSION, kind: "agent.observe", id: crypto.randomUUID() },
        decodeAgentObservation,
        op.signal,
      )
      assertAuthorized()
      if (beforeCapture.sensitiveFields) {
        const sensitiveObs =
          params.includeSnapshot === true
            ? await requestAgent(
                agent,
                { v: VERSION, kind: "agent.observe", id: crypto.randomUUID(), ...snapshotOpts },
                decodeAgentObservation,
                op.signal,
              )
            : beforeCapture
        assertAuthorized()
        return { ...sensitiveObs, screenshotSuppressedReason: "sensitive-fields" as const }
      }
      if (agents.get(agentKey(tabId, agent.identity.documentId)) !== agent)
        fail("FORBIDDEN", "The approved page navigated during observation")
      let latestObservation = beforeCapture
      try {
        const screenshot = await options.capturePage(tabId, { signal: op.signal, assertAuthorized })
        assertAuthorized()
        if (agents.get(agentKey(tabId, agent.identity.documentId)) !== agent)
          fail("FORBIDDEN", "The approved page navigated during screenshot capture")
        if (screenshot.dataUrl.length > MAX_SCREENSHOT_CHARS)
          throw new BridgeError("PAYLOAD_TOO_LARGE", "Viewport image exceeds bridge limits")
        const afterCapture = await requestAgent(
          agent,
          { v: VERSION, kind: "agent.observe", id: crypto.randomUUID(), ...snapshotOpts },
          decodeAgentObservation,
          op.signal,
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
        const encodedScreenshot = decodeScreenshot({
          ...screenshot,
          width: screenshot.width ?? Math.round(afterCapture.viewport.width * afterCapture.viewport.devicePixelRatio),
          height: screenshot.height ?? Math.round(afterCapture.viewport.height * afterCapture.viewport.devicePixelRatio),
          pixelRatio:
            screenshot.width === undefined
              ? afterCapture.viewport.devicePixelRatio
              : screenshot.width / afterCapture.viewport.width,
        })
        const candidate = { ...afterCapture, screenshot: encodedScreenshot }
        // Check the combined response envelope size BEFORE decodeObservation so oversized
        // screenshot + snapshot combinations cleanly degrade to "too-large" instead of PROTOCOL.
        if (!boundedJson({ v: VERSION, kind: "result", id: "x".repeat(80), value: candidate }))
          throw new BridgeError("PAYLOAD_TOO_LARGE", "Viewport observation exceeds bridge limits")
        return decodeObservation(candidate)
      } catch (reason) {
        assertAuthorized()
        if (reason instanceof BridgeError && reason.code === "PAYLOAD_TOO_LARGE") {
          const snapshotFallback =
            params.includeSnapshot === true && latestObservation.snapshot === undefined
              ? await requestAgent(
                  agent,
                  { v: VERSION, kind: "agent.observe", id: crypto.randomUUID(), ...snapshotOpts },
                  decodeAgentObservation,
                  op.signal,
                )
              : latestObservation
          assertAuthorized()
          return { ...snapshotFallback, screenshotSuppressedReason: "too-large" as const }
        }
        if (reason instanceof BridgeError) throw reason
        const unavailableFallback =
          params.includeSnapshot === true && latestObservation.snapshot === undefined
            ? await requestAgent(
                agent,
                { v: VERSION, kind: "agent.observe", id: crypto.randomUUID(), ...snapshotOpts },
                decodeAgentObservation,
                op.signal,
              )
            : latestObservation
        assertAuthorized()
        return { ...unavailableFallback, screenshotSuppressedReason: "unavailable" as const }
      }
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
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
    const op = trackOperation(session, signal, { grant, label: "action" })
    try {
      const selectedTab =
        session.identity.kind === "ui" || session.identity.kind === "native" ? await options.activeTab() : undefined
      op.rethrowIfAborted()
      if (op.signal.aborted) fail("CANCELLED", "Request cancelled")
      const targetTabId = selectedTab ?? session.identity.tabId
      return await withTabTurn(targetTabId, op.signal, op.rethrowIfAborted, async () => {
        requireGrant(session, capability, grant)
        const { agent } = await pageTarget(
          session,
          selectedTab === undefined ? {} : { tabId: selectedTab },
          op.signal,
          op.addOrigin,
        )
        op.rethrowIfAborted()
        if (op.signal.aborted) fail("CANCELLED", "Request cancelled")
        requireGrant(session, capability, grant)
        if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
          fail("NOT_AUTHORIZED", "Site permission was revoked")
        const result = await requestAgent(
          agent,
          { v: VERSION, kind: "agent.action", id: crypto.randomUUID(), action },
          decodeActionResult,
          op.signal,
        )
        op.rethrowIfAborted()
        requireGrant(session, capability, grant)
        if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
          fail("NOT_AUTHORIZED", "Site permission was revoked")
        return result
      })
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
  }
  async function pageWait(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    const grant = requireGrant(session, "page.wait")
    const condition = decodeWaitCondition(params)
    const op = trackOperation(session, signal, { grant, label: "wait" })
    try {
      const { tabId, agent } = await pageTarget(session, {}, op.signal, op.addOrigin)
      op.rethrowIfAborted()
      requireGrant(session, "page.wait", grant)
      const waitBudget = Math.min(7_500, (condition.timeoutMs ?? browserSnapshotLimits.defaultWaitMs) + 1_500)
      if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
        fail("NOT_AUTHORIZED", "Site permission was revoked")
      const result = await requestAgent(
        agent,
        { v: VERSION, kind: "agent.wait", id: crypto.randomUUID(), condition },
        decodeWaitResult,
        op.signal,
        waitBudget,
      )
      op.rethrowIfAborted()
      if (agents.get(agentKey(tabId, agent.identity.documentId)) !== agent)
        fail("PAGE_CHANGED", "The approved page navigated during wait")
      requireGrant(session, "page.wait", grant)
      if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
        fail("NOT_AUTHORIZED", "Site permission was revoked")
      return result
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
  }
  async function pageNavigate(session: Session, params: Record<string, unknown>, signal: AbortSignal, expectedGrant?: Grant) {
    const grant = requireGrant(session, "page.navigate", expectedGrant)
    if (params.confirm !== true) fail("CONFIRMATION_REQUIRED", "Navigation requires explicit confirmation")
    const target = new URL(String(params.url))
    if (session.identity.kind === "web" && target.origin !== session.identity.origin)
      fail("FORBIDDEN", "Web navigation is limited to the approved origin")
    if ((session.identity.kind === "ui" || session.identity.kind === "native") && !isOriginAllowed(target.origin))
      fail("FORBIDDEN", "Navigation origin is not in the authorized site list")
    if (!options.navigatePage) fail("UNSUPPORTED", "Navigation is unavailable in this extension build")
    const op = trackOperation(session, signal, { grant, origins: [target.origin], label: "navigation" })
    try {
      if (!(await options.authorizeOrigin(target.origin))) fail("FORBIDDEN", "Navigation origin is not permitted")
      op.rethrowIfAborted()
      if ((session.identity.kind === "ui" || session.identity.kind === "native") && !isOriginAllowed(target.origin))
        fail("NOT_AUTHORIZED", "Site permission was revoked")
      requireGrant(session, "page.navigate", grant)
      const selectedTab =
        session.identity.kind === "ui" || session.identity.kind === "native" ? await options.activeTab() : undefined
      op.rethrowIfAborted()
      const targetTabId = selectedTab ?? session.identity.tabId
      return await withTabTurn(targetTabId, op.signal, op.rethrowIfAborted, async () => {
        requireGrant(session, "page.navigate", grant)
        if ((session.identity.kind === "ui" || session.identity.kind === "native") && !isOriginAllowed(target.origin))
          fail("NOT_AUTHORIZED", "Site permission was revoked")
        const { tabId, agent } = await pageTarget(
          session,
          selectedTab === undefined ? {} : { tabId: selectedTab },
          op.signal,
          op.addOrigin,
        )
        op.rethrowIfAborted()
        if (op.signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
        requireGrant(session, "page.navigate", grant)
        if ((session.identity.kind === "ui" || session.identity.kind === "native") && !isOriginAllowed(target.origin))
          fail("NOT_AUTHORIZED", "Site permission was revoked")
        if (session.identity.kind === "native" && !isOriginAllowed(agent.identity.origin))
          fail("NOT_AUTHORIZED", "Site permission was revoked")
        await options.navigatePage!(tabId, target.href)
        return { accepted: true as const, action: "navigate" as const, url: target.href }
      })
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
  }
  function parseHttpOrigin(rawUrl: string | undefined): string | undefined {
    if (!rawUrl) return undefined
    try {
      const parsed = new URL(rawUrl)
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined
    } catch {
      return undefined
    }
  }
  function resolveTabOrigin(entry: { url?: string; pendingUrl?: string } | undefined): string | undefined {
    if (!entry) return undefined
    const hasUrl = typeof entry.url === "string" && entry.url.length > 0
    const hasPending = typeof entry.pendingUrl === "string" && entry.pendingUrl.length > 0
    if (hasUrl) {
      const currentOrigin = parseHttpOrigin(entry.url)
      if (!currentOrigin) return undefined
      // Fail closed if the tab is actively navigating to a different origin or non-HTTP URL.
      if (hasPending) {
        const pendingOrigin = parseHttpOrigin(entry.pendingUrl)
        if (!pendingOrigin || pendingOrigin !== currentOrigin) return undefined
      }
      return currentOrigin
    }
    // Only fall back to pendingUrl when the tab has no committed url yet (for example, a newly created tab).
    return parseHttpOrigin(entry.pendingUrl)
  }
  async function assertTabFocusOrigin(
    session: Session,
    tabId: number,
    expectedOrigin?: string,
    onOriginResolved?: (origin: string) => void,
  ): Promise<string> {
    const rawTabs = await options.listTabs!()
    const match = rawTabs.find((entry) => entry.tabId === tabId)
    const origin = resolveTabOrigin(match)
    if (!origin) fail("FORBIDDEN", "Tab is outside the authorized origin policy")
    onOriginResolved?.(origin)
    if (expectedOrigin !== undefined && origin !== expectedOrigin)
      fail("TAB_CHANGED", "Tab origin changed during focus; list tabs again")
    if (session.identity.kind === "web" && origin !== session.identity.origin)
      fail("FORBIDDEN", "Web sessions can only focus tabs on their approved origin")
    if (session.identity.kind === "ui" || session.identity.kind === "native") {
      if (!isOriginAllowed(origin) || !(await options.authorizeOrigin(origin)))
        fail("FORBIDDEN", "Tab is outside the authorized origin policy")
      if (!isOriginAllowed(origin)) fail("NOT_AUTHORIZED", "Site permission was revoked")
    }
    return origin
  }
  async function tabsList(session: Session, signal: AbortSignal) {
    const grant = requireGrant(session, "tabs.read")
    if (!options.listTabs) fail("UNSUPPORTED", "Tab discovery is unavailable in this extension build")
    const op = trackOperation(session, signal, { grant, label: "tab listing" })
    try {
      const rawTabs = await options.listTabs()
      op.rethrowIfAborted()
      if (op.signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
      requireGrant(session, "tabs.read", grant)
      const authCache = new Map<string, boolean>()
      const isPermitted = async (origin: string) => {
        if (session.identity.kind === "web") return origin === session.identity.origin
        if (!isOriginAllowed(origin)) return false
        op.addOrigin(origin)
        const cached = authCache.get(origin)
        if (cached !== undefined) return cached && isOriginAllowed(origin)
        const allowed = await options.authorizeOrigin(origin)
        op.rethrowIfAborted()
        const stillAllowed = allowed && isOriginAllowed(origin)
        authCache.set(origin, stillAllowed)
        return stillAllowed
      }
      const tabs: BrowserTabSummary[] = []
      let truncated = false
      for (const entry of rawTabs) {
        if (!isBrowserTabId(entry.tabId)) continue
        const origin = resolveTabOrigin(entry)
        if (!origin || !(await isPermitted(origin))) continue
        if (tabs.length >= browserTabsLimits.maxListedTabs) {
          truncated = true
          break
        }
        tabs.push({
          tabId: entry.tabId,
          origin,
          title: (entry.title ?? "").replace(/\s+/g, " ").trim().slice(0, browserTabsLimits.maxTitleLength),
          active: Boolean(entry.active),
          ...(isBrowserTabId(entry.windowId) ? { windowId: entry.windowId } : {}),
        })
      }
      op.rethrowIfAborted()
      if (op.signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
      requireGrant(session, "tabs.read", grant)
      const filteredTabs = session.identity.kind === "web" ? tabs : tabs.filter((tab) => isOriginAllowed(tab.origin))
      return { tabs: filteredTabs, truncated }
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
  }
  async function tabsFocus(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    const grant = requireGrant(session, "tabs.control")
    if (!options.listTabs || !options.focusTab) fail("UNSUPPORTED", "Tab focus is unavailable in this extension build")
    const tabId = Number(params.tabId)
    const op = trackOperation(session, signal, { grant, label: "tab focus" })
    try {
      return await withTabTurn(tabId, op.signal, op.rethrowIfAborted, async () => {
        requireGrant(session, "tabs.control", grant)
        const origin = await assertTabFocusOrigin(session, tabId, undefined, op.addOrigin)
        op.rethrowIfAborted()
        if (op.signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
        requireGrant(session, "tabs.control", grant)
        await assertTabFocusOrigin(session, tabId, origin, op.addOrigin)
        op.rethrowIfAborted()
        if (op.signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
        requireGrant(session, "tabs.control", grant)
        if ((session.identity.kind === "ui" || session.identity.kind === "native") && !isOriginAllowed(origin))
          fail("NOT_AUTHORIZED", "Site permission was revoked")
        await options.focusTab!(tabId)
        op.rethrowIfAborted()
        if (op.signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
        requireGrant(session, "tabs.control", grant)
        const postTabs = await options.listTabs!()
        const postOrigin = resolveTabOrigin(postTabs.find((entry) => entry.tabId === tabId))
        if (postOrigin !== origin) fail("TAB_CHANGED", "Tab origin changed during focus; list tabs again")
        return { accepted: true as const, tabId, origin }
      })
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
  }
  async function tabsOpen(session: Session, params: Record<string, unknown>, signal: AbortSignal) {
    const grant = requireGrant(session, "tabs.control")
    if (params.confirm !== true) fail("CONFIRMATION_REQUIRED", "Opening a tab requires explicit confirmation")
    if (!options.openTab) fail("UNSUPPORTED", "Opening tabs is unavailable in this extension build")
    const target = new URL(String(params.url))
    if (session.identity.kind === "web" && target.origin !== session.identity.origin)
      fail("FORBIDDEN", "Web sessions can only open tabs on their approved origin")
    if ((session.identity.kind === "ui" || session.identity.kind === "native") && !isOriginAllowed(target.origin))
      fail("FORBIDDEN", "Target origin is not in the authorized site list")
    const op = trackOperation(session, signal, { grant, origins: [target.origin], label: "tab open" })
    try {
      if (!(await options.authorizeOrigin(target.origin))) fail("FORBIDDEN", "Target origin is not permitted")
      op.rethrowIfAborted()
      if (op.signal.aborted || !sessions.has(session)) fail("CANCELLED", "Request cancelled")
      if ((session.identity.kind === "ui" || session.identity.kind === "native") && !isOriginAllowed(target.origin))
        fail("NOT_AUTHORIZED", "Site permission was revoked")
      requireGrant(session, "tabs.control", grant)
      const opened = await options.openTab(target.href, params.active !== false)
      if (!isBrowserTabId(opened?.tabId)) fail("PROTOCOL", "Opened tab did not return a valid tab ID")
      return { accepted: true as const, tabId: opened.tabId, origin: target.origin }
    } catch (reason) {
      op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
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
    requireNotPaused(session)
    if (agents.get(agentKey(agent.identity.tabId, agent.identity.documentId)) !== agent)
      fail("DOCUMENT_CHANGED", "The editor document is no longer connected")
    if (!(await options.authorizeOrigin(session.identity.origin))) fail("NOT_AUTHORIZED", "Browser website access was revoked")
    if (signal.aborted || !sessions.has(session)) fail("CANCELLED", "Editor request expired or was cancelled")
    requireNotPaused(session)
    if (agents.get(agentKey(agent.identity.tabId, agent.identity.documentId)) !== agent)
      fail("DOCUMENT_CHANGED", "The editor document is no longer connected")
    if (
      invalidatedTabs.has(agent.identity.tabId) ||
      revokedGrantIds.has(grant.id) ||
      !grants.includes(grant) ||
      grant.expiresAt <= Date.now()
    )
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
    let commitDispatched = false
    const op = trackOperation(session, signal, { label: "editor operation" })
    try {
      const opSignal = op.signal
      const { agent, descriptor, reference } = await editorTarget(session, opSignal)
      if (!descriptor.capabilities.includes(method))
        fail("UNSUPPORTED", "This adapter does not support the requested editor capability")
      if (request.params.reference && !sameReference(request.params.reference as unknown as EditorReference, reference))
        fail("DOCUMENT_CHANGED", "The editor reference is no longer current")
      const grant = grants.find(
        (item) =>
          !revokedGrantIds.has(item.id) &&
          item.key === session.identity.key &&
          item.expiresAt > Date.now() &&
          item.capabilities.includes(method) &&
          item.editor?.id === reference.adapterId &&
          item.editor.version === reference.adapterVersion,
      )
      if (!grant) fail("NOT_AUTHORIZED", "Approve the current editor adapter in the extension first")
      op.entry.grant = grant
      const guard = async () => {
        op.rethrowIfAborted()
        await editorGuard(session, agent, grant, opSignal)
        op.rethrowIfAborted()
      }
      const revalidateTarget = async () => {
        const target = await editorTarget(session, opSignal)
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
        const context = await invokeEditor({ ...operation(1_500), phase: "check", write }, opSignal)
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
          opSignal,
        )
        await revalidateTarget()
        await guard()
        if (unknownEditors.has(reference.instanceId))
          fail("EDITOR_RESULT_UNKNOWN", "Previous editor write outcome is unknown; reread before editing")
        const prepared = await invokeEditor({ ...operation(1_500), phase: "prepare", write: checked }, opSignal)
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
        let written: unknown
        try {
          written = await withTabTurn(reference.tabId, opSignal, op.rethrowIfAborted, async () => {
            const key = agentKey(reference.tabId, reference.documentId)
            if (editorCalls.has(key) || editorCalls.size >= 8) fail("BUSY", "Editor is handling another request")
            await guard()
            if (editorCalls.has(key) || editorCalls.size >= 8) fail("BUSY", "Editor is handling another request")
            // Mint the short-lived commit message after acquiring the per-tab turn so queueing never burns its TTL.
            const commit = decodeEditorCommit({ ...operation(500), method, write: checked, commit: prepared })
            const message = { v: VERSION, kind: "agent.editor.commit", id: crypto.randomUUID(), operation: commit } as const
            if (!boundedJson(message)) fail("PAYLOAD_TOO_LARGE", "Editor context exceeds the bridge limit")
            const lease = Symbol()
            editorCalls.set(key, lease)
            commitDispatched = true
            try {
              return await requestAgent(agent, message, (value) => value, signal)
            } finally {
              if (editorCalls.get(key) === lease) editorCalls.delete(key)
            }
          })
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
              "PAUSED",
            ].includes(error.code)
          )
            throw error
          if (!commitDispatched) throw error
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
            await invokeEditor({ ...operation(1_500), method: "editor.state.read" }, opSignal),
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
        result = await invokeEditor({ ...operation(1_500), method }, opSignal)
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
    } catch (reason) {
      if (!commitDispatched) op.rethrowIfAborted()
      throw reason
    } finally {
      op.dispose()
    }
  }

  async function handle(session: Session, request: Request, signal: AbortSignal): Promise<unknown> {
    await ready
    if (!sessions.has(session) || signal.aborted) fail("CANCELLED", "Request cancelled")
    const { method, params } = request
    const isDiscoveryMethod = method === "bridge.info" || method === "bridge.capabilities"
    const startPauseSeq = pauseSeq
    if (!isDiscoveryMethod && session.identity.kind !== "ui") requireNotPaused(session)
    const actionGrant =
      method === "page.click" ||
      method === "page.scroll" ||
      method === "page.type" ||
      method === "page.keypress" ||
      method === "page.navigate"
        ? requireGrant(session, method)
        : undefined
    if (!isDiscoveryMethod && session.identity.kind === "web" && !(await options.authorizeOrigin(session.identity.origin)))
      fail("FORBIDDEN", "Browser website access is unavailable")
    // Guard the pre-dispatch authorizeOrigin await so a pause+resume cycle cannot let a pre-pause request proceed.
    if (!isDiscoveryMethod && session.identity.kind !== "ui" && (paused || pauseSeq !== startPauseSeq))
      fail("PAUSED", "Browser Agent automation was paused in the extension")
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
        return {
          version: VERSION,
          epoch,
          instance: options.instance,
          context: session.identity.kind,
        }
      case "bridge.capabilities":
        return { capabilities: supportedCapabilities(session) }
      case "workspace.get": {
        if (!options.workspace) fail("UNSUPPORTED", "Workspace state is not configured in this extension build")
        requireCapability(session, "workspace.read")
        const name = await options.workspace()
        requireCapability(session, "workspace.read")
        return { name }
      }
      case "workspace.set":
        requireUI(session)
        if (!options.setWorkspace) fail("UNSUPPORTED", "Workspace updates are not configured in this extension build")
        return serial(async () => {
          if (signal.aborted) fail("CANCELLED", "Request cancelled")
          const name = String(params.name).trim()
          await options.setWorkspace!(name)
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
          params.target !== undefined
            ? {
                action: "click",
                target: params.target as BrowserElementTarget,
                ...(params.confirm === undefined ? {} : { confirm: params.confirm as boolean }),
              }
            : {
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
            ...(params.target === undefined ? {} : { target: params.target as BrowserElementTarget }),
            ...(params.confirm === undefined ? {} : { confirm: params.confirm as boolean }),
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
      case "page.wait":
        return pageWait(session, params, signal)
      case "tabs.list":
        return tabsList(session, signal)
      case "tabs.focus":
        return tabsFocus(session, params, signal)
      case "tabs.open":
        return tabsOpen(session, params, signal)
      case "sites.list":
        requireUI(session)
        return { staticOrigins: [...options.policy.origins], dynamicOrigins: [...dynamicOrigins] }
      case "sites.allow":
        requireUI(session)
        return serial(async () => {
          if (signal.aborted) fail("CANCELLED", "Request cancelled")
          const origin = String(params.origin)
          if (!isBrowserDynamicOrigin(origin)) fail("INVALID_INPUT", "Invalid site origin")
          if (!(await options.authorizeOrigin(origin)))
            fail("FORBIDDEN", "Grant browser host permission for this site before enabling it")
          if (signal.aborted) fail("CANCELLED", "Request cancelled")
          if (options.policy.origins.includes(origin) || (dynamicOrigins.has(origin) && !revokedDynamicOrigins.has(origin)))
            return { origin, added: false }
          const next = [...new Set([...liveDynamicOrigins(), origin])]
          if (next.length > browserTabsLimits.maxDynamicOrigins) fail("BUSY", "Revoke an existing dynamic site origin first")
          await options.saveDynamicOrigins?.(next)
          for (const stale of [...revokedDynamicOrigins]) dynamicOrigins.delete(stale)
          revokedDynamicOrigins.clear()
          pendingPermissionRevokes.delete(origin)
          dynamicOriginsDirty = false
          dynamicOrigins.add(origin)
          grantRevision++
          changed("access")
          return { origin, added: true }
        })
      case "sites.revoke":
        requireUI(session)
        return serial(async () => {
          if (signal.aborted) fail("CANCELLED", "Request cancelled")
          const origin = String(params.origin)
          if (options.policy.origins.includes(origin))
            fail("FORBIDDEN", "Static origins configured in bridge-policy.ts cannot be revoked dynamically")
          const wasDynamic = dynamicOrigins.has(origin)
          const hadPendingPermRevoke = pendingPermissionRevokes.has(origin)
          if (wasDynamic) {
            revokedDynamicOrigins.add(origin)
            // Record pending host-permission removal immediately so another site's successful saveDynamicOrigins
            // cannot erase the need to revoke Chrome host permission for this origin.
            if (options.revokeOriginPermission) pendingPermissionRevokes.add(origin)
          }
          const affectedGrants = grants.filter((g) => g.origin === origin)
          const affectedKeys = new Set(affectedGrants.map((g) => g.key))
          for (const g of affectedGrants) revokedGrantIds.add(g.id)
          for (const approval of editorApprovals.values())
            if (affectedKeys.has(approval.session.identity.key) || approval.session.identity.origin === origin)
              approval.finish(new BridgeError("NOT_AUTHORIZED", "Site permission was revoked"))
          abortOpsForPredicate(
            (op) => affectedKeys.has(op.session.identity.key) || opMatchesOrigin(op, (candidate) => candidate === origin),
            "NOT_AUTHORIZED",
          )
          const needsDynamicPersist = wasDynamic || revokedDynamicOrigins.has(origin) || dynamicOriginsDirty
          if (needsDynamicPersist) {
            const nextDynamic = liveDynamicOrigins()
            if (options.saveDynamicOrigins) {
              try {
                await options.saveDynamicOrigins(nextDynamic)
                for (const stale of [...revokedDynamicOrigins]) dynamicOrigins.delete(stale)
                revokedDynamicOrigins.clear()
                dynamicOriginsDirty = false
              } catch (error) {
                dynamicOriginsDirty = true
                grantRevision++
                changed("access")
                throw error
              }
            } else {
              for (const stale of [...revokedDynamicOrigins]) dynamicOrigins.delete(stale)
              revokedDynamicOrigins.clear()
              dynamicOriginsDirty = false
            }
          }
          if (affectedGrants.length > 0 || persistenceDirty) {
            const nextGrants = grants.filter((g) => g.origin !== origin && !revokedGrantIds.has(g.id))
            await persistRevocation(nextGrants, paused)
          }
          if ((wasDynamic || hadPendingPermRevoke) && options.revokeOriginPermission) {
            try {
              await options.revokeOriginPermission(origin)
              pendingPermissionRevokes.delete(origin)
            } catch (error) {
              pendingPermissionRevokes.add(origin)
              grantRevision++
              changed("access")
              throw error
            }
          }
          if (wasDynamic || hadPendingPermRevoke || affectedGrants.length > 0) {
            grantRevision++
            changed("access")
          }
          return { origin, removed: wasDynamic || hadPendingPermRevoke }
        })
      case "control.state": {
        requireUI(session)
        let web = 0
        let native = 0
        let ui = 0
        let pendingRequests = 0
        for (const item of sessions) {
          if (item.identity.kind === "web") web++
          else if (item.identity.kind === "native") native++
          else if (item.identity.kind === "ui") ui++
          pendingRequests += item.pending.size
        }
        return {
          paused,
          activeSessions: { web, native, ui },
          activeGrants: grants.filter((g) => g.expiresAt > Date.now()).length,
          pendingRequests,
          ...(lastActivity ? { lastActivity } : {}),
        }
      }
      case "control.pause": {
        requireUI(session)
        const nextPaused = params.paused === true
        const myPauseSeq = ++pauseSeq
        if (nextPaused) {
          paused = true
          pauseChangedDuringLoad = true
          abortOpsForPredicate((op) => op.session.identity.kind !== "ui", "PAUSED")
          for (const approval of editorApprovals.values())
            approval.finish(new BridgeError("PAUSED", "Browser Agent automation was paused in the extension"))
          // Notify other extension UI windows immediately once pause takes effect in memory,
          // even if persistence subsequently fails.
          grantRevision++
          changed("access")
        }
        return serial(async () => {
          const nextGrants = liveGrants()
          if (nextPaused) {
            await persistRevocation(nextGrants, true)
          } else {
            if (myPauseSeq !== pauseSeq) fail("PAUSED", "A newer pause superseded resume")
            await persistRevocation(nextGrants, false)
            if (myPauseSeq !== pauseSeq) fail("PAUSED", "A newer pause superseded resume")
            paused = false
            pauseChangedDuringLoad = true
            grantRevision++
            changed("access")
          }
          return { paused }
        })
      }
      case "control.revokeAll":
        requireUI(session)
        return serial(async () => {
          const revokedGrants = grants.length
          let disconnectedSessions = 0
          revokeEpoch++
          for (const g of grants) revokedGrantIds.add(g.id)
          for (const approval of editorApprovals.values())
            approval.finish(new BridgeError("NOT_AUTHORIZED", "All access was revoked in the extension"))
          abortOpsForPredicate(() => true, "NOT_AUTHORIZED")
          for (const item of [...sessions]) {
            if (item.identity.kind === "web" || item.identity.kind === "native") {
              disconnectedSessions++
              item.dispose()
            }
          }
          await persistRevocation([], paused)
          grantRevision++
          changed("access")
          return { revokedGrants, disconnectedSessions }
        })
      case "access.status": {
        if (session.identity.kind !== "web") fail("FORBIDDEN", "Only a Web document checks access request status")
        cleanupApprovals()
        const id = String(params.id)
        const pending = approvals.get(id)
        if (pending && pending.session === session) return { id, status: "pending" as const }
        const outcome = session.requestOutcomes.get(id)
        if (outcome === "granted") {
          // Verify the resulting grant is still live; if it was revoked or expired after approval, never report granted.
          const stillLive =
            !persistenceDirty &&
            !invalidatedTabs.has(session.identity.tabId) &&
            grants.some(
              (g) => g.id === id && !revokedGrantIds.has(g.id) && g.key === session.identity.key && g.expiresAt > Date.now(),
            )
          return { id, status: stillLive ? ("granted" as const) : ("expired" as const) }
        }
        return { id, status: outcome ?? ("expired" as const) }
      }
      case "access.request": {
        if (session.identity.kind !== "web") fail("FORBIDDEN", "Only a Web document requests access")
        const requested = params.capabilities as Capability[]
        if (requested.includes("workspace.read") && !options.workspace)
          fail("UNSUPPORTED", "Workspace state is not configured in this extension build")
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
        scheduleApprovalExpiry(requestValue.id, requestValue.expiresAt)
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
            const candidate = liveGrants().filter((g) => g.expiresAt > Date.now() && g.key !== entry.session.identity.key)
            if (candidate.length >= 64) fail("BUSY", "Revoke an existing grant first")
            candidate.push({ ...entry.request, key: entry.session.identity.key, expiresAt: Date.now() + 3_600_000 })
            await persist(candidate, paused)
            // Permission removal clears live receipts immediately, even during persistence.
            if (
              revokeEpoch !== startRevokeEpoch ||
              grants !== previous ||
              !sessions.has(entry.session) ||
              invalidatedTabs.has(entry.request.tabId)
            ) {
              await persistRevocation(liveGrants(), paused)
              fail("EXPIRED", "The requesting document or permission changed")
            }
            grants = candidate
            revokedGrantIds.clear()
            recordRequestOutcome(entry.session, entry.request.id, "granted")
            grantRevision++
            for (const approval of editorApprovals.values())
              if (!grants.includes(approval.grant))
                approval.finish(new BridgeError("NOT_AUTHORIZED", "Editor approval was replaced"))
            abortOpsForPredicate((op) => op.grant !== undefined && !grants.includes(op.grant), "NOT_AUTHORIZED")
          } else {
            recordRequestOutcome(entry.session, entry.request.id, "denied")
          }
          clearApprovalTimer(String(params.id))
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
          if (revoked) {
            revokedGrantIds.add(revoked.id)
            revokeEpoch++
            for (const approval of editorApprovals.values())
              if (approval.session.identity.key === revoked.key)
                approval.finish(new BridgeError("NOT_AUTHORIZED", "Editor access was revoked"))
            abortOpsForPredicate((op) => op.session.identity.key === revoked.key, "NOT_AUTHORIZED")
          }
          const nextGrants = grants.filter((g) => g.id !== params.id && !revokedGrantIds.has(g.id))
          await persistRevocation(nextGrants, paused)
          if (revoked) grantRevision++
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
      // Packaged extension UI fans out up to 5 read RPCs per revision refresh; allow 90 burst / 20s refill
      // while remaining bounded by uiGlobalTokens (120 burst / 100s refill).
      session.tokens = Math.min(90, session.tokens + Math.max(0, now - session.tokenAt) / 50)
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
    attachSession(port, identity)
  }
  function attachNative(port: Port, hostId: string) {
    if (closed || !isBrowserNativeHostName(hostId) || (nativeHostMap !== undefined && !nativeHostMap.has(hostId))) {
      port.disconnect()
      return
    }
    attachSession(port, {
      kind: "native",
      key: `native:${hostId}`,
      origin: `native://${hostId}`,
      tabId: -1,
      documentId: "",
    })
  }
  function attachSession(port: Port, identity: Identity) {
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
      tokens: identity.kind === "ui" ? 90 : 30,
      tokenAt: Date.now(),
      dirty: new Set(),
      flushing: false,
      requestOutcomes: new Map(),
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
          clearApprovalTimer(id)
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
        if (message.topic !== "workspace" || (options.workspace && granted(session, "workspace.read")))
          queue(session, message.topic)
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
      const trackActivity = ![
        "bridge.info",
        "bridge.capabilities",
        "access.status",
        "control.state",
        "sites.list",
        "access.pending",
        "access.grants",
        "editor.write.pending",
      ].includes(message.method)
      void handle(session, message, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) fail("CANCELLED", "Request deadline elapsed or caller cancelled")
          if (trackActivity) {
            lastActivity = {
              method: message.method,
              context: identity.kind as "ui" | "web" | "native",
              outcome: "ok",
              at: Date.now(),
            }
          }
          send(session, { v: VERSION, kind: "result", id: message.id, value: result })
        })
        .catch((reason: unknown) => {
          if (trackActivity) {
            const rawCode = reason instanceof BridgeError ? reason.code : "INTERNAL"
            lastActivity = {
              method: message.method,
              context: identity.kind as "ui" | "web" | "native",
              outcome: "error",
              code: /^[A-Z0-9_]{1,48}$/.test(rawCode) ? rawCode : "UNKNOWN",
              at: Date.now(),
            }
          }
          error(session, message.id, reason)
        })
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
  function revokeAll() {
    revokeEpoch++
    revokedDuringLoad = true
    for (const g of grants) revokedGrantIds.add(g.id)
    for (const approval of editorApprovals.values())
      approval.finish(new BridgeError("NOT_AUTHORIZED", "Editor access was revoked"))
    abortOpsForPredicate(() => true, "NOT_AUTHORIZED")
    return serial(async () => {
      await ready
      for (const g of grants) revokedGrantIds.add(g.id)
      if (dynamicOrigins.size > 0 || dynamicOriginsDirty) {
        let changedOrigins = false
        for (const origin of [...dynamicOrigins]) {
          if (!(await options.authorizeOrigin(origin))) {
            revokedDynamicOrigins.add(origin)
            changedOrigins = true
          }
        }
        if (changedOrigins || dynamicOriginsDirty) {
          const nextDynamic = liveDynamicOrigins()
          if (options.saveDynamicOrigins) {
            try {
              await options.saveDynamicOrigins(nextDynamic)
              for (const stale of [...revokedDynamicOrigins]) dynamicOrigins.delete(stale)
              revokedDynamicOrigins.clear()
              dynamicOriginsDirty = false
            } catch (error) {
              dynamicOriginsDirty = true
              grantRevision++
              changed("access")
              throw error
            }
          } else {
            for (const stale of [...revokedDynamicOrigins]) dynamicOrigins.delete(stale)
            revokedDynamicOrigins.clear()
            dynamicOriginsDirty = false
          }
        }
      }
      await persistRevocation([], paused)
      grantRevision++
      changed("access")
    })
  }
  function revokeOriginPatterns(patterns: readonly string[]) {
    if (!patterns.length) return revokeAll()
    const matchers: Array<(origin: string) => boolean> = []
    for (const pattern of patterns) {
      if (typeof pattern !== "string") return revokeAll()
      const compiled = compileOriginPattern(pattern)
      if (compiled === "all") return revokeAll()
      matchers.push(compiled)
    }
    const matchesOrigin = (origin: string) => matchers.some((match) => match(origin))
    const revokeLive = () => {
      let matched = false
      for (const g of grants) {
        if (matchesOrigin(g.origin) && !revokedGrantIds.has(g.id)) {
          revokedGrantIds.add(g.id)
          matched = true
        }
      }
      if (matched) revokeEpoch++
      for (const approval of editorApprovals.values()) {
        if (matchesOrigin(approval.session.identity.origin))
          approval.finish(new BridgeError("NOT_AUTHORIZED", "Site permission was revoked"))
      }
      abortOpsForPredicate((op) => opMatchesOrigin(op, matchesOrigin), "NOT_AUTHORIZED")
      for (const session of [...sessions]) {
        if (session.identity.kind === "web" && matchesOrigin(session.identity.origin)) session.dispose()
      }
      return matched
    }
    const syncChanged = revokeLive()
    return serial(async () => {
      await ready
      const grantsChanged = syncChanged || revokeLive()
      let changedOrigins = false
      for (const origin of [...dynamicOrigins]) {
        if (matchesOrigin(origin) && !(await options.authorizeOrigin(origin))) {
          revokedDynamicOrigins.add(origin)
          changedOrigins = true
        }
      }
      if (changedOrigins || dynamicOriginsDirty) {
        const nextDynamic = liveDynamicOrigins()
        if (options.saveDynamicOrigins) {
          try {
            await options.saveDynamicOrigins(nextDynamic)
            for (const stale of [...revokedDynamicOrigins]) dynamicOrigins.delete(stale)
            revokedDynamicOrigins.clear()
            dynamicOriginsDirty = false
          } catch (error) {
            dynamicOriginsDirty = true
            grantRevision++
            changed("access")
            throw error
          }
        } else {
          for (const stale of [...revokedDynamicOrigins]) dynamicOrigins.delete(stale)
          revokedDynamicOrigins.clear()
          dynamicOriginsDirty = false
        }
      }
      if (grantsChanged || persistenceDirty) {
        const nextGrants = grants.filter((g) => !matchesOrigin(g.origin) && !revokedGrantIds.has(g.id))
        await persistRevocation(nextGrants, paused)
        grantRevision++
        changed("access")
      } else if (changedOrigins) {
        grantRevision++
        changed("access")
      }
    })
  }
  return {
    attach,
    attachNative,
    workspaceChanged: () => changed("workspace"),
    invalidateTab(tabId: number) {
      for (const g of grants) if (g.tabId === tabId) revokedGrantIds.add(g.id)
      for (const session of [...sessions]) if (session.identity.tabId === tabId) session.dispose()
      invalidatedTabs.add(tabId)
      // Browser navigation bursts share one pending write instead of growing a promise queue.
      invalidation ??= serial(async () => {
        await ready
        while (invalidatedTabs.size) {
          const batch = new Set(invalidatedTabs)
          invalidatedTabs.clear()
          for (const g of grants) if (batch.has(g.tabId)) revokedGrantIds.add(g.id)
          const nextGrants = grants.filter((g) => !batch.has(g.tabId) && !revokedGrantIds.has(g.id))
          if (nextGrants.length !== grants.length || persistenceDirty) {
            const removedAny = nextGrants.length !== grants.length
            await persistRevocation(nextGrants, paused)
            if (removedAny) grantRevision++
            changed("access")
          }
        }
      }).finally(() => {
        invalidation = undefined
      })
      return invalidation
    },
    revokeAll,
    revokeOriginPatterns,
    close() {
      closed = true
      for (const timer of approvalTimers.values()) clearTimeout(timer)
      approvalTimers.clear()
      for (const session of [...sessions]) session.dispose()
    },
    // Bounded counters aid tests/diagnostics without exposing document or payload data.
    counts: () => ({ sessions: sessions.size, approvals: approvals.size, reads: agentCalls.size, buckets: buckets.size }),
  }
}
