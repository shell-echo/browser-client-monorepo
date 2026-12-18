import {
  editorJsonMatches,
  editorLimits,
  validEditorDescriptor,
  editorRecord,
  validEditorJsonSchema,
  validEditorReference,
  editorDigest,
  editorToken,
} from "@browser-client/browser-agent"
import type {
  EditorAdapterDescriptor,
  EditorJsonSchema,
  EditorReference,
  EditorWriteResult,
} from "@browser-client/browser-agent"
import {
  boundedJson,
  BridgeError,
  decodeEditorIdentity,
  editorMethod,
  editorWriteMethod,
  validEditorCommitSnapshot,
  validEditorWriteRange,
} from "./protocol.mts"
import type { EditorCommitOperation, EditorIdentity, EditorOperation, EditorReadMethod, EditorRuntime } from "./protocol.mts"

export interface EditorMainWorldReadMethod {
  name: EditorReadMethod
  inputSchema: EditorJsonSchema
  outputSchema: EditorJsonSchema
}

export interface EditorElementLike {
  readonly tagName: string
}

export interface ReadOnlyEditorAdapterRegistration {
  descriptor: EditorAdapterDescriptor
  mainWorldMethods: readonly EditorMainWorldReadMethod[]
  identity(): EditorIdentity | null
  isTarget?(element: EditorElementLike | null): boolean
  mainWorld(operation: EditorOperation, limits: typeof editorLimits): unknown | Promise<unknown>
  errors?: Readonly<Record<string, string>>
}

export interface WritableEditorAdapterRegistration extends ReadOnlyEditorAdapterRegistration {
  isTarget(element: EditorElementLike | null): boolean
  commit(operation: EditorCommitOperation): EditorWriteResult
}

export type EditorAdapterRegistration = ReadOnlyEditorAdapterRegistration | WritableEditorAdapterRegistration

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

function validAdapterErrors(errors: unknown): boolean {
  if (errors === undefined) return true
  if (errors === null || typeof errors !== "object" || Object.getPrototypeOf(errors) !== Object.prototype) return false
  const entries = Object.entries(errors as Record<string, unknown>)
  if (entries.length > 64) return false
  return entries.every(
    ([code, message]) =>
      /^[A-Z][A-Z0-9_]{0,63}$/.test(code) && typeof message === "string" && message.trim().length > 0 && message.length <= 256,
  )
}

function validateRegistry(adapters: readonly EditorAdapterRegistration[]) {
  if (
    !adapters.every(
      (adapter) =>
        validEditorDescriptor(adapter.descriptor) &&
        adapter.mainWorldMethods.length > 0 &&
        typeof adapter.identity === "function" &&
        typeof adapter.mainWorld === "function" &&
        (adapter.isTarget === undefined || typeof adapter.isTarget === "function") &&
        validAdapterErrors(adapter.errors) &&
        adapter.mainWorldMethods.every(
          (method) =>
            editorRecord(method, ["name", "inputSchema", "outputSchema"]) &&
            editorMethod(method.name) &&
            !editorWriteMethod(method.name) &&
            adapter.descriptor.capabilities.includes(method.name) &&
            validEditorJsonSchema(method.inputSchema) &&
            validEditorJsonSchema(method.outputSchema),
        ) &&
        adapter.descriptor.capabilities.every((capability) =>
          editorWriteMethod(capability)
            ? "commit" in adapter && typeof adapter.commit === "function" && typeof adapter.isTarget === "function"
            : adapter.mainWorldMethods.some(({ name }) => name === capability),
        ) &&
        new Set(adapter.mainWorldMethods.map((method) => method.name)).size === adapter.mainWorldMethods.length,
    ) ||
    new Set(adapters.map((adapter) => adapter.descriptor.id)).size !== adapters.length
  )
    throw new Error("Invalid editor adapter registry")
}

function validWritePreparation(operation: Extract<EditorOperation, { phase: string }>) {
  if (!editorRecord(operation, ["phase", "reference", "expiresAt", "salt", "write"])) return false
  const { phase, write } = operation
  if (phase !== "check" && phase !== "prepare") return false
  if (
    !editorRecord(
      write,
      phase === "check"
        ? ["action", "revision", "selectionFingerprint"]
        : ["action", "revision", "selectionFingerprint", "text"],
    )
  )
    return false
  if (write.action !== "insert" && write.action !== "replace") return false
  return phase === "check"
    ? (write.revision === undefined || editorDigest(write.revision)) &&
        (write.selectionFingerprint === undefined || editorDigest(write.selectionFingerprint))
    : editorDigest(write.revision) &&
        editorDigest(write.selectionFingerprint) &&
        typeof write.text === "string" &&
        write.text.length <= editorLimits.inputChars &&
        !write.text.includes("\0")
}

export function createEditorPageHandlers(adapters: readonly EditorAdapterRegistration[]) {
  validateRegistry(adapters)
  function currentOrigin(): string | undefined {
    const loc = (globalThis as { location?: { origin?: unknown } }).location
    return typeof loc?.origin === "string" && /^https?:\/\//.test(loc.origin) ? loc.origin : undefined
  }
  function findCurrent() {
    const origin = currentOrigin()
    for (const adapter of adapters) {
      if (origin && !adapter.descriptor.origins.includes(origin)) continue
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
    isRegisteredEditorTarget(element: EditorElementLike | null) {
      const active = findCurrent()
      return Boolean(active && active.adapter.isTarget?.(element))
    },
    editorCommit(operation: EditorCommitOperation): EditorWriteResult {
      const adapter = adapterFor(adapters, operation.reference)
      if (
        !adapter ||
        !("commit" in adapter) ||
        typeof adapter.commit !== "function" ||
        !adapter.descriptor.capabilities.includes(operation.method)
      )
        throw new BridgeError("UNSUPPORTED", "Editor commit is unavailable")
      const active = findCurrent()
      const identity = decodeEditorIdentity(active?.identity ?? null)
      const { instanceId } = operation.reference
      const separator = instanceId.indexOf("_")
      if (active?.adapter !== adapter || !identity || separator < 1 || instanceId.slice(separator + 1) !== identity.instance)
        throw new BridgeError("DOCUMENT_CHANGED", "The target editor instance changed")
      if (Date.now() >= operation.expiresAt) throw new BridgeError("TIMEOUT", "Editor approval expired")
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
      if (
        !operation ||
        !boundedJson(operation) ||
        !validEditorReference(operation.reference) ||
        !editorToken(operation.salt) ||
        !Number.isSafeInteger(operation.expiresAt)
      )
        throw new BridgeError("PROTOCOL", "Invalid editor operation context")
      const adapter = adapterFor(adapters, operation.reference)
      if (!adapter) throw new BridgeError("ADAPTER_NOT_FOUND", "No registered adapter matches the document")
      const method = "method" in operation ? adapter.mainWorldMethods.find((item) => item.name === operation.method) : undefined
      if ("method" in operation && !method) throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
      if ("phase" in operation) {
        if (!validWritePreparation(operation)) throw new BridgeError("PROTOCOL", "Invalid editor write preparation")
        const capability = operation.write.action === "insert" ? "editor.content.insert" : "editor.content.replace"
        if (!adapter.descriptor.capabilities.includes(capability))
          throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
        if (operation.phase === "prepare" && operation.write.text.length > adapter.descriptor.maxInputChars)
          throw new BridgeError("PAYLOAD_TOO_LARGE", "Editor input exceeds adapter limit")
      } else if (
        !editorRecord(operation, ["method", "reference", "expiresAt", "salt"]) ||
        !method ||
        !editorJsonMatches(method.inputSchema, operation)
      )
        throw new BridgeError("PROTOCOL", "The registered editor method received an invalid input")
      if (Date.now() >= operation.expiresAt) throw new BridgeError("TIMEOUT", "Editor call expired")
      const result = await execute(adapter, operation)
      if (Date.now() >= operation.expiresAt) throw new BridgeError("TIMEOUT", "Editor call expired")
      if (!boundedJson(result)) throw new BridgeError("PROTOCOL", "The registered editor method returned an invalid result")
      if (result && typeof result === "object" && !Array.isArray(result) && "error" in result) {
        const code = result.error
        if (
          Object.keys(result).length === 1 &&
          typeof code === "string" &&
          adapter.errors &&
          Object.hasOwn(adapter.errors, code)
        )
          throw new BridgeError(code, adapter.errors[code])
        throw new BridgeError("PROTOCOL", "The registered editor method returned an unknown error")
      }
      if (
        "phase" in operation
          ? !(operation.phase === "check" ? validEditorWriteRange(result) : validEditorCommitSnapshot(result))
          : !method || !editorJsonMatches(method.outputSchema, result)
      )
        throw new BridgeError("PROTOCOL", "The registered editor method returned an invalid result")
      return "method" in operation &&
        operation.method === "editor.state.read" &&
        result &&
        typeof result === "object" &&
        !Array.isArray(result)
        ? { ...result, adapter: adapter.descriptor }
        : result
    },
  }
}

export function createChromeEditorRuntime(
  adapters: readonly EditorAdapterRegistration[],
  scripting: ChromeScripting,
): EditorRuntime {
  return createEditorRuntime(adapters, async (adapter, operation) => {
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
    return entry.result
  })
}
