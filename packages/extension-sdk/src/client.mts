export type {
  EditorContent,
  EditorReference,
  EditorSelection,
  EditorState,
  EditorWriteApproval,
  EditorWriteInput,
  EditorWriteResult,
} from "@browser-client/browser-agent"
import { isBrowserNativeHostName, validEditorWriteInput } from "@browser-client/browser-agent"
import {
  BridgeError,
  createNativeMessageDecoder,
  decodeResult,
  decodeSnapshot,
  editorMethod,
  editorWriteMethod,
  encodeNativeMessageFrame,
  identifier,
  isBridgeErrorCode,
  PORT_NAME,
  readBridgeError,
  record,
  sanitizeBridgeErrorMessage,
  snapshotBoundedJson,
  topic,
  VERSION,
} from "./protocol.mts"
import type { Json, Method, Methods, Port, Topic } from "./protocol.mts"
export {
  BridgeError,
  bridgeErrorCodes,
  bridgeErrorLimits,
  formatSafeBridgeErrorSummary,
  isBridgeErrorCode,
  sanitizeBridgeErrorMessage,
} from "./protocol.mts"
export type {
  AccessRequest,
  AgentPageObservation,
  BridgeErrorCode,
  BrowserControlPauseResult,
  BrowserControlRevokeAllResult,
  BrowserControlState,
  BrowserElementTarget,
  BrowserSessionActivity,
  BrowserSiteAllowResult,
  BrowserSiteOriginsResult,
  BrowserSiteRevokeResult,
  BrowserTabFocusResult,
  BrowserTabOpenResult,
  BrowserTabsListResult,
  BrowserTabSummary,
  BrowserWaitCondition,
  BrowserWaitResult,
  Capability,
  InteractiveElementSnapshot,
  PageAction,
  PageActionResult,
  PageInfo,
  PageInteractiveSnapshot,
  PageObservation,
  PageObserveOptions,
  PageScreenshot,
  PageViewport,
  SafeBridgeErrorSummary,
} from "./protocol.mts"

export type ConnectionState = "disconnected" | "connecting" | "connected" | "closed"
export type ClientDiagnosticEvent =
  | { type: "state"; from: ConnectionState; to: ConnectionState }
  | { type: "epoch"; changes: number }
  | { type: "request"; method: Method; status: "ok" | "error"; durationMs: number; code?: string }

export interface ClientDiagnostics {
  state: ConnectionState
  requests: number
  pending: number
  connectionWaiters: number
  subscriptions: number
  reconnectAttempts: number
  workerEpochChanges: number
  completedRequests: number
  failedRequests: number
  timedOutRequests: number
  cancelledRequests: number
  rateLimitedRequests: number
  editorConflictCount: number
  editorUnknownOutcomeCount: number
  unknownEditorCount: number
}

export interface ClientOptions {
  connect: () => Port
  timeoutMs?: number
  reconnect?: boolean
  /** Optional local diagnostic sink. Events never include page content, screenshots, URLs or payloads. */
  onDiagnostic?: (event: ClientDiagnosticEvent) => void | Promise<void>
}
type Pending = {
  method: Method
  editorRef?: string
  sentSeq: number
  startedAt: number
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  abort?: () => void
}
function sanitizeDiagnosticCode(code: string | undefined): string | undefined {
  if (code === undefined) return undefined
  return isBridgeErrorCode(code) ? code : "UNKNOWN"
}
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every((key) => keys.includes(key))
}
function toLocalConnectError(error: unknown, fallbackMessage: string): Error {
  if (readBridgeError(error)) return error as Error
  if (error !== null && typeof error === "object") {
    try {
      const desc = Object.getOwnPropertyDescriptor(error, "message")
      if (desc && "value" in desc && typeof desc.value === "string") {
        // Keep unstructured transport errors as plain Error (never BridgeError) so local
        // callers can inspect them without promoting raw text into structured MCP summaries.
        return new Error(desc.value)
      }
    } catch {
      return new BridgeError("UNAVAILABLE", fallbackMessage)
    }
  }
  return new BridgeError("UNAVAILABLE", fallbackMessage)
}
function snapshotParams(params: unknown): unknown {
  if (!record(params)) return params
  const normalized = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined))
  try {
    return structuredClone(normalized)
  } catch {
    throw new BridgeError("PROTOCOL", "Request parameters cannot be cloned")
  }
}
function editorRefKey(value: unknown): string | undefined {
  if (!record(value)) return undefined
  const { adapterId, adapterVersion, tabId, documentId, origin, instanceId } = value
  if (
    typeof adapterId !== "string" ||
    !Number.isSafeInteger(adapterVersion) ||
    !Number.isSafeInteger(tabId) ||
    typeof documentId !== "string" ||
    typeof origin !== "string" ||
    typeof instanceId !== "string"
  )
    return undefined
  return JSON.stringify([adapterId, adapterVersion, tabId, documentId, origin, instanceId])
}
export function createClient(options: ClientOptions) {
  let port: Port | undefined
  let binding: { receive(value: unknown): void; disconnected(): void } | undefined
  let workerEpoch: string | undefined
  let lastEpoch: string | undefined
  let workerEpochChanges = 0
  let completedRequests = 0
  let failedRequests = 0
  let timedOutRequests = 0
  let cancelledRequests = 0
  let rateLimitedRequests = 0
  let editorConflictCount = 0
  let editorUnknownOutcomeCount = 0
  let connecting: Promise<void> | undefined
  let state: ConnectionState = "disconnected"
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let attempts = 0
  let counter = 0
  let logicalSeq = 0
  let requests = 0
  let observedConnection: Promise<void> | undefined
  const connectionWaiters = new Set<{ resolve(): void; reject(error: Error): void }>()
  const prefix = crypto.randomUUID().replaceAll("-", "")
  const pending = new Map<string, Pending>()
  const subscriptions = new Map<Topic, Set<(value: Json) => void>>()
  const revisions = new Map<Topic, { epoch: string; revision: number }>()
  const lastSnapshots = new Map<Topic, Json>()
  const states = new Set<(value: ConnectionState) => void>()
  const unknownEditors = new Map<string, number>()
  function getState(): ConnectionState {
    return state
  }
  function emitDiagnostic(event: ClientDiagnosticEvent) {
    if (!options.onDiagnostic) return
    try {
      const result = options.onDiagnostic(event)
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        void Promise.resolve(result).catch(() => {
          /* Async diagnostic observer failures cannot break routing. */
        })
      }
    } catch {
      /* Diagnostic observers cannot break routing. */
    }
  }
  function notifyState(next: ConnectionState) {
    const previous = state
    state = next
    if (previous !== next) emitDiagnostic({ type: "state", from: previous, to: next })
    for (const listener of states) {
      try {
        listener(next)
      } catch {
        /* Observer errors cannot break routing. */
      }
    }
  }
  function editorRetryHint(method: Method) {
    return editorMethod(method) && editorWriteMethod(method)
      ? " Editor write outcome may be unknown. Reread before editing again."
      : ""
  }
  function recordFailure(method: Method, error: unknown, startedAt: number) {
    const code = readBridgeError(error)?.code
    failedRequests++
    if (code === "TIMEOUT") timedOutRequests++
    else if (code === "CANCELLED") cancelledRequests++
    else if (code === "RATE_LIMITED" || code === "BUSY") rateLimitedRequests++
    if (code === "REVISION_CONFLICT" || code === "SELECTION_CONFLICT") editorConflictCount++
    emitDiagnostic({
      type: "request",
      method,
      status: "error",
      durationMs: Math.max(0, Date.now() - startedAt),
      code: sanitizeDiagnosticCode(code),
    })
  }
  function settle(id: string, value: unknown, error?: Error) {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.abort?.()
    if (error) {
      const snapshot = readBridgeError(error)
      const write = editorMethod(entry.method) && editorWriteMethod(entry.method)
      const hint = editorRetryHint(entry.method)
      const unknown =
        write &&
        snapshot !== undefined &&
        ["EDITOR_RESULT_UNKNOWN", "UNKNOWN", "TIMEOUT", "CANCELLED", "DISCONNECTED", "CLOSED", "PROTOCOL"].includes(
          snapshot.code,
        )
      if (unknown) editorUnknownOutcomeCount++
      if (unknown && entry.editorRef) unknownEditors.set(entry.editorRef, ++logicalSeq)
      recordFailure(entry.method, error, entry.startedAt)
      entry.reject(
        hint &&
          snapshot !== undefined &&
          ["UNKNOWN", "TIMEOUT", "CANCELLED", "DISCONNECTED", "CLOSED", "PROTOCOL"].includes(snapshot.code)
          ? new BridgeError(snapshot.code, snapshot.message + hint)
          : error,
      )
    } else {
      completedRequests++
      emitDiagnostic({
        type: "request",
        method: entry.method,
        status: "ok",
        durationMs: Math.max(0, Date.now() - entry.startedAt),
      })
      if (entry.method === "editor.state.read" || entry.method === "editor.content.read") {
        const clearIfFresh = (key: string | undefined) => {
          if (!key) return
          const unknownSince = unknownEditors.get(key)
          if (unknownSince !== undefined && entry.sentSeq > unknownSince) unknownEditors.delete(key)
        }
        clearIfFresh(entry.editorRef)
        const refKey = record(value) ? editorRefKey(value.reference) : undefined
        clearIfFresh(refKey)
      }
      entry.resolve(value)
    }
  }
  function schedule() {
    if (!options.reconnect || !subscriptions.size || state === "closed" || reconnectTimer || attempts >= 5) return
    const wait = Math.min(1000 * 2 ** attempts++, 16_000) * (0.8 + Math.random() * 0.4)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void connect().catch(schedule)
    }, wait)
  }
  function detach(error: Error) {
    const old = port
    const oldBinding = binding
    port = undefined
    binding = undefined
    workerEpoch = undefined
    if (old) {
      try {
        if (oldBinding) old.onMessage.removeListener(oldBinding.receive)
      } catch {
        /* Reload can invalidate event objects too. */
      }
      try {
        if (oldBinding) old.onDisconnect.removeListener(oldBinding.disconnected)
      } catch {
        /* Still settle all local waiting below. */
      }
      try {
        old.disconnect()
      } catch {
        /* Already disconnected. */
      }
    }
    for (const id of [...pending.keys()]) settle(id, undefined, error)
    revisions.clear()
    lastSnapshots.clear()
    if (state !== "closed") {
      notifyState("disconnected")
      schedule()
    }
  }
  function disconnected() {
    detach(new BridgeError("DISCONNECTED", "Extension connection closed; reconnect to obtain a fresh snapshot"))
  }
  function receive(raw: unknown) {
    try {
      const snap = snapshotBoundedJson(raw)
      if (!snap.ok || !record(snap.value) || snap.value.v !== VERSION) {
        detach(new BridgeError("PROTOCOL", "Invalid extension response"))
        return
      }
      const value = snap.value
      const kind = value.kind
      if (kind === "result" || kind === "error") {
        const id = value.id
        if (!identifier(id)) {
          detach(new BridgeError("PROTOCOL", "Invalid response envelope"))
          return
        }
        if (kind === "result" && hasExactKeys(value, ["v", "kind", "id", "value"]) && Object.hasOwn(value, "value")) {
          const entry = pending.get(id)
          if (!entry) return
          const payload = value.value
          try {
            settle(id, decodeResult(entry.method, payload))
          } catch {
            detach(new BridgeError("PROTOCOL", "Invalid method response"))
          }
        } else if (kind === "error" && hasExactKeys(value, ["v", "kind", "id", "code", "message"])) {
          const rawCode = value.code
          const rawMessage = value.message
          if (typeof rawCode !== "string" || typeof rawMessage !== "string") {
            detach(new BridgeError("PROTOCOL", "Invalid response envelope"))
            return
          }
          const error = isBridgeErrorCode(rawCode)
            ? new BridgeError(rawCode, sanitizeBridgeErrorMessage(rawMessage, undefined, "Extension request failed"))
            : new BridgeError("UNKNOWN", "Extension request failed")
          settle(id, undefined, error)
        } else detach(new BridgeError("PROTOCOL", "Invalid response envelope"))
      } else if (kind === "event" && hasExactKeys(value, ["v", "kind", "topic", "epoch", "revision", "value"])) {
        const topicName = value.topic
        const epoch = value.epoch
        const revision = value.revision
        if (
          !topic(topicName) ||
          !identifier(epoch) ||
          !Number.isSafeInteger(revision) ||
          Number(revision) < 0 ||
          !Object.hasOwn(value, "value")
        ) {
          detach(new BridgeError("PROTOCOL", "Unexpected extension message"))
          return
        }
        if (state !== "connected") return
        if (epoch !== workerEpoch) {
          detach(new BridgeError("PROTOCOL", "Worker epoch changed without negotiation"))
          return
        }
        const previous = revisions.get(topicName)
        if (previous?.epoch === epoch && previous.revision >= Number(revision)) return
        let snapshot: Json
        try {
          snapshot = decodeSnapshot(topicName, value.value)
        } catch {
          detach(new BridgeError("PROTOCOL", "Invalid subscription snapshot"))
          return
        }
        revisions.set(topicName, { epoch, revision: Number(revision) })
        lastSnapshots.set(topicName, structuredClone(snapshot))
        for (const listener of [...(subscriptions.get(topicName) ?? [])]) {
          try {
            listener(structuredClone(snapshot))
          } catch {
            /* Local observers never echo messages. */
          }
        }
      } else detach(new BridgeError("PROTOCOL", "Unexpected extension message"))
    } catch {
      detach(new BridgeError("PROTOCOL", "Invalid extension response"))
    }
  }
  function send(method: Method, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!port) return Promise.reject(new BridgeError("DISCONNECTED", "Extension is not connected"))
    if (pending.size >= 32) return Promise.reject(new BridgeError("BUSY", "Too many pending extension requests"))
    if (signal?.aborted) return Promise.reject(new BridgeError("CANCELLED", "Request cancelled"))
    const id = `${prefix}_${++counter}`
    const defaultTimeout = editorMethod(method) && editorWriteMethod(method) ? 30_000 : 10_000
    const timeout = Math.min(Math.max(options.timeoutMs ?? defaultTimeout, 100), 30_000)
    const normalizedParams = record(params)
      ? Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined))
      : params
    const message = { v: VERSION, kind: "request", id, method, params: normalizedParams, deadline: Date.now() + timeout }
    const snappedMessage = snapshotBoundedJson(message)
    if (!snappedMessage.ok) return Promise.reject(new BridgeError("PROTOCOL", "Request exceeds the bridge limits"))
    return new Promise((resolve, reject) => {
      const cancel = (code: string) => {
        try {
          port?.postMessage({ v: VERSION, kind: "cancel", id })
        } catch {
          /* Disconnect also settles local waiting. */
        }
        settle(id, undefined, new BridgeError(code, code === "TIMEOUT" ? "Extension request timed out" : "Request cancelled"))
      }
      const onAbort = () => cancel("CANCELLED")
      const editorRef = editorMethod(method) && record(normalizedParams) ? editorRefKey(normalizedParams.reference) : undefined
      if (editorMethod(method) && editorWriteMethod(method) && editorRef && unknownEditors.has(editorRef)) {
        reject(
          new BridgeError(
            "EDITOR_RESULT_UNKNOWN",
            "Previous editor write outcome is unknown. Reread editor state before editing again.",
          ),
        )
        return
      }
      const entry: Pending = {
        method,
        editorRef,
        sentSeq: ++logicalSeq,
        startedAt: Date.now(),
        resolve,
        reject,
        timer: setTimeout(() => cancel("TIMEOUT"), timeout),
        abort: () => signal?.removeEventListener("abort", onAbort),
      }
      pending.set(id, entry)
      signal?.addEventListener("abort", onAbort, { once: true })
      try {
        port!.postMessage(snappedMessage.value)
      } catch {
        detach(new BridgeError("DISCONNECTED", "Unable to send extension request"))
      }
    })
  }
  async function connect(): Promise<void> {
    if (state === "closed") throw new BridgeError("CLOSED", "This SDK client has been disposed")
    if (connecting) return connecting
    if (state === "connected") return
    notifyState("connecting")
    connecting = (async () => {
      // Assign the shared promise before even a synchronous transport failure settles it.
      await Promise.resolve()
      try {
        if (getState() === "closed") throw new BridgeError("CLOSED", "SDK client disposed")
        const opened = options.connect()
        port = opened
        binding = {
          receive(value) {
            if (port === opened) receive(value)
          },
          disconnected() {
            if (port === opened) disconnected()
          },
        }
        opened.onMessage.addListener(binding.receive)
        opened.onDisconnect.addListener(binding.disconnected)
        const info = await send("bridge.info", {})
        if (
          !record(info) ||
          info.version !== VERSION ||
          !identifier(info.epoch) ||
          typeof info.instance !== "string" ||
          typeof info.context !== "string" ||
          !["ui", "web", "native"].includes(info.context)
        )
          throw new BridgeError("PROTOCOL", "Extension protocol negotiation failed")
        if (!port || getState() === "closed") throw new BridgeError("DISCONNECTED", "Extension disconnected during negotiation")
        workerEpoch = info.epoch
        if (lastEpoch !== info.epoch) {
          lastEpoch = info.epoch
          workerEpochChanges++
          emitDiagnostic({ type: "epoch", changes: workerEpochChanges })
        }
        attempts = 0
        notifyState("connected")
        for (const name of subscriptions.keys()) port.postMessage({ v: VERSION, kind: "subscribe", topic: name })
      } catch (error) {
        const detachError = readBridgeError(error)
          ? (error as Error)
          : new BridgeError("UNAVAILABLE", "Extension is unavailable")
        detach(detachError)
        throw toLocalConnectError(error, "Extension is unavailable")
      } finally {
        connecting = undefined
      }
    })()
    return connecting
  }
  function waitForConnection(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new BridgeError("CANCELLED", "Request cancelled"))
    if (state === "closed") return Promise.reject(new BridgeError("CLOSED", "SDK client disposed"))
    if (state === "connected") return Promise.resolve()
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        connectionWaiters.delete(waiter)
        signal?.removeEventListener("abort", cancel)
        if (error) reject(error)
        else resolve()
      }
      const cancel = () => {
        finish(new BridgeError("CANCELLED", "Request cancelled"))
      }
      const waiter = { resolve: () => finish(), reject: (error: Error) => finish(error) }
      connectionWaiters.add(waiter)
      signal?.addEventListener("abort", cancel, { once: true })
      if (!observedConnection) {
        const pendingConnection = connect()
        observedConnection = pendingConnection
        // One observer per negotiation. Cancelled callers are removed from the
        // bounded Set rather than retained by an unremovable Promise.then chain.
        void pendingConnection
          .then(
            () => {
              for (const entry of [...connectionWaiters]) entry.resolve()
            },
            (reason: unknown) => {
              const localError = toLocalConnectError(reason, "Extension connection failed")
              for (const entry of [...connectionWaiters]) entry.reject(localError)
            },
          )
          .finally(() => {
            if (observedConnection === pendingConnection) observedConnection = undefined
          })
      }
    })
  }
  return {
    connect() {
      attempts = 0
      return connect()
    },
    getState,
    diagnostics: (): ClientDiagnostics => ({
      state,
      requests,
      pending: pending.size,
      connectionWaiters: connectionWaiters.size,
      subscriptions: subscriptions.size,
      reconnectAttempts: attempts,
      workerEpochChanges,
      completedRequests,
      failedRequests,
      timedOutRequests,
      cancelledRequests,
      rateLimitedRequests,
      editorConflictCount,
      editorUnknownOutcomeCount,
      unknownEditorCount: unknownEditors.size,
    }),
    onState(listener: (value: ConnectionState) => void) {
      if (state === "closed") throw new BridgeError("CLOSED", "SDK client disposed")
      if (states.size >= 16) throw new BridgeError("BUSY", "Too many connection observers")
      states.add(listener)
      return () => {
        states.delete(listener)
      }
    },
    isEditorOutcomeUnknown(reference: unknown): boolean {
      const key = editorRefKey(reference)
      return key !== undefined && unknownEditors.has(key)
    },
    async request<M extends Method>(
      method: M,
      params: Methods[M]["params"],
      options: { signal?: AbortSignal } = {},
    ): Promise<Methods[M]["result"]> {
      const startedAt = Date.now()
      const rejectLocal = (error: BridgeError): never => {
        recordFailure(method, error, startedAt)
        throw error
      }
      if (options.signal?.aborted) rejectLocal(new BridgeError("CANCELLED", "Request cancelled"))
      let clonedParams: unknown
      try {
        clonedParams = snapshotParams(params)
      } catch (error) {
        recordFailure(method, error, startedAt)
        throw error
      }
      if (
        editorMethod(method) &&
        editorWriteMethod(method) &&
        !validEditorWriteInput(clonedParams, method === "editor.content.replace")
      )
        rejectLocal(new BridgeError("INVALID_INPUT", "Invalid editor write input"))
      if (editorMethod(method) && editorWriteMethod(method)) {
        const refKey = record(clonedParams) ? editorRefKey(clonedParams.reference) : undefined
        if (refKey && unknownEditors.has(refKey))
          rejectLocal(
            new BridgeError(
              "EDITOR_RESULT_UNKNOWN",
              "Previous editor write outcome is unknown. Reread editor state before editing again.",
            ),
          )
      }
      if (requests >= 32) rejectLocal(new BridgeError("BUSY", "Too many queued extension requests"))
      requests++
      try {
        if (state === "disconnected") attempts = 0
        try {
          await waitForConnection(options.signal)
        } catch (error) {
          recordFailure(method, error, startedAt)
          throw error
        }
        // Commands are never retried automatically: disconnect can leave their outcome unknown.
        return (await send(method, clonedParams, options.signal)) as Methods[M]["result"]
      } finally {
        requests--
      }
    },
    subscribe(name: Topic, listener: (value: Json) => void) {
      if (!topic(name) || state === "closed") throw new BridgeError("CLOSED", "Subscription is unavailable")
      const listeners = subscriptions.get(name) ?? new Set<(value: Json) => void>()
      if (listeners.size >= 16) throw new BridgeError("BUSY", "Too many local observers")
      const first = !listeners.size
      listeners.add(listener)
      subscriptions.set(name, listeners)
      if (first && state === "connected") {
        try {
          port?.postMessage({ v: VERSION, kind: "subscribe", topic: name })
        } catch {
          detach(new BridgeError("DISCONNECTED", "Unable to subscribe to extension updates"))
        }
      } else if (!first && state === "connected" && lastSnapshots.has(name)) {
        const cached = structuredClone(lastSnapshots.get(name)!)
        const expectedEpoch = workerEpoch
        queueMicrotask(() => {
          if (state === "connected" && workerEpoch === expectedEpoch && subscriptions.get(name)?.has(listener)) {
            try {
              listener(cached)
            } catch {
              /* Local observers never echo messages. */
            }
          }
        })
      } else if (state !== "connected") {
        void connect().catch(schedule)
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(listener)
        if (!listeners.size && subscriptions.get(name) === listeners) {
          subscriptions.delete(name)
          revisions.delete(name)
          lastSnapshots.delete(name)
          try {
            port?.postMessage({ v: VERSION, kind: "unsubscribe", topic: name })
          } catch {
            /* No live subscription remains. */
          }
          if (!subscriptions.size && reconnectTimer) {
            clearTimeout(reconnectTimer)
            reconnectTimer = undefined
          }
        }
      }
    },
    close() {
      if (reconnectTimer) clearTimeout(reconnectTimer)
      notifyState("closed")
      for (const waiter of [...connectionWaiters]) waiter.reject(new BridgeError("CLOSED", "SDK client disposed"))
      subscriptions.clear()
      unknownEditors.clear()
      detach(new BridgeError("CLOSED", "SDK client disposed"))
      states.clear()
    },
  }
}
export type BridgeClient = ReturnType<typeof createClient>

// No Chrome typings or globals are required to import the SDK in an SSR application.
export function chromeTransport(extensionId?: string): () => Port {
  if (extensionId !== undefined && !/^[a-p]{32}$/.test(extensionId))
    throw new BridgeError("CONFIGURATION", "Enter a valid extension ID")
  return () => {
    const runtime = (
      globalThis as unknown as { chrome?: { runtime?: { connect: (...args: unknown[]) => Port; lastError?: unknown } } }
    ).chrome?.runtime
    if (!runtime?.connect) throw new BridgeError("UNAVAILABLE", "This browser cannot connect to the extension")
    const port = extensionId ? runtime.connect(extensionId, { name: PORT_NAME }) : runtime.connect({ name: PORT_NAME })
    // Chrome reports connection refusal through lastError in onDisconnect.
    port.onDisconnect.addListener(() => {
      try {
        void runtime.lastError
      } catch {
        /* The extension may have reloaded. */
      }
    })
    return port
  }
}

/**
 * Connect from a Chrome extension background / page to a registered Chrome
 * Native Messaging host (requires explicit `"nativeMessaging"` permission and
 * host manifest configured by the downstream extension).
 */
export function nativeMessagingTransport(hostName: string): () => Port {
  if (!isBrowserNativeHostName(hostName)) throw new BridgeError("CONFIGURATION", "Enter a valid Native Messaging host name")
  return () => {
    const runtime = (
      globalThis as unknown as { chrome?: { runtime?: { connectNative?: (name: string) => Port; lastError?: unknown } } }
    ).chrome?.runtime
    if (!runtime?.connectNative) throw new BridgeError("UNAVAILABLE", "Chrome Native Messaging is unavailable in this context")
    const port = runtime.connectNative(hostName)
    port.onDisconnect.addListener(() => {
      try {
        void runtime.lastError
      } catch {
        /* Host exited or extension reloaded. */
      }
    })
    return port
  }
}

export interface NativeHostStreamIo {
  write(frame: Uint8Array): void
  onData(listener: (chunk: Uint8Array) => void): () => void
  onClose?(listener: () => void): () => void
  close?(): void
  maxBytes?: number
}

/**
 * Wrap any raw byte stream (such as a Native Messaging host's stdin/stdout) as
 * a bounded `Port` compatible with `createClient` and `broker.attachNative`.
 */
export function createNativeHostPort(io: NativeHostStreamIo): Port {
  const messageListeners = new Set<(message: unknown) => void>()
  const disconnectListeners = new Set<() => void>()
  let closed = false

  function closePort() {
    if (closed) return
    closed = true
    stopData()
    stopClose?.()
    try {
      io.close?.()
    } catch {
      /* Ignore stream close errors. */
    }
    for (const listener of [...disconnectListeners]) {
      try {
        listener()
      } catch {
        /* Listener errors cannot break teardown. */
      }
    }
  }

  const decoder = createNativeMessageDecoder(
    (message) => {
      if (closed) return
      for (const listener of [...messageListeners]) {
        try {
          listener(message)
        } catch {
          /* Listener errors cannot break framing. */
        }
      }
    },
    {
      maxBytes: io.maxBytes,
      onError: () => closePort(),
    },
  )

  const stopData = io.onData((chunk) => decoder.push(chunk))
  const stopClose = io.onClose?.(() => closePort())

  return {
    postMessage(message) {
      if (closed) throw new BridgeError("DISCONNECTED", "Native host port is closed")
      io.write(encodeNativeMessageFrame(message, io.maxBytes))
    },
    disconnect() {
      closePort()
    },
    onMessage: {
      addListener(listener) {
        messageListeners.add(listener)
      },
      removeListener(listener) {
        messageListeners.delete(listener)
      },
    },
    onDisconnect: {
      addListener(listener) {
        disconnectListeners.add(listener)
      },
      removeListener(listener) {
        disconnectListeners.delete(listener)
      },
    },
  }
}
