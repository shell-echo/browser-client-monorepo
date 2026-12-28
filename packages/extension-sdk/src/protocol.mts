import {
  browserAgentCapabilities,
  BrowserAgentError,
  browserAgentErrorCodes,
  browserAgentErrorLimits,
  browserNativeLimits,
  browserSnapshotLimits,
  browserTabsLimits,
  extractBrowserAgentError,
  formatSafeErrorSummary,
  isBrowserAgentErrorCode,
  isBrowserClickCoordinate,
  isBrowserDynamicOrigin,
  isBrowserElementRef,
  isBrowserElementTarget,
  isBrowserKey,
  isBrowserMaxElements,
  isBrowserNavigationUrl,
  isBrowserSnapshotId,
  isBrowserTabId,
  isBrowserWaitCondition,
  readBrowserAgentError,
  sanitizeBrowserAgentErrorMessage,
} from "@browser-client/browser-agent"
import {
  editorDigest,
  editorId,
  editorLimits,
  editorOrigin,
  editorRecord,
  editorToken,
  editorVersion,
  validEditorDescriptor,
  validEditorReference,
  validEditorWriteInput,
} from "@browser-client/browser-agent"
import type {
  BrowserAgentCapability,
  BrowserAgentErrorCode,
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
  EditorContent,
  EditorAdapterDescriptor,
  EditorReference,
  EditorSelection,
  EditorState,
  EditorWriteApproval,
  EditorWriteInput,
  EditorWriteResult,
  InteractiveElementSnapshot,
  PageInteractiveSnapshot,
  SafeBrowserAgentErrorSummary,
} from "@browser-client/browser-agent"

export const VERSION = 1
export const PORT_NAME = "browser-client/v1"
// The bridge carries small JSON envelopes and an optional, compressed viewport
// image.  Keep the cap finite so an Agent cannot turn a Port into an unbounded
// memory queue.
export const MAX_BYTES = 131_072
export const MAX_SCREENSHOT_CHARS = 100_000
export const capabilities = browserAgentCapabilities
export type Capability = BrowserAgentCapability
export const bridgeErrorCodes = browserAgentErrorCodes
export type BridgeErrorCode = BrowserAgentErrorCode
export const bridgeErrorLimits = browserAgentErrorLimits
export type SafeBridgeErrorSummary = SafeBrowserAgentErrorSummary
export const isBridgeErrorCode = isBrowserAgentErrorCode
export const readBridgeError = readBrowserAgentError
export const extractBridgeError = extractBrowserAgentError
export const sanitizeBridgeErrorMessage = sanitizeBrowserAgentErrorMessage
export const formatSafeBridgeErrorSummary = formatSafeErrorSummary
export type Topic = "workspace" | "access"
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export interface Port {
  postMessage(message: unknown): void
  disconnect(): void
  onMessage: {
    addListener(listener: (message: unknown) => void): void
    removeListener(listener: (message: unknown) => void): void
  }
  onDisconnect: { addListener(listener: () => void): void; removeListener(listener: () => void): void }
}
export interface PageInfo {
  title: string
  url: string
  selection: string
}
export interface PageViewport {
  width: number
  height: number
  scrollX: number
  scrollY: number
  devicePixelRatio: number
}
export interface PageScreenshot {
  dataUrl: string
  // Encoded image dimensions; the Chrome adapter may downscale a native frame.
  width: number
  height: number
  // Encoded image width divided by the CSS viewport width, not necessarily DPR.
  pixelRatio: number
  mimeType: "image/jpeg" | "image/png"
}
export interface PageObserveOptions {
  includeSnapshot?: boolean
  maxElements?: number
}
export interface PageObservation {
  page: PageInfo
  viewport: PageViewport
  sensitiveFields: boolean
  screenshot?: PageScreenshot
  screenshotSuppressedReason?: "sensitive-fields" | "unavailable" | "too-large"
  snapshot?: PageInteractiveSnapshot
}
export type AgentPageObservation = Omit<PageObservation, "screenshot" | "screenshotSuppressedReason">
export type PageAction =
  | { action: "click"; x: number; y: number; confirm?: boolean }
  | { action: "click"; target: BrowserElementTarget; confirm?: boolean }
  | { action: "scroll"; deltaX: number; deltaY: number }
  | { action: "type"; text: string; replace?: boolean; target?: BrowserElementTarget; confirm?: boolean }
  | { action: "keypress"; key: string; confirm?: boolean }
export interface PageActionResult {
  accepted: true
  action: PageAction["action"] | "navigate"
  url?: string
  scrollX?: number
  scrollY?: number
  ref?: string
}
export type {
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
  InteractiveElementSnapshot,
  PageInteractiveSnapshot,
}
export interface AccessRequest {
  id: string
  origin: string
  tabId: number
  documentId: string
  capabilities: Capability[]
  expiresAt: number
  editor?: { id: string; version: number }
}
interface EditorOperationContext {
  reference: EditorReference
  expiresAt: number
  salt: string
}
interface EditorWriteContext {
  action: "insert" | "replace"
  revision?: string
  selectionFingerprint?: string
}
type ConfirmedEditorWrite = Required<EditorWriteContext> & { text: string }
export type EditorOperation = EditorOperationContext &
  (
    | { method: EditorReadMethod }
    | { phase: "check"; write: EditorWriteContext }
    | { phase: "prepare"; write: ConfirmedEditorWrite }
  )
export interface EditorRuntime {
  descriptors: readonly EditorAdapterDescriptor[]
  invoke(operation: EditorOperation): Promise<unknown>
}
export interface EditorCommitOperation extends EditorOperationContext {
  method: EditorWriteMethod
  write: ConfirmedEditorWrite
  commit: { before: string; start: number; end: number; nextRevision: string; nextSelection: string }
}
export type EditorReadMethod = "editor.state.read" | "editor.selection.read" | "editor.content.read"
export type EditorWriteMethod = "editor.content.insert" | "editor.content.replace"
export type EditorMethod = EditorReadMethod | EditorWriteMethod
export function editorMethod(value: unknown): value is EditorMethod {
  return (
    value === "editor.state.read" ||
    value === "editor.selection.read" ||
    value === "editor.content.read" ||
    value === "editor.content.insert" ||
    value === "editor.content.replace"
  )
}
export function editorWriteMethod(value: EditorMethod): value is EditorWriteMethod {
  return value === "editor.content.insert" || value === "editor.content.replace"
}
export interface EditorIdentity {
  id: string
  version: number
  instance: string
}
export function decodeEditorIdentity(raw: unknown): EditorIdentity | null {
  if (raw === null) return null
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid isolated editor identity")
  const value = snap.value
  if (
    !editorRecord(value, ["id", "version", "instance"]) ||
    !editorId(value.id) ||
    !editorVersion(value.version) ||
    !editorToken(value.instance) ||
    value.instance.length > 64
  )
    fail("PROTOCOL", "Invalid isolated editor identity")
  return { id: value.id, version: value.version, instance: value.instance }
}
export interface Methods {
  "bridge.info": {
    params: Record<string, never>
    result: { version: number; epoch: string; instance: string; context: string }
  }
  "bridge.capabilities": {
    params: Record<string, never>
    result: { capabilities: Capability[] }
  }
  "workspace.get": { params: Record<string, never>; result: { name: string } }
  "workspace.set": { params: { name: string }; result: { name: string } }
  "page.read": { params: { tabId?: number }; result: PageInfo }
  "page.observe": {
    params: { tabId?: number; includeScreenshot?: boolean; includeSnapshot?: boolean; maxElements?: number }
    result: PageObservation
  }
  "page.click": {
    params: { x: number; y: number; confirm?: boolean } | { target: BrowserElementTarget; confirm?: boolean }
    result: PageActionResult
  }
  "page.scroll": { params: { deltaX: number; deltaY: number }; result: PageActionResult }
  "page.type": {
    params: { text: string; replace?: boolean; target?: BrowserElementTarget; confirm?: boolean }
    result: PageActionResult
  }
  "page.keypress": { params: { key: string; confirm?: boolean }; result: PageActionResult }
  "page.navigate": { params: { url: string; confirm?: boolean }; result: PageActionResult }
  "page.wait": { params: BrowserWaitCondition; result: BrowserWaitResult }
  "tabs.list": { params: Record<string, never>; result: BrowserTabsListResult }
  "tabs.focus": { params: { tabId: number }; result: BrowserTabFocusResult }
  "tabs.open": { params: { url: string; active?: boolean; confirm?: boolean }; result: BrowserTabOpenResult }
  "sites.list": { params: Record<string, never>; result: BrowserSiteOriginsResult }
  "sites.allow": { params: { origin: string; rollbackPermissionOnFailure?: boolean }; result: BrowserSiteAllowResult }
  "sites.revoke": { params: { origin: string }; result: BrowserSiteRevokeResult }
  "control.state": { params: Record<string, never>; result: BrowserControlState }
  "control.pause": { params: { paused: boolean }; result: BrowserControlPauseResult }
  "control.revokeAll": { params: Record<string, never>; result: BrowserControlRevokeAllResult }
  "editor.state.read": { params: { reference?: EditorReference }; result: EditorState }
  "editor.selection.read": { params: { reference: EditorReference }; result: EditorSelection }
  "editor.content.read": { params: { reference: EditorReference }; result: EditorContent }
  "editor.content.insert": { params: EditorWriteInput; result: EditorWriteResult }
  "editor.content.replace": { params: EditorWriteInput & { expectedRevision: string }; result: EditorWriteResult }
  "editor.write.pending": { params: Record<string, never>; result: { writes: EditorWriteApproval[] } }
  "editor.write.detail": { params: { id: string }; result: { id: string; fullText: string } }
  "editor.write.decide": { params: { id: string; allow: boolean }; result: { accepted: boolean } }
  "access.request": { params: { capabilities: Capability[] }; result: { id: string; status: "pending" | "granted" } }
  "access.status": {
    params: { id: string }
    result: { id: string; status: "pending" | "granted" | "denied" | "expired" }
  }
  "access.pending": { params: Record<string, never>; result: { requests: AccessRequest[] } }
  "access.decide": { params: { id: string; allow: boolean }; result: { accepted: boolean } }
  "access.grants": { params: Record<string, never>; result: { grants: AccessRequest[] } }
  "access.revoke": { params: { id: string }; result: { accepted: boolean } }
}
export type Method = keyof Methods
export type Request = { v: 1; kind: "request"; id: string; method: Method; params: Record<string, unknown>; deadline: number }
export type Incoming =
  Request | { v: 1; kind: "subscribe" | "unsubscribe"; topic: Topic } | { v: 1; kind: "cancel"; id: string }
export type Outgoing =
  | { v: 1; kind: "result"; id: string; value: Json }
  | { v: 1; kind: "error"; id: string; code: BridgeErrorCode; message: string }
  | { v: 1; kind: "event"; topic: Topic; epoch: string; revision: number; value: Json }
  | { v: 1; kind: "agent.read"; id: string }
  | { v: 1; kind: "agent.observe"; id: string; includeSnapshot?: boolean; maxElements?: number }
  | { v: 1; kind: "agent.action"; id: string; action: PageAction }
  | { v: 1; kind: "agent.wait"; id: string; condition: BrowserWaitCondition }
  | { v: 1; kind: "agent.cancel"; id: string }
  | { v: 1; kind: "agent.editor.identity"; id: string }
  | { v: 1; kind: "agent.editor.commit"; id: string; operation: EditorCommitOperation }
  | {
      v: 1
      kind: "agent.result"
      id: string
      value: PageInfo | PageObservation | PageActionResult | BrowserWaitResult | EditorIdentity | EditorWriteResult | null
    }
  | { v: 1; kind: "agent.error"; id: string; code: BridgeErrorCode; message: string }

export class BridgeError extends BrowserAgentError<string> {
  constructor(code: string, message: string) {
    super(code, message)
    this.name = "BridgeError"
  }
}
export function fail(code: string, message: string): never {
  throw new BridgeError(code, message)
}
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
export function snapshotBoundedJson(value: unknown): { ok: true; value: unknown } | { ok: false } {
  try {
    let nodes = 0
    let budget = 0
    const seen = new Map<object, { state: "visiting" } | { state: "done"; value: unknown }>()
    const charge = (chars: number): boolean => {
      budget += chars
      return budget <= MAX_BYTES
    }
    const cloneClean = (item: unknown, depth: number): { ok: true; value: unknown } | { ok: false } => {
      if (++nodes > 4096 || depth > 12) return { ok: false }
      if (typeof item === "string")
        return item.length <= MAX_BYTES && charge(item.length + 2) ? { ok: true, value: item } : { ok: false }
      if (item === null || typeof item === "boolean") return charge(5) ? { ok: true, value: item } : { ok: false }
      if (typeof item === "number") return Number.isFinite(item) && charge(24) ? { ok: true, value: item } : { ok: false }
      if (Array.isArray(item)) {
        if (item.length > 4096 || !charge(2)) return { ok: false }
        const out: unknown[] = []
        for (let i = 0; i < item.length; i++) {
          if (!charge(1)) return { ok: false }
          const child = cloneClean(item[i], depth + 1)
          if (!child.ok) return { ok: false }
          out.push(child.value)
        }
        return { ok: true, value: out }
      }
      if (!record(item)) return { ok: false }
      const keys = Object.keys(item)
      if (keys.length > 4096 || !charge(2)) return { ok: false }
      const out: Record<string, unknown> = {}
      for (const key of keys) {
        if (!charge(key.length + 4)) return { ok: false }
        const child = cloneClean(item[key], depth + 1)
        if (!child.ok) return { ok: false }
        out[key] = child.value
      }
      return { ok: true, value: out }
    }
    const clone = (item: unknown, depth: number): { ok: true; value: unknown } | { ok: false } => {
      if (++nodes > 4096 || depth > 12) return { ok: false }
      if (typeof item === "string")
        return item.length <= MAX_BYTES && charge(item.length + 2) ? { ok: true, value: item } : { ok: false }
      if (item === null || typeof item === "boolean") return charge(5) ? { ok: true, value: item } : { ok: false }
      if (typeof item === "number") return Number.isFinite(item) && charge(24) ? { ok: true, value: item } : { ok: false }
      if (typeof item === "object") {
        const prior = seen.get(item)
        if (prior) {
          if (prior.state === "visiting") return { ok: false }
          // Reuse the already-snapshotted getter-free plain value without re-reading `item`.
          nodes--
          return cloneClean(prior.value, depth)
        }
      }
      if (Array.isArray(item)) {
        const length = item.length
        if (!Number.isSafeInteger(length) || length < 0 || length > 4096 || !charge(2)) return { ok: false }
        const ownKeys = Reflect.ownKeys(item)
        if (ownKeys.length !== length + 1) return { ok: false }
        const ownKeySet = new Set<PropertyKey>(ownKeys)
        if (ownKeySet.size !== length + 1 || !ownKeySet.has("length")) return { ok: false }
        // Validate the exact own-key set and every index descriptor BEFORE invoking any getter.
        const descs: PropertyDescriptor[] = []
        for (let i = 0; i < length; i++) {
          const indexKey = String(i)
          if (!ownKeySet.has(indexKey)) return { ok: false }
          const desc = Object.getOwnPropertyDescriptor(item, indexKey)
          if (!desc || !desc.enumerable) return { ok: false }
          descs.push(desc)
        }
        seen.set(item, { state: "visiting" })
        const out: unknown[] = []
        for (let i = 0; i < length; i++) {
          if (!charge(1)) return { ok: false }
          const desc = descs[i]
          const rawChild = desc.get ? Reflect.apply(desc.get, item, []) : desc.value
          const child = clone(rawChild, depth + 1)
          if (!child.ok) return { ok: false }
          out.push(child.value)
        }
        seen.set(item, { state: "done", value: out })
        return { ok: true, value: out }
      }
      if (!record(item) || Object.getPrototypeOf(item) !== Object.prototype) return { ok: false }
      const ownKeys = Reflect.ownKeys(item)
      if (ownKeys.length > 4096 || !charge(2)) return { ok: false }
      // Validate every own key and descriptor BEFORE invoking any getter so getters cannot rewrite hidden flags.
      const entries: Array<[string, PropertyDescriptor]> = []
      for (const ownKey of ownKeys) {
        if (
          typeof ownKey !== "string" ||
          ["__proto__", "constructor", "prototype"].includes(ownKey) ||
          ownKey.length > MAX_BYTES
        )
          return { ok: false }
        const desc = Object.getOwnPropertyDescriptor(item, ownKey)
        if (!desc || !desc.enumerable) return { ok: false }
        entries.push([ownKey, desc])
      }
      seen.set(item, { state: "visiting" })
      const out: Record<string, unknown> = {}
      for (const [ownKey, desc] of entries) {
        if (!charge(ownKey.length + 4)) return { ok: false }
        const rawChild = desc.get ? Reflect.apply(desc.get, item, []) : desc.value
        const child = clone(rawChild, depth + 1)
        if (!child.ok) return { ok: false }
        out[ownKey] = child.value
      }
      seen.set(item, { state: "done", value: out })
      return { ok: true, value: out }
    }
    const result = clone(value, 0)
    if (!result.ok) return { ok: false }
    if (new TextEncoder().encode(JSON.stringify(result.value)).length > MAX_BYTES) return { ok: false }
    return result
  } catch {
    return { ok: false }
  }
}
export function boundedJson(value: unknown): boolean {
  return snapshotBoundedJson(value).ok
}
export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value)
}
export function topic(value: unknown): value is Topic {
  return value === "workspace" || value === "access"
}
function exact(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every((key) => keys.includes(key))
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
}
export function decodeIncoming(raw: unknown): Incoming {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok || !record(snap.value) || snap.value.v !== VERSION) fail("PROTOCOL", "Unsupported or invalid bridge message")
  const value = snap.value
  if (
    (value.kind === "subscribe" || value.kind === "unsubscribe") &&
    topic(value.topic) &&
    exact(value, ["v", "kind", "topic"])
  )
    return value as Incoming
  if (value.kind === "cancel" && identifier(value.id) && exact(value, ["v", "kind", "id"])) return value as Incoming
  if (
    value.kind !== "request" ||
    !identifier(value.id) ||
    !record(value.params) ||
    !Number.isSafeInteger(value.deadline) ||
    !exact(value, ["v", "kind", "id", "method", "params", "deadline"])
  )
    fail("PROTOCOL", "Invalid bridge request")
  const p = value.params
  const empty = () => Object.keys(p).length === 0
  let valid = false
  switch (value.method) {
    case "bridge.info":
    case "bridge.capabilities":
    case "workspace.get":
    case "access.pending":
    case "access.grants":
    case "editor.write.pending":
    case "tabs.list":
    case "sites.list":
    case "control.state":
    case "control.revokeAll":
      valid = empty()
      break
    case "editor.state.read":
    case "editor.selection.read":
    case "editor.content.read":
      valid =
        exact(p, ["reference"]) &&
        ((value.method === "editor.state.read" && p.reference === undefined) || validEditorReference(p.reference))
      break
    case "editor.content.insert":
    case "editor.content.replace":
      valid = validEditorWriteInput(p, value.method === "editor.content.replace")
      break
    case "workspace.set":
      valid = exact(p, ["name"]) && typeof p.name === "string" && p.name.trim().length > 0 && p.name.length <= 80
      break
    case "page.read":
      valid = exact(p, ["tabId"]) && (p.tabId === undefined || (Number.isSafeInteger(p.tabId) && Number(p.tabId) >= 0))
      break
    case "page.observe":
      valid =
        exact(p, ["tabId", "includeScreenshot", "includeSnapshot", "maxElements"]) &&
        (p.tabId === undefined || (Number.isSafeInteger(p.tabId) && Number(p.tabId) >= 0)) &&
        (p.includeScreenshot === undefined || typeof p.includeScreenshot === "boolean") &&
        (p.includeSnapshot === undefined || typeof p.includeSnapshot === "boolean") &&
        (p.maxElements === undefined || isBrowserMaxElements(p.maxElements))
      break
    case "page.click": {
      const hasCoords = p.x !== undefined || p.y !== undefined
      const hasTarget = p.target !== undefined
      const validCoords = hasCoords && !hasTarget && isBrowserClickCoordinate(p.x) && isBrowserClickCoordinate(p.y)
      const validTarget = hasTarget && !hasCoords && isBrowserElementTarget(p.target)
      valid =
        exact(p, ["x", "y", "target", "confirm"]) &&
        (validCoords || validTarget) &&
        (p.confirm === undefined || typeof p.confirm === "boolean")
      break
    }
    case "page.scroll":
      valid =
        exact(p, ["deltaX", "deltaY"]) &&
        Number.isSafeInteger(p.deltaX) &&
        Number.isSafeInteger(p.deltaY) &&
        Math.abs(Number(p.deltaX)) <= 2_000 &&
        Math.abs(Number(p.deltaY)) <= 2_000 &&
        (Number(p.deltaX) !== 0 || Number(p.deltaY) !== 0)
      break
    case "page.type":
      valid =
        exact(p, ["text", "replace", "target", "confirm"]) &&
        typeof p.text === "string" &&
        p.text.length <= 4_096 &&
        (p.replace === undefined || typeof p.replace === "boolean") &&
        (p.target === undefined || isBrowserElementTarget(p.target)) &&
        (p.confirm === undefined || typeof p.confirm === "boolean")
      break
    case "page.keypress":
      valid = exact(p, ["key", "confirm"]) && isBrowserKey(p.key) && (p.confirm === undefined || typeof p.confirm === "boolean")
      break
    case "page.navigate":
      valid =
        exact(p, ["url", "confirm"]) &&
        isBrowserNavigationUrl(p.url) &&
        (p.confirm === undefined || typeof p.confirm === "boolean")
      break
    case "page.wait":
      valid = isBrowserWaitCondition(p)
      break
    case "tabs.focus":
      valid = exact(p, ["tabId"]) && isBrowserTabId(p.tabId)
      break
    case "tabs.open":
      valid =
        exact(p, ["url", "active", "confirm"]) &&
        isBrowserNavigationUrl(p.url) &&
        (p.active === undefined || typeof p.active === "boolean") &&
        (p.confirm === undefined || typeof p.confirm === "boolean")
      break
    case "sites.allow":
      valid =
        exact(p, ["origin", "rollbackPermissionOnFailure"]) &&
        isBrowserDynamicOrigin(p.origin) &&
        (p.rollbackPermissionOnFailure === undefined || typeof p.rollbackPermissionOnFailure === "boolean")
      break
    case "sites.revoke":
      valid = exact(p, ["origin"]) && isBrowserDynamicOrigin(p.origin)
      break
    case "control.pause":
      valid = exact(p, ["paused"]) && typeof p.paused === "boolean"
      break
    case "access.request":
      valid =
        exact(p, ["capabilities"]) &&
        Array.isArray(p.capabilities) &&
        p.capabilities.length > 0 &&
        p.capabilities.length <= capabilities.length &&
        new Set(p.capabilities).size === p.capabilities.length &&
        p.capabilities.every((c) => capabilities.includes(c as Capability))
      break
    case "editor.write.decide":
    case "access.decide":
      valid = exact(p, ["id", "allow"]) && identifier(p.id) && typeof p.allow === "boolean"
      break
    case "editor.write.detail":
    case "access.status":
    case "access.revoke":
      valid = exact(p, ["id"]) && identifier(p.id)
      break
  }
  if (!valid) fail("PROTOCOL", "Unknown method or invalid parameters")
  return value as Request
}
export function decodePage(raw: unknown): PageInfo {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid page response")
  const value = snap.value
  if (
    !record(value) ||
    !exact(value, ["title", "url", "selection"]) ||
    typeof value.title !== "string" ||
    value.title.length > 512 ||
    typeof value.url !== "string" ||
    value.url.length > 2048 ||
    typeof value.selection !== "string" ||
    value.selection.length > 4096
  )
    fail("PROTOCOL", "Invalid page response")
  return value as unknown as PageInfo
}

function decodeViewport(value: unknown): PageViewport {
  if (
    !record(value) ||
    !exact(value, ["width", "height", "scrollX", "scrollY", "devicePixelRatio"]) ||
    !Number.isSafeInteger(value.width) ||
    !Number.isSafeInteger(value.height) ||
    Number(value.width) < 1 ||
    Number(value.width) > 8_192 ||
    Number(value.height) < 1 ||
    Number(value.height) > 8_192 ||
    !Number.isFinite(value.scrollX) ||
    !Number.isFinite(value.scrollY) ||
    !Number.isFinite(value.devicePixelRatio) ||
    Number(value.devicePixelRatio) <= 0 ||
    Number(value.devicePixelRatio) > 8
  )
    fail("PROTOCOL", "Invalid viewport response")
  return value as unknown as PageViewport
}
function validBase64Payload(payload: string): boolean {
  if (payload.length === 0 || payload.length % 4 !== 0) return false
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/.test(payload)
}

export function decodeScreenshot(raw: unknown): PageScreenshot {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid screenshot response")
  const value = snap.value
  const dataUrlMatch =
    record(value) && typeof value.dataUrl === "string"
      ? /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(value.dataUrl)
      : null
  if (
    !record(value) ||
    !exact(value, ["dataUrl", "width", "height", "pixelRatio", "mimeType"]) ||
    typeof value.dataUrl !== "string" ||
    value.dataUrl.length > MAX_SCREENSHOT_CHARS ||
    !dataUrlMatch ||
    !validBase64Payload(dataUrlMatch[2]) ||
    !Number.isSafeInteger(value.width) ||
    !Number.isSafeInteger(value.height) ||
    Number(value.width) < 1 ||
    Number(value.width) > 8_192 ||
    Number(value.height) < 1 ||
    Number(value.height) > 8_192 ||
    !Number.isFinite(value.pixelRatio) ||
    Number(value.pixelRatio) <= 0 ||
    Number(value.pixelRatio) > 8 ||
    !oneOf(value.mimeType, ["image/jpeg", "image/png"]) ||
    dataUrlMatch[1] !== value.mimeType
  )
    fail("PROTOCOL", "Invalid screenshot response")
  return value as unknown as PageScreenshot
}
function decodeInteractiveElement(value: unknown): InteractiveElementSnapshot {
  if (
    !record(value) ||
    !exact(value, ["ref", "role", "name", "bounds", "disabled", "checked", "focused", "requiresConfirmation"]) ||
    !isBrowserElementRef(value.ref) ||
    typeof value.role !== "string" ||
    value.role.length === 0 ||
    value.role.length > browserSnapshotLimits.maxRoleLength ||
    typeof value.name !== "string" ||
    value.name.length > browserSnapshotLimits.maxNameLength ||
    !record(value.bounds) ||
    !exact(value.bounds, ["x", "y", "width", "height"]) ||
    !Number.isFinite(value.bounds.x) ||
    !Number.isFinite(value.bounds.y) ||
    !Number.isFinite(value.bounds.width) ||
    !Number.isFinite(value.bounds.height) ||
    Number(value.bounds.width) < 0 ||
    Number(value.bounds.height) < 0 ||
    (value.disabled !== undefined && typeof value.disabled !== "boolean") ||
    (value.checked !== undefined && typeof value.checked !== "boolean") ||
    (value.focused !== undefined && typeof value.focused !== "boolean") ||
    (value.requiresConfirmation !== undefined && typeof value.requiresConfirmation !== "boolean")
  )
    fail("PROTOCOL", "Invalid interactive element snapshot")
  return value as unknown as InteractiveElementSnapshot
}
function decodeInteractiveSnapshot(value: unknown): PageInteractiveSnapshot {
  if (
    !record(value) ||
    !exact(value, ["snapshotId", "truncated", "suppressedCount", "elements"]) ||
    !isBrowserSnapshotId(value.snapshotId) ||
    typeof value.truncated !== "boolean" ||
    !Number.isSafeInteger(value.suppressedCount) ||
    Number(value.suppressedCount) < 0 ||
    Number(value.suppressedCount) > 100_000 ||
    !Array.isArray(value.elements) ||
    value.elements.length > browserSnapshotLimits.maxElements
  )
    fail("PROTOCOL", "Invalid interactive snapshot response")
  const seenRefs = new Set<string>()
  const elements = value.elements.map((entry) => {
    const item = decodeInteractiveElement(entry)
    if (seenRefs.has(item.ref)) fail("PROTOCOL", "Duplicate element ref in snapshot")
    seenRefs.add(item.ref)
    return item
  })
  return {
    snapshotId: value.snapshotId,
    truncated: value.truncated,
    suppressedCount: value.suppressedCount as number,
    elements,
  }
}
export function decodeAgentObservation(raw: unknown): AgentPageObservation {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid agent page observation")
  const value = snap.value
  if (!record(value) || !exact(value, ["page", "viewport", "sensitiveFields", "snapshot"]))
    fail("PROTOCOL", "Invalid agent page observation")
  const page = decodePage(value.page)
  const viewport = decodeViewport(value.viewport)
  if (typeof value.sensitiveFields !== "boolean") fail("PROTOCOL", "Invalid sensitive field marker")
  const snapshot = value.snapshot !== undefined ? decodeInteractiveSnapshot(value.snapshot) : undefined
  return {
    page,
    viewport,
    sensitiveFields: value.sensitiveFields,
    ...(snapshot !== undefined ? { snapshot } : {}),
  }
}
export function decodeObservation(raw: unknown): PageObservation {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid page observation")
  const value = snap.value
  if (
    !record(value) ||
    !exact(value, ["page", "viewport", "sensitiveFields", "screenshot", "screenshotSuppressedReason", "snapshot"])
  )
    fail("PROTOCOL", "Invalid page observation")
  const page = decodePage(value.page)
  const viewport = decodeViewport(value.viewport)
  if (typeof value.sensitiveFields !== "boolean") fail("PROTOCOL", "Invalid sensitive field marker")
  if (value.screenshot !== undefined) {
    if (value.sensitiveFields || value.screenshotSuppressedReason !== undefined)
      fail("PROTOCOL", "Screenshot cannot accompany sensitive or suppressed observations")
    decodeScreenshot(value.screenshot)
  }
  if (
    value.screenshotSuppressedReason !== undefined &&
    !oneOf(value.screenshotSuppressedReason, ["sensitive-fields", "unavailable", "too-large"])
  )
    fail("PROTOCOL", "Invalid screenshot suppression reason")
  const snapshot = value.snapshot !== undefined ? decodeInteractiveSnapshot(value.snapshot) : undefined
  return { ...value, page, viewport, ...(snapshot !== undefined ? { snapshot } : {}) } as PageObservation
}
export function decodeAction(raw: unknown): PageAction {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid page action")
  const value = snap.value
  if (!record(value) || typeof value.action !== "string") fail("PROTOCOL", "Invalid page action")
  switch (value.action) {
    case "click": {
      const hasCoords = value.x !== undefined || value.y !== undefined
      const hasTarget = value.target !== undefined
      const validCoords = hasCoords && !hasTarget && isBrowserClickCoordinate(value.x) && isBrowserClickCoordinate(value.y)
      const validTarget = hasTarget && !hasCoords && isBrowserElementTarget(value.target)
      if (
        !exact(value, ["action", "x", "y", "target", "confirm"]) ||
        (!validCoords && !validTarget) ||
        (value.confirm !== undefined && typeof value.confirm !== "boolean")
      )
        fail("PROTOCOL", "Invalid click action")
      return value as PageAction
    }
    case "scroll":
      if (
        !exact(value, ["action", "deltaX", "deltaY"]) ||
        !Number.isSafeInteger(value.deltaX) ||
        !Number.isSafeInteger(value.deltaY) ||
        Math.abs(Number(value.deltaX)) > 2_000 ||
        Math.abs(Number(value.deltaY)) > 2_000 ||
        (Number(value.deltaX) === 0 && Number(value.deltaY) === 0)
      )
        fail("PROTOCOL", "Invalid scroll action")
      return value as PageAction
    case "type":
      if (
        !exact(value, ["action", "text", "replace", "target", "confirm"]) ||
        typeof value.text !== "string" ||
        value.text.length > 4_096 ||
        (value.replace !== undefined && typeof value.replace !== "boolean") ||
        (value.target !== undefined && !isBrowserElementTarget(value.target)) ||
        (value.confirm !== undefined && typeof value.confirm !== "boolean")
      )
        fail("PROTOCOL", "Invalid type action")
      return value as PageAction
    case "keypress":
      if (
        !exact(value, ["action", "key", "confirm"]) ||
        !isBrowserKey(value.key) ||
        (value.confirm !== undefined && typeof value.confirm !== "boolean")
      )
        fail("PROTOCOL", "Invalid keypress action")
      return value as PageAction
    default:
      fail("PROTOCOL", "Unsupported page action")
  }
}
export function decodeActionResult(raw: unknown): PageActionResult {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid action result")
  const value = snap.value
  if (
    !record(value) ||
    !exact(value, ["accepted", "action", "url", "scrollX", "scrollY", "ref"]) ||
    value.accepted !== true ||
    !oneOf(value.action, ["click", "scroll", "type", "keypress", "navigate"]) ||
    (value.url !== undefined && (typeof value.url !== "string" || value.url.length > 2_048)) ||
    (value.scrollX !== undefined && !Number.isFinite(value.scrollX)) ||
    (value.scrollY !== undefined && !Number.isFinite(value.scrollY)) ||
    (value.ref !== undefined && !isBrowserElementRef(value.ref))
  )
    fail("PROTOCOL", "Invalid action result")
  return value as unknown as PageActionResult
}
export function decodeWaitCondition(raw: unknown): BrowserWaitCondition {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok || !isBrowserWaitCondition(snap.value)) fail("PROTOCOL", "Invalid wait condition")
  return snap.value
}
export function decodeWaitResult(raw: unknown): BrowserWaitResult {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid wait result")
  const value = snap.value
  if (
    !record(value) ||
    !exact(value, ["matched", "elapsedMs"]) ||
    value.matched !== true ||
    !Number.isSafeInteger(value.elapsedMs) ||
    Number(value.elapsedMs) < 0 ||
    Number(value.elapsedMs) > 60_000
  )
    fail("PROTOCOL", "Invalid wait result")
  return value as unknown as BrowserWaitResult
}

function validCapabilities(value: unknown) {
  return (
    Array.isArray(value) &&
    value.length <= capabilities.length &&
    new Set(value).size === value.length &&
    value.every((c) => capabilities.includes(c as Capability))
  )
}
function accessRecord(value: unknown) {
  if (
    !record(value) ||
    !exact(value, ["id", "origin", "tabId", "documentId", "capabilities", "expiresAt", "editor"]) ||
    !identifier(value.id) ||
    typeof value.origin !== "string" ||
    typeof value.documentId !== "string" ||
    value.documentId.length > 128 ||
    !Number.isSafeInteger(value.tabId) ||
    Number(value.tabId) < 0 ||
    !Number.isSafeInteger(value.expiresAt) ||
    !validCapabilities(value.capabilities) ||
    (value.editor !== undefined &&
      (!editorRecord(value.editor, ["id", "version"]) || !editorId(value.editor.id) || !editorVersion(value.editor.version)))
  )
    return false
  return editorOrigin(value.origin)
}
function count(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max
}

export function validEditorWriteRange(
  value: unknown,
): value is { revision: string; selectionFingerprint: string; start: number; end: number } {
  return (
    editorRecord(value, ["revision", "selectionFingerprint", "start", "end"]) &&
    editorDigest(value.revision) &&
    editorDigest(value.selectionFingerprint) &&
    count(value.start, editorLimits.documentChars) &&
    count(value.end, editorLimits.documentChars) &&
    value.start <= value.end
  )
}

export function validEditorCommitSnapshot(value: unknown): value is EditorCommitOperation["commit"] {
  return (
    editorRecord(value, ["before", "start", "end", "nextRevision", "nextSelection"]) &&
    typeof value.before === "string" &&
    value.before.length <= editorLimits.documentChars &&
    count(value.start, value.before.length) &&
    count(value.end, value.before.length) &&
    value.start <= value.end &&
    editorDigest(value.nextRevision) &&
    editorDigest(value.nextSelection)
  )
}

export function decodeEditorCommit(raw: unknown): EditorCommitOperation {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid editor commit")
  const value = snap.value
  if (
    !editorRecord(value, ["method", "reference", "expiresAt", "salt", "write", "commit"]) ||
    (value.method !== "editor.content.insert" && value.method !== "editor.content.replace") ||
    !validEditorReference(value.reference) ||
    !count(value.expiresAt, Number.MAX_SAFE_INTEGER) ||
    !editorToken(value.salt) ||
    !editorRecord(value.write, ["action", "text", "revision", "selectionFingerprint"]) ||
    value.write.action !== (value.method === "editor.content.insert" ? "insert" : "replace") ||
    typeof value.write.text !== "string" ||
    value.write.text.length > editorLimits.inputChars ||
    value.write.text.includes("\0") ||
    !editorDigest(value.write.revision) ||
    !editorDigest(value.write.selectionFingerprint) ||
    !validEditorCommitSnapshot(value.commit)
  )
    fail("PROTOCOL", "Invalid editor commit")
  return value as unknown as EditorCommitOperation
}

export function decodeEditorResult<M extends EditorMethod>(method: M, raw: unknown): Methods[M]["result"] {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) fail("PROTOCOL", "Invalid editor response")
  const value = snap.value
  if (!record(value) || !validEditorReference(value.reference)) fail("PROTOCOL", "Invalid editor response")
  let valid: boolean
  switch (method) {
    case "editor.state.read":
      valid =
        exact(value, [
          "reference",
          "adapter",
          "ready",
          "editable",
          "focused",
          "selectionAvailable",
          "contentAvailable",
          "revision",
          "updatedAt",
        ]) &&
        validEditorDescriptor(value.adapter) &&
        value.adapter.id === value.reference.adapterId &&
        value.adapter.version === value.reference.adapterVersion &&
        value.adapter.origins.includes(value.reference.origin) &&
        ["ready", "editable", "focused", "selectionAvailable", "contentAvailable"].every(
          (key) => typeof value[key] === "boolean",
        ) &&
        editorDigest(value.revision) &&
        count(value.updatedAt, Number.MAX_SAFE_INTEGER)
      break
    case "editor.selection.read":
      valid =
        exact(value, ["reference", "text", "fingerprint", "documentRevision", "truncated", "start", "end"]) &&
        typeof value.text === "string" &&
        value.text.length <= editorLimits.outputChars &&
        editorDigest(value.fingerprint) &&
        editorDigest(value.documentRevision) &&
        typeof value.truncated === "boolean" &&
        editorRecord(value.start, ["offset"]) &&
        count(value.start.offset, editorLimits.documentChars) &&
        editorRecord(value.end, ["offset"]) &&
        count(value.end.offset, editorLimits.documentChars) &&
        value.start.offset <= value.end.offset &&
        (value.truncated
          ? value.text.length < value.end.offset - value.start.offset
          : value.text.length === value.end.offset - value.start.offset)
      break
    case "editor.content.read":
      valid =
        exact(value, ["reference", "text", "fingerprint", "revision", "truncated", "length"]) &&
        typeof value.text === "string" &&
        value.text.length <= editorLimits.outputChars &&
        editorDigest(value.fingerprint) &&
        editorDigest(value.revision) &&
        count(value.length, editorLimits.documentChars) &&
        value.truncated === value.text.length < value.length &&
        value.text.length <= value.length
      break
    default:
      valid =
        exact(value, ["reference", "accepted", "action", "previousRevision", "revision", "selectionFingerprint", "length"]) &&
        value.accepted === true &&
        value.action === (method === "editor.content.insert" ? "insert" : "replace") &&
        editorDigest(value.previousRevision) &&
        editorDigest(value.revision) &&
        editorDigest(value.selectionFingerprint) &&
        count(value.length, editorLimits.inputChars)
  }
  if (!valid) fail("PROTOCOL", "Editor response does not match its contract")
  return value as unknown as Methods[M]["result"]
}

function validEditorApproval(value: unknown) {
  return (
    editorRecord(value, ["id", "reference", "action", "preview", "fullText", "length", "start", "end", "expiresAt"]) &&
    editorToken(value.id) &&
    validEditorReference(value.reference) &&
    (value.action === "insert" || value.action === "replace") &&
    typeof value.preview === "string" &&
    value.preview.length <= editorLimits.previewChars &&
    count(value.length, editorLimits.inputChars) &&
    value.preview.length <= value.length &&
    (value.fullText === undefined ||
      (typeof value.fullText === "string" &&
        value.fullText.length === value.length &&
        value.fullText.startsWith(value.preview) &&
        !value.fullText.includes("\0"))) &&
    count(value.start, editorLimits.documentChars) &&
    count(value.end, editorLimits.documentChars) &&
    value.start <= value.end &&
    count(value.expiresAt, Number.MAX_SAFE_INTEGER)
  )
}

export function decodeResult(method: Method, raw: unknown): unknown {
  if (editorMethod(method)) return decodeEditorResult(method, raw)
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok || !record(snap.value)) fail("PROTOCOL", "Invalid method result")
  const value = snap.value
  let valid = false
  switch (method) {
    case "bridge.info":
      valid =
        exact(value, ["version", "epoch", "instance", "context"]) &&
        value.version === VERSION &&
        identifier(value.epoch) &&
        typeof value.instance === "string" &&
        value.instance.length <= 128 &&
        oneOf(value.context, ["ui", "web", "native"])
      break
    case "bridge.capabilities":
      valid = exact(value, ["capabilities"]) && validCapabilities(value.capabilities)
      break
    case "workspace.get":
    case "workspace.set":
      valid = exact(value, ["name"]) && typeof value.name === "string" && value.name.length > 0 && value.name.length <= 80
      break
    case "page.read":
      return decodePage(value)
    case "page.observe":
      return decodeObservation(value)
    case "page.click":
    case "page.scroll":
    case "page.type":
    case "page.keypress":
    case "page.navigate":
      return decodeActionResult(value)
    case "page.wait":
      return decodeWaitResult(value)
    case "tabs.list":
      valid =
        exact(value, ["tabs", "truncated"]) &&
        typeof value.truncated === "boolean" &&
        Array.isArray(value.tabs) &&
        value.tabs.length <= browserTabsLimits.maxListedTabs &&
        value.tabs.every(
          (item) =>
            record(item) &&
            exact(item, ["tabId", "origin", "title", "active", "windowId"]) &&
            isBrowserTabId(item.tabId) &&
            editorOrigin(item.origin) &&
            typeof item.title === "string" &&
            item.title.length <= browserTabsLimits.maxTitleLength &&
            typeof item.active === "boolean" &&
            (item.windowId === undefined || isBrowserTabId(item.windowId)),
        )
      break
    case "tabs.focus":
    case "tabs.open":
      valid =
        exact(value, ["accepted", "tabId", "origin"]) &&
        value.accepted === true &&
        isBrowserTabId(value.tabId) &&
        editorOrigin(value.origin)
      break
    case "sites.list":
      valid =
        exact(value, ["staticOrigins", "dynamicOrigins"]) &&
        Array.isArray(value.staticOrigins) &&
        value.staticOrigins.length <= 64 &&
        value.staticOrigins.every(editorOrigin) &&
        Array.isArray(value.dynamicOrigins) &&
        value.dynamicOrigins.length <= browserTabsLimits.maxDynamicOrigins &&
        value.dynamicOrigins.every(isBrowserDynamicOrigin)
      break
    case "sites.allow":
      valid = exact(value, ["origin", "added"]) && isBrowserDynamicOrigin(value.origin) && typeof value.added === "boolean"
      break
    case "sites.revoke":
      valid = exact(value, ["origin", "removed"]) && isBrowserDynamicOrigin(value.origin) && typeof value.removed === "boolean"
      break
    case "control.state":
      valid =
        exact(value, ["paused", "activeSessions", "activeGrants", "pendingRequests", "lastActivity"]) &&
        typeof value.paused === "boolean" &&
        record(value.activeSessions) &&
        exact(value.activeSessions, ["web", "native", "ui"]) &&
        Number.isSafeInteger(value.activeSessions.web) &&
        Number(value.activeSessions.web) >= 0 &&
        Number.isSafeInteger(value.activeSessions.native) &&
        Number(value.activeSessions.native) >= 0 &&
        Number.isSafeInteger(value.activeSessions.ui) &&
        Number(value.activeSessions.ui) >= 0 &&
        Number.isSafeInteger(value.activeGrants) &&
        Number(value.activeGrants) >= 0 &&
        Number.isSafeInteger(value.pendingRequests) &&
        Number(value.pendingRequests) >= 0 &&
        (value.lastActivity === undefined ||
          (record(value.lastActivity) &&
            exact(value.lastActivity, ["method", "context", "outcome", "code", "at"]) &&
            typeof value.lastActivity.method === "string" &&
            value.lastActivity.method.length > 0 &&
            value.lastActivity.method.length <= 64 &&
            oneOf(value.lastActivity.context, ["ui", "web", "native"]) &&
            oneOf(value.lastActivity.outcome, ["ok", "error"]) &&
            (value.lastActivity.code === undefined ||
              isBridgeErrorCode(value.lastActivity.code) ||
              value.lastActivity.code === "UNKNOWN") &&
            Number.isSafeInteger(value.lastActivity.at) &&
            Number(value.lastActivity.at) >= 0))
      break
    case "control.pause":
      valid = exact(value, ["paused"]) && typeof value.paused === "boolean"
      break
    case "control.revokeAll":
      valid =
        exact(value, ["revokedGrants", "disconnectedSessions"]) &&
        Number.isSafeInteger(value.revokedGrants) &&
        Number(value.revokedGrants) >= 0 &&
        Number.isSafeInteger(value.disconnectedSessions) &&
        Number(value.disconnectedSessions) >= 0
      break
    case "access.request":
      valid = exact(value, ["id", "status"]) && identifier(value.id) && oneOf(value.status, ["pending", "granted"])
      break
    case "access.status":
      valid =
        exact(value, ["id", "status"]) &&
        identifier(value.id) &&
        oneOf(value.status, ["pending", "granted", "denied", "expired"])
      break
    case "editor.write.pending":
      valid =
        exact(value, ["writes"]) &&
        Array.isArray(value.writes) &&
        value.writes.length <= 8 &&
        value.writes.every(validEditorApproval)
      break
    case "editor.write.detail":
      valid =
        exact(value, ["id", "fullText"]) &&
        editorToken(value.id) &&
        typeof value.fullText === "string" &&
        value.fullText.length <= editorLimits.inputChars &&
        !value.fullText.includes("\0")
      break
    case "access.pending":
      valid =
        exact(value, ["requests"]) &&
        Array.isArray(value.requests) &&
        value.requests.length <= 20 &&
        value.requests.every(accessRecord)
      break
    case "access.grants":
      valid =
        exact(value, ["grants"]) && Array.isArray(value.grants) && value.grants.length <= 64 && value.grants.every(accessRecord)
      break
    case "editor.write.decide":
    case "access.decide":
    case "access.revoke":
      valid = exact(value, ["accepted"]) && typeof value.accepted === "boolean"
      break
  }
  if (!valid) fail("PROTOCOL", "Method result does not match its contract")
  return value
}
export function decodeSnapshot(name: Topic, raw: unknown): Json {
  if (name === "workspace") return decodeResult("workspace.get", raw) as Json
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok || !record(snap.value)) fail("PROTOCOL", "Invalid access snapshot")
  const value = snap.value
  if (exact(value, ["capabilities"]) && validCapabilities(value.capabilities)) return value as Json
  if (
    exact(value, ["pending", "grants", "grantRevision"]) &&
    Number.isSafeInteger(value.pending) &&
    Number(value.pending) >= 0 &&
    Number(value.pending) <= 20 &&
    Number.isSafeInteger(value.grants) &&
    Number(value.grants) >= 0 &&
    Number(value.grants) <= 64 &&
    (value.grantRevision === undefined || (Number.isSafeInteger(value.grantRevision) && Number(value.grantRevision) >= 0))
  )
    return value as Json
  fail("PROTOCOL", "Invalid access snapshot")
}

const nativeTextEncoder = new TextEncoder()
const nativeTextDecoder = new TextDecoder("utf-8", { fatal: true })

/**
 * Encode a bounded JSON bridge message using Chrome Native Messaging framing
 * (4-byte unsigned little-endian length prefix + UTF-8 JSON bytes).
 */
export function encodeNativeMessageFrame(message: unknown, maxBytes: number = browserNativeLimits.maxFrameBytes): Uint8Array {
  const cap = Math.min(Math.max(1, Math.trunc(maxBytes)), MAX_BYTES)
  const snap = snapshotBoundedJson(message)
  if (!snap.ok) fail("PAYLOAD_TOO_LARGE", "Native message exceeds bridge JSON limits")
  const payload = nativeTextEncoder.encode(JSON.stringify(snap.value))
  if (payload.byteLength === 0 || payload.byteLength > cap) fail("PAYLOAD_TOO_LARGE", "Native message exceeds frame byte limit")
  const frame = new Uint8Array(4 + payload.byteLength)
  new DataView(frame.buffer, frame.byteOffset, 4).setUint32(0, payload.byteLength, true)
  frame.set(payload, 4)
  return frame
}

export interface NativeMessageDecoderOptions {
  maxBytes?: number
  onError?: (error: BridgeError) => void
}

/**
 * Stateful streaming decoder for Chrome Native Messaging 4-byte LE framed JSON.
 * Handles arbitrary chunk boundaries and fails closed on oversize or malformed frames.
 */
export function createNativeMessageDecoder(onMessage: (value: unknown) => void, options: NativeMessageDecoderOptions = {}) {
  const maxBytes = Math.min(Math.max(1, Math.trunc(options.maxBytes ?? browserNativeLimits.maxFrameBytes)), MAX_BYTES)
  let buffer = new Uint8Array(0)
  let failed = false

  function abort(code: string, message: string) {
    failed = true
    buffer = new Uint8Array(0)
    const err = new BridgeError(code, message)
    if (options.onError) options.onError(err)
    else throw err
  }

  return {
    push(chunk: Uint8Array) {
      if (failed || chunk.byteLength === 0) return
      if (buffer.byteLength + chunk.byteLength > maxBytes + 4) {
        // Only reject immediately if we already exceed max frame + header when a single frame can't complete.
        // Check progressively by appending only up to a safe 2x window so back-to-back valid frames work.
        if (buffer.byteLength + chunk.byteLength > (maxBytes + 4) * 4) {
          abort("PAYLOAD_TOO_LARGE", "Native messaging receive buffer exceeded")
          return
        }
      }
      const combined = new Uint8Array(buffer.byteLength + chunk.byteLength)
      combined.set(buffer, 0)
      combined.set(chunk, buffer.byteLength)
      buffer = combined

      while (!failed && buffer.byteLength >= 4) {
        const length = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0, true)
        if (length === 0 || length > maxBytes) {
          abort("PAYLOAD_TOO_LARGE", "Native message frame length is out of bounds")
          return
        }
        if (buffer.byteLength < 4 + length) return
        const body = buffer.subarray(4, 4 + length)
        buffer = buffer.slice(4 + length)
        let parsed: unknown
        try {
          parsed = JSON.parse(nativeTextDecoder.decode(body))
        } catch {
          abort("PROTOCOL", "Native message frame is not valid UTF-8 JSON")
          return
        }
        if (!boundedJson(parsed)) {
          abort("PAYLOAD_TOO_LARGE", "Native message payload exceeds bridge limits")
          return
        }
        onMessage(parsed)
      }
    },
    reset() {
      failed = false
      buffer = new Uint8Array(0)
    },
  }
}
