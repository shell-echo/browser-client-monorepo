import {
  editorJsonMatches,
  editorLimits,
  validEditorDescriptor,
  validEditorMainWorldMethod,
} from "@browser-client/browser-agent"
import type {
  EditorAdapterDescriptor,
  EditorMainWorldMethod,
  EditorReference,
  EditorWriteResult,
} from "@browser-client/browser-agent"
import { BridgeError, editorMethod } from "./protocol.mts"
import type { EditorCommitOperation, EditorIdentity, EditorOperation, EditorRuntime } from "./protocol.mts"

export interface EditorAdapterRegistration {
  descriptor: EditorAdapterDescriptor
  mainWorldMethods: readonly EditorMainWorldMethod[]
  identity?(): EditorIdentity | null
  isTarget?(element: Element | null): boolean
  commit?(operation: EditorCommitOperation): EditorWriteResult
  mainWorld?(operation: EditorOperation, limits: typeof editorLimits): unknown | Promise<unknown>
  errors?: Readonly<Record<string, string>>
}

interface ChromeScripting {
  executeScript(details: {
    target: { tabId: number; documentIds: string[] }
    world: "MAIN"
    func: (operation: EditorOperation, limits: typeof editorLimits) => unknown | Promise<unknown>
    args: [EditorOperation, typeof editorLimits]
  }): Promise<readonly { frameId?: number; documentId?: string; result?: unknown }[]>
}

export type EditorMainWorldExecutor = (adapter: EditorAdapterRegistration, operation: EditorOperation) => Promise<unknown>

function adapterFor(adapters: readonly EditorAdapterRegistration[], reference: EditorReference) {
  return adapters.find(
    (adapter) =>
      adapter.descriptor.id === reference.adapterId &&
      adapter.descriptor.version === reference.adapterVersion &&
      adapter.descriptor.origins.includes(reference.origin),
  )
}

function validateRegistry(adapters: readonly EditorAdapterRegistration[]) {
  if (
    !adapters.every(
      (adapter) =>
        validEditorDescriptor(adapter.descriptor) &&
        adapter.mainWorldMethods.length > 0 &&
        adapter.mainWorldMethods.every(validEditorMainWorldMethod) &&
        adapter.mainWorldMethods.every(
          (method) =>
            editorMethod(method.name) || method.name === "editor.write.check" || method.name === "editor.write.prepare",
        ) &&
        new Set(adapter.mainWorldMethods.map((method) => method.name)).size === adapter.mainWorldMethods.length,
    ) ||
    new Set(adapters.map((adapter) => `${adapter.descriptor.id}:${adapter.descriptor.version}`)).size !== adapters.length
  )
    throw new Error("Invalid editor adapter registry")
}

export function createEditorPageHandlers(adapters: readonly EditorAdapterRegistration[]) {
  validateRegistry(adapters)
  function findCurrent() {
    for (const adapter of adapters) {
      const identity = adapter.identity?.()
      if (identity && identity.id === adapter.descriptor.id && identity.version === adapter.descriptor.version)
        return { identity, adapter }
    }
    return undefined
  }

  return {
    editorIdentity(): EditorIdentity | null {
      return findCurrent()?.identity ?? null
    },
    isRegisteredEditorTarget(element: Element | null) {
      const active = findCurrent()
      return Boolean(active && active.adapter.isTarget?.(element))
    },
    editorCommit(operation: EditorCommitOperation): EditorWriteResult {
      const adapter = adapterFor(adapters, operation.reference)
      if (!adapter?.commit) throw new BridgeError("UNSUPPORTED", "Editor commit is unavailable")
      return adapter.commit(operation)
    },
  }
}

export function createEditorRuntime(
  adapters: readonly EditorAdapterRegistration[],
  execute: EditorMainWorldExecutor,
): EditorRuntime {
  validateRegistry(adapters)
  return {
    descriptors: adapters.map((adapter) => adapter.descriptor),
    async invoke(operation) {
      const adapter = adapterFor(adapters, operation.reference)
      if (!adapter) throw new BridgeError("ADAPTER_NOT_FOUND", "No registered adapter matches the document")
      if (
        !editorMethod(operation.method) &&
        operation.method !== "editor.write.check" &&
        operation.method !== "editor.write.prepare"
      )
        throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
      if (!adapter.mainWorld || !adapter.mainWorldMethods.some((method) => method.name === operation.method))
        throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
      return execute(adapter, operation)
    },
  }
}

export function createChromeEditorRuntime(
  adapters: readonly EditorAdapterRegistration[],
  scripting: ChromeScripting,
): EditorRuntime {
  return createEditorRuntime(adapters, async (adapter, operation) => {
    if (!adapter.mainWorld) throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
    let results: readonly { frameId?: number; documentId?: string; result?: unknown }[]
    try {
      results = await scripting.executeScript({
        target: { tabId: operation.reference.tabId, documentIds: [operation.reference.documentId] },
        world: "MAIN",
        func: adapter.mainWorld,
        args: [operation, editorLimits],
      })
    } catch {
      throw new BridgeError("DOCUMENT_CHANGED", "The target editor document changed")
    }
    const [entry] = results
    if (results.length !== 1 || entry?.frameId !== 0 || entry.documentId !== operation.reference.documentId)
      throw new BridgeError("DOCUMENT_CHANGED", "The target editor document changed")
    const result = entry.result
    const method = adapter.mainWorldMethods.find((item) => item.name === operation.method)
    if (!method || !editorJsonMatches(method.inputSchema, operation))
      throw new BridgeError("PROTOCOL", "The registered editor method received an invalid input")
    if (result && typeof result === "object" && !Array.isArray(result) && "error" in result) {
      const code = typeof result.error === "string" ? result.error : "UNSUPPORTED"
      throw new BridgeError(code, adapter.errors?.[code] ?? "Editor operation failed")
    }
    if (!editorJsonMatches(method.outputSchema, result))
      throw new BridgeError("PROTOCOL", "The registered editor method returned an invalid result")
    return operation.method === "editor.state.read" && result && typeof result === "object" && !Array.isArray(result)
      ? { ...result, adapter: adapter.descriptor }
      : result
  })
}
