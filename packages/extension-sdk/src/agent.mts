import {
  BridgeError,
  decodeAction,
  decodeActionResult,
  decodeAgentObservation,
  decodeEditorIdentity,
  decodeEditorCommit,
  decodeEditorResult,
  decodePage,
  decodeWaitCondition,
  decodeWaitResult,
  extractBridgeError,
  identifier,
  record,
  snapshotBoundedJson,
  VERSION,
} from "./protocol.mts"
import { isBrowserMaxElements } from "@browser-client/browser-agent"
import type { BrowserWaitCondition, BrowserWaitResult, EditorWriteResult } from "@browser-client/browser-agent"
import type {
  AgentPageObservation,
  EditorCommitOperation,
  EditorIdentity,
  PageAction,
  PageActionResult,
  PageInfo,
  PageObserveOptions,
  Port,
} from "./protocol.mts"

export interface PageAgentHandlers {
  editorCommit?(operation: EditorCommitOperation): EditorWriteResult
  editorIdentity?(): EditorIdentity | null
  read(): PageInfo
  observe?(signal?: AbortSignal, options?: PageObserveOptions): AgentPageObservation | Promise<AgentPageObservation>
  action?(action: PageAction, signal?: AbortSignal): PageActionResult | Promise<PageActionResult>
  wait?(condition: BrowserWaitCondition, signal?: AbortSignal): BrowserWaitResult | Promise<BrowserWaitResult>
}

function asHandlers(value: PageAgentHandlers | (() => PageInfo)): PageAgentHandlers {
  return typeof value === "function" ? { read: value } : value
}

// An isolated content script receives broker requests only. It never trusts window messages.
export function attachPageAgent(port: Port, value: PageAgentHandlers | (() => PageInfo)) {
  const handlers = asHandlers(value)
  const pending = new Map<string, AbortController>()
  const disconnect = () => {
    try {
      port.disconnect()
    } catch {
      /* Extension context already invalidated. */
    }
  }
  const sendError = (id: string, reason: unknown) => {
    try {
      const safe = extractBridgeError(reason, "ACTION_FAILED", "Page action failed")
      const snap = snapshotBoundedJson({
        v: VERSION,
        kind: "agent.error",
        id,
        code: safe.code,
        message: safe.message,
      })
      if (!snap.ok) {
        disconnect()
        return
      }
      port.postMessage(snap.value)
    } catch {
      disconnect()
    }
  }
  const sendResult = (id: string, value: unknown) => {
    const snap = snapshotBoundedJson({ v: VERSION, kind: "agent.result", id, value })
    if (!snap.ok) {
      sendError(id, new BridgeError("PAYLOAD_TOO_LARGE", "Page response exceeds bridge limits"))
      return
    }
    try {
      port.postMessage(snap.value)
    } catch {
      disconnect()
    }
  }
  const receive = (raw: unknown) => {
    const snap = snapshotBoundedJson(raw)
    if (!snap.ok || !record(snap.value) || snap.value.v !== VERSION || !identifier(snap.value.id)) {
      disconnect()
      return
    }
    const value = snap.value
    const id = value.id as string
    if (value.kind === "agent.cancel") {
      if (!Object.keys(value).every((key) => ["v", "kind", "id"].includes(key))) {
        disconnect()
        return
      }
      pending.get(id)?.abort()
      return
    }
    if (value.kind === "agent.editor.identity") {
      if (!Object.keys(value).every((key) => ["v", "kind", "id"].includes(key))) {
        disconnect()
        return
      }
      try {
        sendResult(id, decodeEditorIdentity(handlers.editorIdentity?.() ?? null))
      } catch (reason) {
        sendError(id, reason)
      }
      return
    }
    if (value.kind === "agent.editor.commit") {
      if (
        !Object.keys(value).every((key) => ["v", "kind", "id", "operation"].includes(key)) ||
        !Object.hasOwn(value, "operation")
      ) {
        disconnect()
        return
      }
      let operation: EditorCommitOperation
      try {
        operation = decodeEditorCommit(value.operation)
      } catch {
        disconnect()
        return
      }
      if (!handlers.editorCommit) {
        sendError(id, new BridgeError("UNSUPPORTED", "Editor commit is unavailable"))
        return
      }
      try {
        const result = decodeEditorResult(operation.method, handlers.editorCommit(operation))
        sendResult(id, result)
      } catch (reason) {
        sendError(id, reason)
      }
      return
    }
    if (value.kind === "agent.read") {
      if (!Object.keys(value).every((key) => ["v", "kind", "id"].includes(key))) {
        disconnect()
        return
      }
      try {
        sendResult(id, decodePage(handlers.read()))
      } catch {
        disconnect()
      }
      return
    }
    if (value.kind === "agent.observe") {
      if (
        !Object.keys(value).every((key) => ["v", "kind", "id", "includeSnapshot", "maxElements"].includes(key)) ||
        (value.includeSnapshot !== undefined && typeof value.includeSnapshot !== "boolean") ||
        (value.maxElements !== undefined && !isBrowserMaxElements(value.maxElements))
      ) {
        disconnect()
        return
      }
      if (!handlers.observe) {
        sendError(id, new BridgeError("UNSUPPORTED", "Page observation is unavailable"))
        return
      }
      const observeOptions: PageObserveOptions | undefined =
        value.includeSnapshot !== undefined || value.maxElements !== undefined
          ? {
              ...(typeof value.includeSnapshot === "boolean" ? { includeSnapshot: value.includeSnapshot } : {}),
              ...(typeof value.maxElements === "number" ? { maxElements: value.maxElements } : {}),
            }
          : undefined
      const controller = new AbortController()
      pending.set(id, controller)
      void Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) throw new BridgeError("CANCELLED", "Request cancelled")
          return handlers.observe!(controller.signal, observeOptions)
        })
        .then((observation) => {
          if (controller.signal.aborted) return
          sendResult(id, decodeAgentObservation(observation))
        })
        .catch((reason) => {
          if (!controller.signal.aborted) sendError(id, reason)
        })
        .finally(() => pending.delete(id))
      return
    }
    if (value.kind === "agent.wait") {
      if (
        !Object.keys(value).every((key) => ["v", "kind", "id", "condition"].includes(key)) ||
        !Object.hasOwn(value, "condition")
      ) {
        disconnect()
        return
      }
      let condition: BrowserWaitCondition
      try {
        condition = decodeWaitCondition(value.condition)
      } catch {
        disconnect()
        return
      }
      if (!handlers.wait) {
        sendError(id, new BridgeError("UNSUPPORTED", "Page wait is unavailable"))
        return
      }
      const controller = new AbortController()
      pending.set(id, controller)
      void Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) throw new BridgeError("CANCELLED", "Request cancelled")
          return handlers.wait!(condition, controller.signal)
        })
        .then((result) => {
          if (controller.signal.aborted) return
          sendResult(id, decodeWaitResult(result))
        })
        .catch((reason) => {
          if (!controller.signal.aborted) sendError(id, reason)
        })
        .finally(() => pending.delete(id))
      return
    }
    if (value.kind === "agent.action") {
      if (!Object.keys(value).every((key) => ["v", "kind", "id", "action"].includes(key)) || !Object.hasOwn(value, "action")) {
        disconnect()
        return
      }
      let action: PageAction
      try {
        action = decodeAction(value.action)
      } catch {
        disconnect()
        return
      }
      if (!handlers.action) {
        sendError(id, new BridgeError("UNSUPPORTED", "Page actions are unavailable"))
        return
      }
      const controller = new AbortController()
      pending.set(id, controller)
      void Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) throw new BridgeError("CANCELLED", "Request cancelled")
          return handlers.action!(action, controller.signal)
        })
        .then((result) => {
          if (controller.signal.aborted) return
          sendResult(id, decodeActionResult(result))
        })
        .catch((reason) => {
          if (!controller.signal.aborted) sendError(id, reason)
        })
        .finally(() => pending.delete(id))
      return
    }
    disconnect()
  }
  const dispose = () => {
    for (const controller of pending.values()) controller.abort()
    pending.clear()
    try {
      port.onMessage.removeListener(receive)
    } catch {
      /* Context invalidated. */
    }
    try {
      port.onDisconnect.removeListener(dispose)
    } catch {
      /* Context invalidated. */
    }
  }
  port.onMessage.addListener(receive)
  port.onDisconnect.addListener(dispose)
  return () => {
    dispose()
    disconnect()
  }
}

// Own one live Port, with explicit suspension for pagehide/BFCache. The controller
// survives a cached document; it does not poll or keep the worker alive.
export function createPageAgent(options: { connect(): Port } & PageAgentHandlers) {
  let closed = false
  let current: { port: Port; dispose(): void; disconnected(): void } | undefined
  function suspend() {
    const previous = current
    current = undefined
    if (!previous) return
    try {
      previous.port.onDisconnect.removeListener(previous.disconnected)
    } catch {
      /* Context invalidated. */
    }
    try {
      previous.dispose()
    } catch {
      /* Invalidated extension context is already unusable. */
    }
  }
  return {
    connect() {
      if (closed) return false
      if (current) return true
      try {
        const port = options.connect()
        const connection = {
          port,
          dispose: () => port.disconnect(),
          disconnected() {
            // A delayed event from the suspended Port cannot clear a newer one.
            if (current !== connection) return
            current = undefined
            try {
              port.onDisconnect.removeListener(connection.disconnected)
            } catch {
              /* Context invalidated. */
            }
          },
        }
        current = connection
        port.onDisconnect.addListener(connection.disconnected)
        connection.dispose = attachPageAgent(port, options)
        return true
      } catch {
        suspend()
        return false
      }
    },
    suspend,
    close() {
      closed = true
      suspend()
    },
  }
}
