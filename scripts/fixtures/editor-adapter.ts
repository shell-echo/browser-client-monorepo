import { editorCapabilities, editorLimits } from "@browser-client/browser-agent"
import type { EditorAdapterDescriptor, EditorWriteResult } from "@browser-client/browser-agent"
import { BridgeError } from "@browser-client/extension-sdk/protocol"
import type { EditorCommitOperation, EditorIdentity, EditorOperation } from "@browser-client/extension-sdk/protocol"
import { createEditorPageHandlers } from "@browser-client/extension-sdk/editor"
import type { EditorAdapterRegistration } from "@browser-client/extension-sdk/editor"

const origins = ["http://127.0.0.1:3000", "http://localhost:3000"]
const descriptor: EditorAdapterDescriptor = {
  id: "plain-text-fixture",
  version: 1,
  origins,
  capabilities: editorCapabilities,
  maxInputChars: editorLimits.inputChars,
  maxOutputChars: editorLimits.outputChars,
}

let editorElement: HTMLTextAreaElement | undefined
let editorInstance: string | undefined

function findField() {
  if (!origins.includes(location.origin) || location.pathname !== "/editor") return undefined
  const fields = document.querySelectorAll('textarea[data-browser-client-editor="plain-text-fixture"]')
  return fields.length === 1 && fields[0] instanceof HTMLTextAreaElement ? fields[0] : undefined
}

function identity(): EditorIdentity | null {
  const field = findField()
  if (field !== editorElement) {
    editorElement = field
    editorInstance = field ? crypto.randomUUID() : undefined
  }
  return editorInstance ? { id: descriptor.id, version: descriptor.version, instance: editorInstance } : null
}

function commit(operation: EditorCommitOperation): EditorWriteResult {
  const current = identity()
  const field = editorElement
  const { commit: snapshot, write, reference, expiresAt } = operation
  if (
    !current ||
    !field ||
    reference.adapterId !== current.id ||
    reference.adapterVersion !== current.version ||
    reference.origin !== location.origin
  )
    throw new BridgeError("DOCUMENT_CHANGED", "The target editor instance changed")
  if (write.format !== "text") throw new BridgeError("UNSUPPORTED", "The fixture accepts text payloads only")
  if (field.dataset.editorReady === "false") throw new BridgeError("EDITOR_NOT_READY", "The editor is not ready")
  if (field.readOnly || field.disabled) throw new BridgeError("NOT_EDITABLE", "The editor is read-only")
  if (field.value !== snapshot.before) throw new BridgeError("REVISION_CONFLICT", "Editor content changed")
  if (field.selectionStart !== snapshot.start || field.selectionEnd !== snapshot.end)
    throw new BridgeError("SELECTION_CONFLICT", "Editor selection changed")
  if (Date.now() >= expiresAt) throw new BridgeError("TIMEOUT", "Editor approval expired")
  const text = write.text.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  const start = write.action === "insert" ? snapshot.end : snapshot.start
  const after = snapshot.before.slice(0, start) + text + snapshot.before.slice(snapshot.end)
  if (after.length > editorLimits.documentChars)
    throw new BridgeError("PAYLOAD_TOO_LARGE", "Editor content exceeds the configured limit")
  field.setRangeText(text, start, snapshot.end, "end")
  field.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }))
  const offset = start + text.length
  if (
    identity()?.instance !== current.instance ||
    field.value !== after ||
    field.selectionStart !== offset ||
    field.selectionEnd !== offset
  )
    throw new BridgeError("EDITOR_RESULT_UNKNOWN", "The editor changed after writing")
  return {
    reference,
    accepted: true,
    action: write.action,
    previousRevision: write.revision!,
    revision: snapshot.nextRevision,
    selectionFingerprint: snapshot.nextSelection,
    length: write.text.length,
  }
}

async function mainWorld(operation: EditorOperation, limits: typeof editorLimits) {
  const { reference, expiresAt, method, write } = operation
  const error = (code: string) => ({ error: code })
  if (Date.now() >= expiresAt || location.origin !== reference.origin || location.pathname !== "/editor")
    return error("DOCUMENT_CHANGED")
  const fields = document.querySelectorAll('textarea[data-browser-client-editor="plain-text-fixture"]')
  const field = fields.length === 1 && fields[0] instanceof HTMLTextAreaElement ? fields[0] : undefined
  if (!field) return error("ADAPTER_NOT_FOUND")
  const ready = field.dataset.editorReady !== "false"
  const before = field.value
  const start = field.selectionStart
  const end = field.selectionEnd
  if (before.length > limits.documentChars) return error("PAYLOAD_TOO_LARGE")
  const hash = async (parts: (string | number)[]) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([operation.salt, ...parts])))
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
  }
  const revision = await hash(["revision", reference.instanceId, before])
  const selectionFingerprint = await hash(["selection", revision, start, end, before.slice(start, end)])
  const verify = () => {
    if (Date.now() >= expiresAt) return "TIMEOUT"
    const current = document.querySelectorAll('textarea[data-browser-client-editor="plain-text-fixture"]')
    if (location.origin !== reference.origin || location.pathname !== "/editor" || current.length !== 1 || current[0] !== field)
      return "DOCUMENT_CHANGED"
    if (field.value !== before) return "REVISION_CONFLICT"
    if (field.selectionStart !== start || field.selectionEnd !== end) return "SELECTION_CONFLICT"
    if (ready !== (field.dataset.editorReady !== "false")) return "EDITOR_NOT_READY"
    return undefined
  }
  const changed = verify()
  if (changed) return error(changed)
  if (method === "editor.state.read")
    return {
      reference,
      ready,
      editable: ready && !field.readOnly && !field.disabled,
      focused: document.activeElement === field,
      selectionAvailable: ready,
      contentAvailable: ready,
      revision,
      updatedAt: Date.now(),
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
    const result = verify()
    return result
      ? error(result)
      : {
          reference,
          text,
          fingerprint,
          revision,
          truncated: text.length < before.length,
          length: before.length,
        }
  }
  if (!write || (method !== "editor.write.check" && method !== "editor.write.prepare")) return error("UNSUPPORTED")
  if (!ready || field.readOnly || field.disabled) return error("NOT_EDITABLE")
  if (write.revision !== undefined && write.revision !== revision) return error("REVISION_CONFLICT")
  if (write.selectionFingerprint !== undefined && write.selectionFingerprint !== selectionFingerprint)
    return error("SELECTION_CONFLICT")
  if (method === "editor.write.check") return { revision, selectionFingerprint, start, end }
  if (write.revision !== revision || write.selectionFingerprint !== selectionFingerprint) return error("CONFIRMATION_REQUIRED")
  const text = write.text.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  const from = write.action === "insert" ? end : start
  const after = before.slice(0, from) + text + before.slice(end)
  if (after.length > limits.documentChars) return error("PAYLOAD_TOO_LARGE")
  const nextRevision = await hash(["revision", reference.instanceId, after])
  const nextSelection = await hash(["selection", nextRevision, from + text.length, from + text.length, ""])
  const finalChange = verify()
  return finalChange ? error(finalChange) : { before, start, end, nextRevision, nextSelection }
}

export const editorAdapter: EditorAdapterRegistration = {
  descriptor,
  mainWorldMethods: [
    ...(["editor.state.read", "editor.selection.read", "editor.content.read"] as const).map((name) => ({
      name,
      inputSchema: { type: "object" as const },
      outputSchema: { type: "object" as const },
      mutating: false,
      requiresConfirmation: false,
    })),
    {
      name: "editor.write.check",
      inputSchema: { type: "object" as const },
      outputSchema: { type: "object" as const },
      mutating: false,
      requiresConfirmation: false,
    },
    {
      name: "editor.write.prepare",
      inputSchema: { type: "object" as const },
      outputSchema: { type: "object" as const },
      mutating: false,
      requiresConfirmation: false,
    },
  ],
  identity,
  isTarget: (element) => element === findField(),
  commit,
  mainWorld,
  errors: {
    ADAPTER_NOT_FOUND: "No registered editor is present",
    DOCUMENT_CHANGED: "The target editor document changed",
    EDITOR_NOT_READY: "The editor is not ready",
    NOT_EDITABLE: "The editor is read-only",
    REVISION_CONFLICT: "Editor content changed; read the current revision again",
    SELECTION_CONFLICT: "Editor selection changed; read the current selection again",
    CONFIRMATION_REQUIRED: "The confirmed editor context is unavailable",
    PAYLOAD_TOO_LARGE: "Editor content exceeds the configured limit",
    TIMEOUT: "Editor call expired",
    UNSUPPORTED: "This editor operation is unavailable",
  },
}

export const editorAdapters: readonly EditorAdapterRegistration[] = [editorAdapter]
export const { editorIdentity, editorCommit, isRegisteredEditorTarget } = createEditorPageHandlers(editorAdapters)
