import { BrowserAgentToolError } from "@browser-client/browser-agent"
import type {
  EditorContent,
  EditorReference,
  EditorSelection,
  EditorState,
  EditorWriteResult,
} from "@browser-client/browser-agent"
import { BridgeError, createClient } from "./client.mts"
import type { BridgeClient, ClientOptions } from "./client.mts"
import { editorMethod, editorWriteMethod } from "./protocol.mts"
import type { Capability, Json, Method, Methods } from "./protocol.mts"

export type BridgeErrorCategory =
  | "authorization"
  | "confirmation"
  | "conflict"
  | "unknown_outcome"
  | "input"
  | "rate_limit"
  | "connection"
  | "environment"
  | "unknown"

export interface BridgeErrorContext {
  method?: Method
  operation?: "read" | "write" | "action"
}

export interface ClassifiedBridgeError {
  category: BridgeErrorCategory
  code: string
  message: string
  retryable: boolean
  requiresReread: boolean
  requiresApproval: boolean
}

const SIDE_EFFECT_PAGE_METHODS = new Set<Method>([
  "page.click",
  "page.scroll",
  "page.type",
  "page.keypress",
  "page.navigate",
  "tabs.focus",
  "tabs.open",
])
const MUTATING_CONTROL_METHODS = new Set<Method>([
  "workspace.set",
  "access.decide",
  "access.revoke",
  "editor.write.decide",
  "sites.allow",
  "sites.revoke",
  "control.pause",
  "control.revokeAll",
])
const AMBIGUOUS_OUTCOME_CODES = new Set(["EDITOR_RESULT_UNKNOWN", "TIMEOUT", "CANCELLED", "DISCONNECTED", "CLOSED", "PROTOCOL"])
const MAX_TIMEOUT_MS = 2_147_483_647

function normalizeTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new BridgeError("INVALID_INPUT", "Timeout must be a positive finite number")
  return Math.min(Math.max(1, Math.trunc(timeoutMs)), MAX_TIMEOUT_MS)
}

export function classifyBridgeError(error: unknown, context: BridgeErrorContext = {}): ClassifiedBridgeError {
  if (error instanceof BrowserAgentToolError) {
    return {
      category: "input",
      code: error.code,
      message: error.message,
      retryable: false,
      requiresReread: false,
      requiresApproval: false,
    }
  }
  if (!(error instanceof BridgeError)) {
    return {
      category: "unknown",
      code: "UNKNOWN",
      message: error instanceof Error ? error.message : String(error),
      retryable: false,
      requiresReread: false,
      requiresApproval: false,
    }
  }
  const { code, message } = error
  const isEditorWrite =
    context.operation === "write" ||
    (context.method !== undefined && editorMethod(context.method) && editorWriteMethod(context.method))
  const isMutatingCommand = context.method !== undefined && MUTATING_CONTROL_METHODS.has(context.method)
  const isAction =
    context.operation === "action" || (context.method !== undefined && SIDE_EFFECT_PAGE_METHODS.has(context.method))

  if (isEditorWrite && AMBIGUOUS_OUTCOME_CODES.has(code)) {
    return {
      category: "unknown_outcome",
      code,
      message,
      retryable: false,
      requiresReread: true,
      requiresApproval: false,
    }
  }
  if ((isAction || isMutatingCommand) && AMBIGUOUS_OUTCOME_CODES.has(code)) {
    return {
      category: "connection",
      code,
      message,
      retryable: false,
      requiresReread: true,
      requiresApproval: false,
    }
  }

  switch (code) {
    case "NOT_AUTHORIZED":
    case "FORBIDDEN":
    case "EXPIRED":
    case "PAUSED":
      return {
        category: "authorization",
        code,
        message,
        retryable: false,
        requiresReread: false,
        requiresApproval: true,
      }
    case "CONFIRMATION_REQUIRED":
    case "EDITOR_WRITE_DECLINED":
      return {
        category: "confirmation",
        code,
        message,
        retryable: false,
        requiresReread: false,
        requiresApproval: true,
      }
    case "REVISION_CONFLICT":
    case "SELECTION_CONFLICT":
    case "DOCUMENT_CHANGED":
    case "PAGE_CHANGED":
    case "TAB_CHANGED":
    case "ELEMENT_STALE":
    case "DUPLICATE":
      return {
        category: "conflict",
        code,
        message,
        retryable: false,
        requiresReread: true,
        requiresApproval: false,
      }
    case "EDITOR_RESULT_UNKNOWN":
      return {
        category: "unknown_outcome",
        code,
        message,
        retryable: false,
        requiresReread: true,
        requiresApproval: false,
      }
    case "INVALID_INPUT":
    case "PROTOCOL":
    case "PAYLOAD_TOO_LARGE":
    case "CONFIGURATION":
      return {
        category: "input",
        code,
        message,
        retryable: false,
        requiresReread: false,
        requiresApproval: false,
      }
    case "RATE_LIMITED":
    case "BUSY":
      return {
        category: "rate_limit",
        code,
        message,
        retryable: true,
        requiresReread: false,
        requiresApproval: false,
      }
    case "DISCONNECTED":
    case "CLOSED":
    case "TIMEOUT":
    case "CANCELLED":
    case "UNAVAILABLE":
      return {
        category: "connection",
        code,
        message,
        retryable: code === "DISCONNECTED" || code === "UNAVAILABLE",
        requiresReread: false,
        requiresApproval: false,
      }
    case "SENSITIVE_FIELD":
    case "TARGET_NOT_FOUND":
    case "NO_TEXT_TARGET":
    case "ADAPTER_NOT_FOUND":
    case "ADAPTER_VERSION_UNSUPPORTED":
    case "EDITOR_NOT_READY":
    case "NOT_EDITABLE":
    case "PAGE_UNAVAILABLE":
    case "TAB_NOT_ACTIVE":
    case "ACTION_FAILED":
    case "UNSUPPORTED":
      return {
        category: "environment",
        code,
        message,
        retryable: false,
        requiresReread: false,
        requiresApproval: false,
      }
    case "INTERNAL":
    default:
      return {
        category: "unknown",
        code,
        message,
        retryable: false,
        requiresReread: false,
        requiresApproval: false,
      }
  }
}

export interface RequestCallOptions {
  signal?: AbortSignal
}

export interface WaitForAccessOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** Optional access request ID from `access.request`; if denied or expired, waiting rejects immediately. */
  requestId?: string
}

export interface EditorInsertProposal {
  text: string
  expectedRevision?: string
  expectedSelectionFingerprint?: string
}

export interface EditorReplaceProposal {
  text: string
  expectedRevision: string
  expectedSelectionFingerprint?: string
}

export interface EditorHandle {
  readonly reference: EditorReference
  readonly capabilities: readonly Capability[]
  /** Returns a cloned snapshot of the last known state. Call readState() for fresh state. */
  getState(): EditorState
  /** Delegates to the underlying client's unknown-outcome guard for this editor reference. */
  needsReconcile(): boolean
  readState(options?: RequestCallOptions): Promise<EditorState>
  readSelection(options?: RequestCallOptions): Promise<EditorSelection>
  readContent(options?: RequestCallOptions): Promise<EditorContent>
  proposeInsert(proposal: EditorInsertProposal, options?: RequestCallOptions): Promise<EditorWriteResult>
  proposeReplace(proposal: EditorReplaceProposal, options?: RequestCallOptions): Promise<EditorWriteResult>
  reconcile(options?: RequestCallOptions): Promise<EditorState>
}

function isBridgeClient(value: ClientOptions | BridgeClient): value is BridgeClient {
  return typeof (value as BridgeClient).request === "function" && typeof (value as BridgeClient).subscribe === "function"
}

const DEFAULT_ACCESS_ENSURE_TIMEOUT_MS = 125_000

function grantedCapabilitiesFromSnapshot(snapshot: Json): readonly Capability[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return []
  const raw = (snapshot as Record<string, unknown>).capabilities
  return Array.isArray(raw) ? (raw.filter((item): item is Capability => typeof item === "string") as Capability[]) : []
}

function createEditorHandle(raw: BridgeClient, initialState: EditorState): EditorHandle {
  let latestState = structuredClone(initialState)

  async function refreshState(options?: RequestCallOptions): Promise<EditorState> {
    const next = await raw.request("editor.state.read", { reference: structuredClone(latestState.reference) }, options)
    latestState = structuredClone(next)
    return structuredClone(next)
  }

  async function runWrite(
    method: "editor.content.insert" | "editor.content.replace",
    proposal: EditorInsertProposal,
    options?: RequestCallOptions,
  ): Promise<EditorWriteResult> {
    const result = await raw.request(
      method,
      {
        reference: structuredClone(latestState.reference),
        content: { format: "text", value: proposal.text },
        expectedRevision: proposal.expectedRevision,
        expectedSelectionFingerprint: proposal.expectedSelectionFingerprint,
        confirm: true,
      },
      options,
    )
    latestState = { ...latestState, revision: result.revision, updatedAt: Date.now() }
    return result
  }

  return {
    get reference() {
      return structuredClone(latestState.reference)
    },
    get capabilities() {
      return [...latestState.adapter.capabilities]
    },
    getState: () => structuredClone(latestState),
    needsReconcile: () => raw.isEditorOutcomeUnknown(latestState.reference),
    readState: refreshState,
    readSelection(options) {
      return raw.request("editor.selection.read", { reference: structuredClone(latestState.reference) }, options)
    },
    async readContent(options) {
      const content = await raw.request("editor.content.read", { reference: structuredClone(latestState.reference) }, options)
      latestState = { ...latestState, revision: content.revision }
      return content
    },
    proposeInsert(proposal, options) {
      return runWrite("editor.content.insert", proposal, options)
    },
    proposeReplace(proposal, options) {
      return runWrite("editor.content.replace", proposal, options)
    },
    reconcile: refreshState,
  }
}

export function createBrowserAgentClient(source: ClientOptions | BridgeClient) {
  const raw = isBridgeClient(source) ? source : createClient(source)

  function createAccessWaiter(
    required: readonly Capability[],
    options: WaitForAccessOptions & { requireBoundRequest?: boolean } = {},
  ) {
    let expectedRequestId = options.requestId
    let latestPostBindGranted: readonly Capability[] | undefined
    let checkStatus: (() => void) | undefined

    const promise = new Promise<readonly Capability[]>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new BridgeError("CANCELLED", "Access wait cancelled"))
        return
      }
      if (raw.getState() === "closed") {
        reject(new BridgeError("CLOSED", "SDK client disposed"))
        return
      }
      let timeoutMs: number | undefined
      try {
        timeoutMs = normalizeTimeoutMs(options.timeoutMs)
      } catch (error) {
        reject(error)
        return
      }

      let settled = false
      let checkingStatus = false
      let recheckStatus = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let stopSubscription: (() => void) | undefined
      let stopState: (() => void) | undefined

      const finish = (value?: readonly Capability[], error?: Error) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener("abort", onAbort)
        stopSubscription?.()
        stopState?.()
        if (error) reject(error)
        else resolve(value ?? [])
      }

      checkStatus = () => {
        if (settled || !expectedRequestId) return
        if (checkingStatus) {
          recheckStatus = true
          return
        }
        checkingStatus = true
        const requestId = expectedRequestId
        void raw
          .request("access.status", { id: requestId }, { signal: options.signal })
          .then((result) => {
            if (settled) return
            if (result.status === "granted") {
              finish(
                latestPostBindGranted && required.every((cap) => latestPostBindGranted!.includes(cap))
                  ? latestPostBindGranted
                  : [...required],
              )
            } else if (result.status === "denied") {
              finish(undefined, new BridgeError("NOT_AUTHORIZED", "Access request was denied in the extension"))
            } else if (result.status === "expired") {
              finish(undefined, new BridgeError("EXPIRED", "Access request expired before approval"))
            }
          })
          .catch(() => {
            // Transient errors or disconnects are handled by state/timeout listeners; keep waiting until settled.
          })
          .finally(() => {
            checkingStatus = false
            if (!settled && recheckStatus) {
              recheckStatus = false
              checkStatus?.()
            }
          })
      }

      const onAbort = () => finish(undefined, new BridgeError("CANCELLED", "Access wait cancelled"))
      options.signal?.addEventListener("abort", onAbort, { once: true })

      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => finish(undefined, new BridgeError("TIMEOUT", "Timed out waiting for extension approval")),
          timeoutMs,
        )
      }

      try {
        stopState = raw.onState((nextState) => {
          if (nextState === "closed") finish(undefined, new BridgeError("CLOSED", "SDK client disposed"))
        })
        if (settled) {
          stopState()
          return
        }
        stopSubscription = raw.subscribe("access", (snapshot) => {
          const granted = grantedCapabilitiesFromSnapshot(snapshot)
          // When awaiting a specific access.request (ensure), ignore snapshots delivered before
          // access.request binds its requestId so stale cached pre-revocation snapshots never resolve.
          if (options.requireBoundRequest && !expectedRequestId) return
          if (expectedRequestId) {
            latestPostBindGranted = granted
            checkStatus?.()
            return
          }
          if (required.every((cap) => granted.includes(cap))) {
            finish(granted)
          }
        })
        if (settled) stopSubscription()
        else if (expectedRequestId) checkStatus()
      } catch (error) {
        finish(undefined, error instanceof Error ? error : new BridgeError("CLOSED", "Subscription is unavailable"))
      }
    })

    return {
      promise,
      bindRequestId(id: string) {
        expectedRequestId = id
        checkStatus?.()
      },
    }
  }

  function waitForAccess(required: readonly Capability[], options: WaitForAccessOptions = {}): Promise<readonly Capability[]> {
    return createAccessWaiter(required, options).promise
  }

  return {
    raw,
    connect: () => raw.connect(),
    getState: () => raw.getState(),
    onState: raw.onState,
    diagnostics: () => raw.diagnostics(),
    close: () => raw.close(),

    bridge: {
      info(options?: RequestCallOptions) {
        return raw.request("bridge.info", {}, options)
      },
      capabilities(options?: RequestCallOptions) {
        return raw.request("bridge.capabilities", {}, options)
      },
    },

    access: {
      request(capabilities: Capability[], options?: RequestCallOptions) {
        return raw.request("access.request", { capabilities }, options)
      },
      status(id: string, options?: RequestCallOptions) {
        return raw.request("access.status", { id }, options)
      },
      waitFor: waitForAccess,
      async ensure(capabilities: Capability[], options?: WaitForAccessOptions) {
        if (options?.signal?.aborted) throw new BridgeError("CANCELLED", "Access wait cancelled")
        if (raw.getState() === "closed") throw new BridgeError("CLOSED", "SDK client disposed")
        const timeoutMs = normalizeTimeoutMs(options?.timeoutMs) ?? DEFAULT_ACCESS_ENSURE_TIMEOUT_MS
        const controller = new AbortController()
        let timedOut = false
        const forwardAbort = () => controller.abort()
        options?.signal?.addEventListener("abort", forwardAbort, { once: true })
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
        const waiter = createAccessWaiter(capabilities, { signal: controller.signal, requireBoundRequest: true })
        // Attach a passive rejection handler immediately so a timeout during access.request never becomes unhandled.
        void waiter.promise.catch(() => {})
        try {
          const result = await raw.request("access.request", { capabilities }, { signal: controller.signal })
          if (timedOut) throw new BridgeError("TIMEOUT", "Timed out waiting for extension approval")
          if (result.status === "granted") {
            controller.abort()
            return [...capabilities]
          }
          waiter.bindRequestId(result.id)
          return await waiter.promise
        } catch (error) {
          controller.abort()
          if (timedOut) throw new BridgeError("TIMEOUT", "Timed out waiting for extension approval")
          throw error
        } finally {
          if (timer) clearTimeout(timer)
          options?.signal?.removeEventListener("abort", forwardAbort)
        }
      },
      subscribe(listener: (snapshot: Json) => void) {
        return raw.subscribe("access", listener)
      },
    },

    workspace: {
      get(options?: RequestCallOptions) {
        return raw.request("workspace.get", {}, options)
      },
      set(name: string, options?: RequestCallOptions) {
        return raw.request("workspace.set", { name }, options)
      },
      subscribe(listener: (snapshot: { name: string }) => void) {
        return raw.subscribe("workspace", (snapshot) => {
          if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && typeof snapshot.name === "string") {
            listener({ name: snapshot.name })
          }
        })
      },
    },

    page: {
      read(params: Methods["page.read"]["params"] = {}, options?: RequestCallOptions) {
        return raw.request("page.read", params, options)
      },
      observe(params: Methods["page.observe"]["params"] = {}, options?: RequestCallOptions) {
        return raw.request("page.observe", params, options)
      },
      click(params: Methods["page.click"]["params"], options?: RequestCallOptions) {
        return raw.request("page.click", params, options)
      },
      scroll(params: Methods["page.scroll"]["params"], options?: RequestCallOptions) {
        return raw.request("page.scroll", params, options)
      },
      type(params: Methods["page.type"]["params"], options?: RequestCallOptions) {
        return raw.request("page.type", params, options)
      },
      keypress(params: Methods["page.keypress"]["params"], options?: RequestCallOptions) {
        return raw.request("page.keypress", params, options)
      },
      navigate(params: Methods["page.navigate"]["params"], options?: RequestCallOptions) {
        return raw.request("page.navigate", params, options)
      },
      wait(params: Methods["page.wait"]["params"], options?: RequestCallOptions) {
        return raw.request("page.wait", params, options)
      },
    },

    tabs: {
      list(options?: RequestCallOptions) {
        return raw.request("tabs.list", {}, options)
      },
      focus(params: Methods["tabs.focus"]["params"], options?: RequestCallOptions) {
        return raw.request("tabs.focus", params, options)
      },
      open(params: Methods["tabs.open"]["params"], options?: RequestCallOptions) {
        return raw.request("tabs.open", params, options)
      },
    },

    sites: {
      list(options?: RequestCallOptions) {
        return raw.request("sites.list", {}, options)
      },
      allow(origin: string, options?: RequestCallOptions) {
        return raw.request("sites.allow", { origin }, options)
      },
      revoke(origin: string, options?: RequestCallOptions) {
        return raw.request("sites.revoke", { origin }, options)
      },
    },

    control: {
      state(options?: RequestCallOptions) {
        return raw.request("control.state", {}, options)
      },
      pause(paused: boolean, options?: RequestCallOptions) {
        return raw.request("control.pause", { paused }, options)
      },
      revokeAll(options?: RequestCallOptions) {
        return raw.request("control.revokeAll", {}, options)
      },
    },

    editor: {
      async discover(options?: RequestCallOptions): Promise<EditorHandle> {
        const state = await raw.request("editor.state.read", {}, options)
        return createEditorHandle(raw, state)
      },
    },
  }
}

export type BrowserAgentClient = ReturnType<typeof createBrowserAgentClient>
