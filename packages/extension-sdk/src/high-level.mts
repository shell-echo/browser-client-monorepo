import type {
  EditorContent,
  EditorReference,
  EditorSelection,
  EditorState,
  EditorWriteResult,
} from "@browser-client/browser-agent"
import { BridgeError, createClient } from "./client.mts"
import type { BridgeClient, ClientOptions } from "./client.mts"
import type { Capability, Json } from "./protocol.mts"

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

export interface ClassifiedBridgeError {
  category: BridgeErrorCategory
  code: string
  message: string
  retryable: boolean
  requiresReread: boolean
  requiresApproval: boolean
}

export function classifyBridgeError(error: unknown): ClassifiedBridgeError {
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
  switch (code) {
    case "NOT_AUTHORIZED":
    case "FORBIDDEN":
    case "EXPIRED":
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
    case "EDITOR_NOT_READY":
    case "NOT_EDITABLE":
    case "UNSUPPORTED":
      return {
        category: "environment",
        code,
        message,
        retryable: false,
        requiresReread: false,
        requiresApproval: false,
      }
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
  getState(): EditorState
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

function grantedCapabilitiesFromSnapshot(snapshot: Json): readonly Capability[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return []
  const raw = (snapshot as Record<string, unknown>).capabilities
  return Array.isArray(raw) ? (raw.filter((item): item is Capability => typeof item === "string") as Capability[]) : []
}

function createEditorHandle(raw: BridgeClient, initialState: EditorState): EditorHandle {
  let latestState = initialState
  let unknownOutcome = false

  async function refreshState(options?: RequestCallOptions): Promise<EditorState> {
    const next = await raw.request("editor.state.read", { reference: latestState.reference }, options)
    latestState = next
    unknownOutcome = false
    return next
  }

  async function runWrite(
    method: "editor.content.insert" | "editor.content.replace",
    proposal: EditorInsertProposal,
    options?: RequestCallOptions,
  ): Promise<EditorWriteResult> {
    try {
      const result = await raw.request(
        method,
        {
          reference: latestState.reference,
          content: { format: "text", value: proposal.text },
          expectedRevision: proposal.expectedRevision,
          expectedSelectionFingerprint: proposal.expectedSelectionFingerprint,
          confirm: true,
        },
        options,
      )
      latestState = { ...latestState, revision: result.revision, updatedAt: Date.now() }
      return result
    } catch (error) {
      if (
        error instanceof BridgeError &&
        ["EDITOR_RESULT_UNKNOWN", "TIMEOUT", "CANCELLED", "DISCONNECTED", "CLOSED"].includes(error.code)
      ) {
        unknownOutcome = true
      }
      throw error
    }
  }

  return {
    get reference() {
      return latestState.reference
    },
    get capabilities() {
      return latestState.adapter.capabilities
    },
    getState: () => latestState,
    needsReconcile: () => unknownOutcome,
    readState: refreshState,
    readSelection(options) {
      return raw.request("editor.selection.read", { reference: latestState.reference }, options)
    },
    async readContent(options) {
      const content = await raw.request("editor.content.read", { reference: latestState.reference }, options)
      latestState = { ...latestState, revision: content.revision }
      unknownOutcome = false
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

  function waitForAccess(required: readonly Capability[], options: WaitForAccessOptions = {}): Promise<readonly Capability[]> {
    if (options.signal?.aborted) return Promise.reject(new BridgeError("CANCELLED", "Access wait cancelled"))
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let stopSubscription: (() => void) | undefined

      const finish = (value?: readonly Capability[], error?: Error) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener("abort", onAbort)
        stopSubscription?.()
        if (error) reject(error)
        else resolve(value ?? [])
      }

      const onAbort = () => finish(undefined, new BridgeError("CANCELLED", "Access wait cancelled"))
      options.signal?.addEventListener("abort", onAbort, { once: true })

      if (options.timeoutMs !== undefined) {
        timer = setTimeout(
          () => finish(undefined, new BridgeError("TIMEOUT", "Timed out waiting for extension approval")),
          Math.max(1, options.timeoutMs),
        )
      }

      try {
        stopSubscription = raw.subscribe("access", (snapshot) => {
          const granted = grantedCapabilitiesFromSnapshot(snapshot)
          if (required.every((cap) => granted.includes(cap))) finish(granted)
        })
      } catch (error) {
        finish(undefined, error instanceof Error ? error : new BridgeError("CLOSED", "Subscription is unavailable"))
      }
    })
  }

  return {
    raw,
    connect: () => raw.connect(),
    getState: () => raw.getState(),
    onState: raw.onState,
    diagnostics: () => raw.diagnostics(),
    close: () => raw.close(),

    access: {
      request(capabilities: Capability[], options?: RequestCallOptions) {
        return raw.request("access.request", { capabilities }, options)
      },
      waitFor: waitForAccess,
      async ensure(capabilities: Capability[], options?: WaitForAccessOptions) {
        const waitAbort = new AbortController()
        const forwardAbort = () => waitAbort.abort()
        if (options?.signal?.aborted) throw new BridgeError("CANCELLED", "Access wait cancelled")
        options?.signal?.addEventListener("abort", forwardAbort, { once: true })
        const waiting = waitForAccess(capabilities, { signal: waitAbort.signal, timeoutMs: options?.timeoutMs })
        try {
          const result = await raw.request("access.request", { capabilities }, { signal: options?.signal })
          if (result.status === "granted") {
            waitAbort.abort()
            void waiting.catch(() => {})
            return capabilities
          }
          return await waiting
        } catch (error) {
          waitAbort.abort()
          void waiting.catch(() => {})
          throw error
        } finally {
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
      read(params: { tabId?: number } = {}, options?: RequestCallOptions) {
        return raw.request("page.read", params, options)
      },
      observe(params: { tabId?: number; includeScreenshot?: boolean } = {}, options?: RequestCallOptions) {
        return raw.request("page.observe", params, options)
      },
      click(params: { x: number; y: number; confirm?: boolean }, options?: RequestCallOptions) {
        return raw.request("page.click", params, options)
      },
      scroll(params: { deltaX: number; deltaY: number }, options?: RequestCallOptions) {
        return raw.request("page.scroll", params, options)
      },
      type(params: { text: string; replace?: boolean }, options?: RequestCallOptions) {
        return raw.request("page.type", params, options)
      },
      keypress(params: { key: string; confirm?: boolean }, options?: RequestCallOptions) {
        return raw.request("page.keypress", params, options)
      },
      navigate(params: { url: string; confirm: true }, options?: RequestCallOptions) {
        return raw.request("page.navigate", params, options)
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
