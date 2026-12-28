import {
  createEditorJsonSchemaSnapshotter,
  editorJsonMatches,
  editorLimits,
  validEditorDescriptor,
  editorRecord,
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
  BridgeError,
  decodeEditorIdentity,
  editorMethod,
  editorWriteMethod,
  isBridgeErrorCode,
  sanitizeBridgeErrorMessage,
  snapshotBoundedJson,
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

function adapterFor(
  adapters: readonly EditorAdapterRegistration[],
  descriptors: ReadonlyMap<EditorAdapterRegistration, EditorAdapterDescriptor>,
  reference: EditorReference,
) {
  return adapters.find((adapter) => {
    const descriptor = descriptors.get(adapter)
    return (
      descriptor !== undefined &&
      descriptor.id === reference.adapterId &&
      descriptor.version === reference.adapterVersion &&
      descriptor.origins.includes(reference.origin)
    )
  })
}

function extractAdapterErrors(errors: unknown): ReadonlyMap<string, string> | null {
  if (errors === undefined) return new Map()
  if (errors === null || typeof errors !== "object" || Object.getPrototypeOf(errors) !== Object.prototype) return null
  const ownKeys = Reflect.ownKeys(errors)
  if (ownKeys.length > 64) return null
  // Validate every own key and descriptor BEFORE invoking any getter so getters cannot flip hidden keys.
  const entries: Array<[string, PropertyDescriptor]> = []
  for (const key of ownKeys) {
    if (typeof key !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(key)) return null
    const desc = Object.getOwnPropertyDescriptor(errors, key)
    if (!desc || !desc.enumerable) return null
    entries.push([key, desc])
  }
  const out = new Map<string, string>()
  for (const [key, desc] of entries) {
    const message = desc.get ? Reflect.apply(desc.get, errors, []) : desc.value
    if (typeof message !== "string" || message.length > 256) return null
    const sanitized = sanitizeBridgeErrorMessage(message, 256, "")
    if (sanitized.length === 0) return null
    out.set(key, sanitized)
  }
  return out
}

function freezeDeep<T>(value: T, seen = new Set<object>()): T {
  if (value && typeof value === "object") {
    if (seen.has(value)) return value
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) freezeDeep(item, seen)
    } else {
      for (const key of Object.keys(value)) freezeDeep((value as Record<string, unknown>)[key], seen)
    }
    Object.freeze(value)
  }
  return value
}

function snapshotMainWorldMethods(
  rawMethods: unknown,
  snapshotSchema: (value: unknown, initialDepth?: number) => EditorJsonSchema | null,
): readonly EditorMainWorldReadMethod[] | null {
  if (!Array.isArray(rawMethods) || Object.prototype.hasOwnProperty.call(rawMethods, "toJSON")) return null
  const length = rawMethods.length
  if (!Number.isSafeInteger(length) || length < 1 || length > 16) return null
  const out: EditorMainWorldReadMethod[] = []
  for (let i = 0; i < length; i++) {
    const item = rawMethods[i]
    if (
      !item ||
      typeof item !== "object" ||
      Object.getPrototypeOf(item) !== Object.prototype ||
      Object.prototype.hasOwnProperty.call(item, "toJSON") ||
      !editorRecord(item, ["name", "inputSchema", "outputSchema"])
    )
      return null
    const name = item.name
    if (!editorMethod(name) || editorWriteMethod(name)) return null
    const inputSchema = snapshotSchema(item.inputSchema, 0)
    const outputSchema = snapshotSchema(item.outputSchema, 0)
    if (!inputSchema || !outputSchema) return null
    out.push(Object.freeze({ name, inputSchema, outputSchema }))
  }
  return Object.freeze(out)
}

function validateRegistry(rawAdapters: readonly EditorAdapterRegistration[]): {
  adapters: readonly EditorAdapterRegistration[]
  descriptors: Map<EditorAdapterRegistration, EditorAdapterDescriptor>
  errors: Map<EditorAdapterRegistration, ReadonlyMap<string, string>>
  methods: Map<EditorAdapterRegistration, readonly EditorMainWorldReadMethod[]>
} {
  const sourceAdapters = [...rawAdapters]
  const adapters: EditorAdapterRegistration[] = []
  const descriptors = new Map<EditorAdapterRegistration, EditorAdapterDescriptor>()
  const errors = new Map<EditorAdapterRegistration, ReadonlyMap<string, string>>()
  const methods = new Map<EditorAdapterRegistration, readonly EditorMainWorldReadMethod[]>()
  const seenIds = new Set<string>()
  const snapshotSchema = createEditorJsonSchemaSnapshotter()
  for (const adapter of sourceAdapters) {
    if (!adapter || typeof adapter !== "object") throw new Error("Invalid editor adapter registry")
    const descSnap = snapshotBoundedJson(adapter.descriptor)
    if (!descSnap.ok || !validEditorDescriptor(descSnap.value)) throw new Error("Invalid editor adapter registry")
    const descriptor = freezeDeep(descSnap.value as EditorAdapterDescriptor)
    if (seenIds.has(descriptor.id)) throw new Error("Invalid editor adapter registry")
    seenIds.add(descriptor.id)
    const rawErrors = adapter.errors
    const adapterErrors = extractAdapterErrors(rawErrors)
    const snappedMethods = snapshotMainWorldMethods(adapter.mainWorldMethods, snapshotSchema)
    const identityFn = adapter.identity
    const mainWorldFn = adapter.mainWorld
    const isTargetFn = adapter.isTarget
    const commitFn = "commit" in adapter ? adapter.commit : undefined
    if (
      !adapterErrors ||
      !snappedMethods ||
      typeof identityFn !== "function" ||
      typeof mainWorldFn !== "function" ||
      (isTargetFn !== undefined && typeof isTargetFn !== "function") ||
      !snappedMethods.every((method) => descriptor.capabilities.includes(method.name)) ||
      !descriptor.capabilities.every((capability) =>
        editorWriteMethod(capability)
          ? typeof commitFn === "function" && typeof isTargetFn === "function"
          : snappedMethods.some(({ name }) => name === capability),
      ) ||
      new Set(snappedMethods.map((method) => method.name)).size !== snappedMethods.length
    )
      throw new Error("Invalid editor adapter registry")
    const frozenErrors = rawErrors !== undefined ? Object.freeze(Object.fromEntries(adapterErrors)) : undefined
    // Bind instance callbacks (`identity`, `isTarget`, `commit`) to the original adapter so `WeakMap`-keyed state,
    // `#private` fields, and stateful helper properties preserve `this` identity, while `snappedAdapter` exposes deeply
    // frozen detached registration snapshots (`descriptor`, `mainWorldMethods`, `errors`) to `execute()` and runtime lookups.
    const bindCallback = <T extends (...args: never[]) => unknown>(fn: T): T =>
      Reflect.apply(Function.prototype.bind, fn, [adapter]) as T
    const snappedAdapter: EditorAdapterRegistration = Object.freeze({
      descriptor,
      mainWorldMethods: snappedMethods,
      identity: bindCallback(identityFn),
      mainWorld: mainWorldFn,
      ...(isTargetFn ? { isTarget: bindCallback(isTargetFn) } : {}),
      ...(frozenErrors !== undefined ? { errors: frozenErrors } : {}),
      ...(typeof commitFn === "function" ? { commit: bindCallback(commitFn) } : {}),
    })
    adapters.push(snappedAdapter)
    descriptors.set(snappedAdapter, descriptor)
    errors.set(snappedAdapter, adapterErrors)
    methods.set(snappedAdapter, snappedMethods)
  }
  return { adapters: Object.freeze(adapters), descriptors, errors, methods }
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

export function createEditorPageHandlers(rawAdapters: readonly EditorAdapterRegistration[]) {
  const { adapters, descriptors: validatedDescriptors } = validateRegistry(rawAdapters)
  function currentOrigin(): string | undefined {
    const loc = (globalThis as { location?: { origin?: unknown } }).location
    return typeof loc?.origin === "string" && /^https?:\/\//.test(loc.origin) ? loc.origin : undefined
  }
  function findCurrent() {
    const origin = currentOrigin()
    for (const adapter of adapters) {
      const descriptor = validatedDescriptors.get(adapter)!
      if (origin && !descriptor.origins.includes(origin)) continue
      const rawIdentity = adapter.identity?.()
      if (rawIdentity === null || rawIdentity === undefined) continue
      const identity = decodeEditorIdentity(rawIdentity)
      if (identity && identity.id === descriptor.id && identity.version === descriptor.version) return { identity, adapter }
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
      const adapter = adapterFor(adapters, validatedDescriptors, operation.reference)
      const descriptor = adapter ? validatedDescriptors.get(adapter) : undefined
      if (
        !adapter ||
        !descriptor ||
        !("commit" in adapter) ||
        typeof adapter.commit !== "function" ||
        !descriptor.capabilities.includes(operation.method)
      )
        throw new BridgeError("UNSUPPORTED", "Editor commit is unavailable")
      const active = findCurrent()
      const identity = active?.identity ?? null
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
  rawAdapters: readonly EditorAdapterRegistration[],
  execute: EditorMainWorldExecutor,
): EditorRuntime {
  const {
    adapters,
    descriptors: validatedDescriptors,
    errors: validatedErrors,
    methods: validatedMethods,
  } = validateRegistry(rawAdapters)
  return {
    descriptors: Object.freeze(adapters.map((adapter) => freezeDeep(structuredClone(validatedDescriptors.get(adapter)!)))),
    async invoke(rawOperation) {
      const opSnap = snapshotBoundedJson(rawOperation)
      if (!opSnap.ok || !opSnap.value || typeof opSnap.value !== "object" || Array.isArray(opSnap.value))
        throw new BridgeError("PROTOCOL", "Invalid editor operation context")
      const operation = opSnap.value as EditorOperation
      if (
        !validEditorReference(operation.reference) ||
        !editorToken(operation.salt) ||
        !Number.isSafeInteger(operation.expiresAt)
      )
        throw new BridgeError("PROTOCOL", "Invalid editor operation context")
      const adapter = adapterFor(adapters, validatedDescriptors, operation.reference)
      if (!adapter) throw new BridgeError("ADAPTER_NOT_FOUND", "No registered adapter matches the document")
      const descriptor = validatedDescriptors.get(adapter)!
      const adapterMethods = validatedMethods.get(adapter)!
      const method = "method" in operation ? adapterMethods.find((item) => item.name === operation.method) : undefined
      if ("method" in operation && !method) throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
      if ("phase" in operation) {
        if (!validWritePreparation(operation)) throw new BridgeError("PROTOCOL", "Invalid editor write preparation")
        const capability = operation.write.action === "insert" ? "editor.content.insert" : "editor.content.replace"
        if (!descriptor.capabilities.includes(capability))
          throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
        if (operation.phase === "prepare" && operation.write.text.length > descriptor.maxInputChars)
          throw new BridgeError("PAYLOAD_TOO_LARGE", "Editor input exceeds adapter limit")
      } else if (
        !editorRecord(operation, ["method", "reference", "expiresAt", "salt"]) ||
        !method ||
        !editorJsonMatches(method.inputSchema, operation)
      )
        throw new BridgeError("PROTOCOL", "The registered editor method received an invalid input")
      if (Date.now() >= operation.expiresAt) throw new BridgeError("TIMEOUT", "Editor call expired")
      const rawResult = await execute(adapter, structuredClone(operation))
      if (Date.now() >= operation.expiresAt) throw new BridgeError("TIMEOUT", "Editor call expired")
      const resultSnap = snapshotBoundedJson(rawResult)
      if (!resultSnap.ok) throw new BridgeError("PROTOCOL", "The registered editor method returned an invalid result")
      const result = resultSnap.value
      if (result && typeof result === "object" && !Array.isArray(result) && "error" in result) {
        const code = (result as Record<string, unknown>).error
        const adapterErrors = validatedErrors.get(adapter)
        const errorMessage = typeof code === "string" ? adapterErrors?.get(code) : undefined
        if (Object.keys(result).length === 1 && typeof code === "string" && errorMessage !== undefined) {
          // Map adapter-internal custom error keys to a canonical protocol code at the boundary.
          const canonicalCode = isBridgeErrorCode(code) ? code : "ACTION_FAILED"
          throw new BridgeError(canonicalCode, sanitizeBridgeErrorMessage(errorMessage, undefined, "Editor operation failed"))
        }
        throw new BridgeError("PROTOCOL", "The registered editor method returned an unknown error")
      }
      if (
        "phase" in operation
          ? !(operation.phase === "check" ? validEditorWriteRange(result) : validEditorCommitSnapshot(result))
          : !method || !editorJsonMatches(method.outputSchema, result)
      )
        throw new BridgeError("PROTOCOL", "The registered editor method returned an invalid result")
      if (
        "method" in operation &&
        operation.method === "editor.state.read" &&
        result &&
        typeof result === "object" &&
        !Array.isArray(result)
      ) {
        const finalSnap = snapshotBoundedJson({ ...result, adapter: descriptor })
        if (!finalSnap.ok) throw new BridgeError("PROTOCOL", "The registered editor method returned an invalid result")
        const finalResult = finalSnap.value as Record<string, unknown>
        freezeDeep(finalResult.adapter)
        return finalResult
      }
      return result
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
