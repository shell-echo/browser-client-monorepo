import { editorCapabilities, editorLimits } from "@browser-client/browser-agent"
import type { EditorAdapterDescriptor, EditorWriteResult } from "@browser-client/browser-agent"
import { BridgeError, record, editorMethod, editorWriteMethod } from "@browser-client/extension-sdk/protocol"
import type {
  EditorCommitOperation,
  EditorIdentity,
  EditorOperation,
  EditorRuntime,
} from "@browser-client/extension-sdk/protocol"

const origins = ["http://127.0.0.1:3000", "http://localhost:3000"]
const descriptor: EditorAdapterDescriptor = {
  id: "plain-text",
  version: 1,
  origins,
  capabilities: editorCapabilities,
  maxInputChars: editorLimits.inputChars,
  maxOutputChars: editorLimits.outputChars,
}

let editorElement: Element | undefined
let editorVersion: number | undefined
let editorInstance: string | undefined

export function editorIdentity(): EditorIdentity | null {
  const candidates =
    origins.includes(location.origin) && location.pathname === "/editor"
      ? document.querySelectorAll('textarea[data-browser-client-editor="plain-text"]')
      : []
  const field = candidates.length === 1 ? candidates[0] : undefined
  const declared = field?.getAttribute("data-adapter-version")
  const version = declared && /^[1-9][0-9]{0,7}$/.test(declared) ? Number(declared) : undefined
  if (field !== editorElement || version !== editorVersion) {
    editorElement = field
    editorVersion = version
    editorInstance = field && version ? crypto.randomUUID() : undefined
  }
  return version && editorInstance ? { id: descriptor.id, version, instance: editorInstance } : null
}

export function isRegisteredEditorTarget(element: Element | null) {
  return (
    !!element?.matches('textarea[data-browser-client-editor="plain-text"]') && editorIdentity()?.version === descriptor.version
  )
}

export function editorCommit(operation: EditorCommitOperation): EditorWriteResult {
  const { commit, write, reference, expiresAt } = operation
  if (write.format !== "text") throw new BridgeError("UNSUPPORTED", "This reference adapter accepts plain text only")
  const identity = editorIdentity()
  const field = editorElement
  if (
    !identity ||
    reference.origin !== location.origin ||
    !(field instanceof HTMLTextAreaElement) ||
    reference.adapterId !== identity.id ||
    reference.adapterVersion !== identity.version ||
    !reference.instanceId.endsWith("_" + identity.instance)
  )
    throw new BridgeError("DOCUMENT_CHANGED", "The target editor instance changed")
  if (field.getAttribute("data-editor-ready") === "false") throw new BridgeError("EDITOR_NOT_READY", "The editor is not ready")
  if (field.readOnly || field.matches(":disabled")) throw new BridgeError("NOT_EDITABLE", "The editor is read-only")
  if (commit.before !== field.value) throw new BridgeError("REVISION_CONFLICT", "Editor content changed")
  if (commit.start !== field.selectionStart || commit.end !== field.selectionEnd)
    throw new BridgeError("SELECTION_CONFLICT", "Editor selection changed")
  const text = write.text.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  const start = write.action === "insert" ? commit.end : commit.start
  const after = commit.before.slice(0, start) + text + commit.before.slice(commit.end)
  if (after.length > editorLimits.documentChars)
    throw new BridgeError("PAYLOAD_TOO_LARGE", "Editor content exceeds the configured limit")
  if (Date.now() >= expiresAt) throw new BridgeError("TIMEOUT", "Editor approval expired")
  field.setRangeText(text, start, commit.end, "end")
  field.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }))
  const offset = start + text.length
  if (
    editorIdentity()?.instance !== identity.instance ||
    field.value !== after ||
    field.selectionStart !== offset ||
    field.selectionEnd !== offset
  )
    throw new BridgeError("EDITOR_RESULT_UNKNOWN", "The editor changed after writing; reread before editing again")
  return {
    reference,
    accepted: true,
    action: write.action,
    previousRevision: write.revision!,
    revision: commit.nextRevision,
    selectionFingerprint: commit.nextSelection,
    length: write.text.length,
  }
}

// Serialized by Chrome. This fixed function has no module dependencies or
// caller-supplied selectors. Its only target is the registered textarea.
async function plainTextEditor(
  operation: EditorOperation,
  limits: { inputChars: number; outputChars: number; documentChars: number },
) {
  const { reference, expiresAt, method, write } = operation
  const error = (code: string) => ({ error: code })
  if (Date.now() >= expiresAt) return error("TIMEOUT")
  if (location.origin !== reference.origin || location.pathname !== "/editor") return error("DOCUMENT_CHANGED")
  const marked = document.querySelectorAll('textarea[data-browser-client-editor="plain-text"]')
  const field = marked.length === 1 ? marked[0] : undefined
  if (!(field instanceof HTMLTextAreaElement)) return error("ADAPTER_NOT_FOUND")
  if (field.getAttribute("data-adapter-version") !== "1") return error("ADAPTER_VERSION_UNSUPPORTED")
  const ready = field.getAttribute("data-editor-ready") !== "false"
  const editable = ready && !field.readOnly && !field.matches(":disabled")
  const before = field.value
  const start = field.selectionStart
  const end = field.selectionEnd
  if (before.length > limits.documentChars) return error("PAYLOAD_TOO_LARGE")
  const hash = async (parts: (string | number)[]) => {
    // JSON preserves UTF-16 code units, including unmatched surrogates.
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([operation.salt, ...parts])))
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
  }
  const revision = await hash(["revision", reference.instanceId, before])
  const selectionFingerprint = await hash(["selection", revision, start, end, before.slice(start, end)])
  const verifySnapshot = () => {
    if (Date.now() >= expiresAt) return "TIMEOUT"
    const current = document.querySelectorAll('textarea[data-browser-client-editor="plain-text"]')
    if (
      location.origin !== reference.origin ||
      location.pathname !== "/editor" ||
      current.length !== 1 ||
      current[0] !== field ||
      field.getAttribute("data-adapter-version") !== "1"
    )
      return "DOCUMENT_CHANGED"
    if (field.value !== before) return "REVISION_CONFLICT"
    if (field.selectionStart !== start || field.selectionEnd !== end) return "SELECTION_CONFLICT"
    if (ready !== (field.getAttribute("data-editor-ready") !== "false")) return "EDITOR_NOT_READY"
    return undefined
  }
  const changed = verifySnapshot()
  if (changed) return error(changed)
  if (method === "editor.state.read") {
    return {
      reference,
      ready,
      editable,
      focused: document.activeElement === field,
      selectionAvailable: ready,
      contentAvailable: ready,
      revision,
      updatedAt: Date.now(),
    }
  }
  if (!ready) return error("EDITOR_NOT_READY")
  if (method === "editor.selection.read") {
    const text = before.slice(start, Math.min(end, start + limits.outputChars))
    return {
      reference,
      text,
      fingerprint: selectionFingerprint,
      documentRevision: revision,
      truncated: text.length < end - start,
      start: { offset: start },
      end: { offset: end },
    }
  }
  if (method === "editor.content.read") {
    const text = before.slice(0, limits.outputChars)
    const fingerprint = await hash(["content", revision])
    const changed = verifySnapshot()
    return changed
      ? error(changed)
      : { reference, text, fingerprint, revision, truncated: text.length < before.length, length: before.length }
  }
  if (!write || (method !== "editor.write.check" && method !== "editor.write.prepare")) return error("UNSUPPORTED")
  if (!editable || field.readOnly || field.matches(":disabled")) return error("NOT_EDITABLE")
  if (write.revision !== undefined && write.revision !== revision) return error("REVISION_CONFLICT")
  if (write.selectionFingerprint !== undefined && write.selectionFingerprint !== selectionFingerprint)
    return error("SELECTION_CONFLICT")
  if (method === "editor.write.check") return { revision, selectionFingerprint, start, end }
  if (write.revision !== revision || write.selectionFingerprint !== selectionFingerprint) return error("CONFIRMATION_REQUIRED")
  const text = write.text.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  const from = write.action === "insert" ? end : start
  const after = before.slice(0, from) + text + before.slice(end)
  if (text.length > limits.inputChars || after.length > limits.documentChars) return error("PAYLOAD_TOO_LARGE")
  const nextRevision = await hash(["revision", reference.instanceId, after])
  const offset = from + text.length
  const nextSelection = await hash(["selection", nextRevision, offset, offset, ""])
  const beforeCommit = verifySnapshot()
  return beforeCommit ? error(beforeCommit) : { before, start, end, nextRevision, nextSelection }
}

const errors: Readonly<Record<string, string>> = {
  ADAPTER_NOT_FOUND: "No registered editor is present",
  ADAPTER_VERSION_UNSUPPORTED: "Requested adapter version is unavailable",
  DOCUMENT_CHANGED: "The target editor document changed",
  EDITOR_NOT_READY: "The editor is not ready",
  NOT_EDITABLE: "The editor is read-only",
  REVISION_CONFLICT: "Editor content changed; read the current revision again",
  SELECTION_CONFLICT: "Editor selection changed; read the current selection again",
  PAYLOAD_TOO_LARGE: "Editor content exceeds the configured limit",
  CONFIRMATION_REQUIRED: "The confirmed editor context is unavailable",
  EDITOR_RESULT_UNKNOWN: "The editor changed after writing; reread before editing again",
  TIMEOUT: "Editor call expired; reread before editing again",
  UNSUPPORTED: "This editor operation is unavailable",
}

export const editorRuntime: EditorRuntime = {
  descriptors: [descriptor],
  async invoke(operation) {
    const { method, reference } = operation
    if (
      reference.adapterId !== descriptor.id ||
      reference.adapterVersion !== descriptor.version ||
      !descriptor.origins.includes(reference.origin)
    )
      throw new BridgeError("ADAPTER_NOT_FOUND", "No registered adapter matches the document")
    if (
      method !== "editor.write.check" &&
      method !== "editor.write.prepare" &&
      (!editorMethod(method) || !descriptor.capabilities.includes(method))
    )
      throw new BridgeError("UNSUPPORTED", "This editor operation is unavailable")
    if (editorMethod(method) && editorWriteMethod(method))
      throw new BridgeError("UNSUPPORTED", "Editor commits run in the isolated page agent")
    let results: chrome.scripting.InjectionResult<Awaited<ReturnType<typeof plainTextEditor>>>[]
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: reference.tabId, documentIds: [reference.documentId] },
        world: "MAIN",
        func: plainTextEditor,
        args: [operation, editorLimits],
      })
    } catch {
      throw new BridgeError("DOCUMENT_CHANGED", "The target editor is unavailable; reread before editing again")
    }
    const [entry] = results
    if (results.length !== 1 || entry.frameId !== 0 || entry.documentId !== reference.documentId)
      throw new BridgeError("DOCUMENT_CHANGED", "The target editor document changed")
    const result: unknown = entry.result
    if (record(result) && typeof result.error === "string" && Object.hasOwn(errors, result.error))
      throw new BridgeError(result.error, errors[result.error])
    if (method === "editor.state.read" && record(result)) return { ...result, adapter: descriptor }
    return result
  },
}
