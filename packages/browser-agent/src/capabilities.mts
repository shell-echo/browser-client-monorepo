import { editorCapabilities, editorOrigin } from "./editor.mts"

/**
 * Public capability names shared by Agent adapters and template runtimes.
 *
 * Keep this list deliberately small. A template may implement more local
 * features, but it must not advertise a capability until the runtime has
 * authorization, identity binding, limits, and tests for it.
 */
export const browserAgentCapabilities = Object.freeze([
  "workspace.read",
  "page.read",
  "page.observe",
  "page.click",
  "page.scroll",
  "page.type",
  "page.keypress",
  "page.navigate",
  "page.wait",
  "tabs.read",
  "tabs.control",
  ...editorCapabilities,
] as const)

export type BrowserAgentCapability = (typeof browserAgentCapabilities)[number]

export type BrowserAgentTransport = "chrome-port" | "native-messaging"

export interface BrowserAgentAuthorizationModels {
  readonly web: "document-scoped"
  readonly native: "host-capability-scoped"
  readonly ui: "extension-management"
}

export const browserAgentAuthorizationModels: BrowserAgentAuthorizationModels = Object.freeze({
  web: "document-scoped",
  native: "host-capability-scoped",
  ui: "extension-management",
})

export interface BrowserAgentDescriptor {
  apiVersion: 1
  capabilities: readonly BrowserAgentCapability[]
  transports: readonly BrowserAgentTransport[]
  /** Legacy v1 summary for external Web page connections. See `authorizationModels` for per-context semantics. */
  authorization: "document-scoped"
  /** Per-context authorization models (optional on the v1 interface for backward compatibility; always populated on `browserAgentDescriptor`). */
  authorizationModels?: BrowserAgentAuthorizationModels
}

export const browserAgentDescriptor: BrowserAgentDescriptor & {
  readonly authorizationModels: BrowserAgentAuthorizationModels
} = Object.freeze({
  apiVersion: 1,
  capabilities: browserAgentCapabilities,
  transports: Object.freeze(["chrome-port", "native-messaging"] as const),
  authorization: "document-scoped",
  authorizationModels: browserAgentAuthorizationModels,
})

/**
 * Canonical machine-readable error codes emitted by Browser Agent tool
 * adapters, protocol validators, page agents, and extension brokers.
 */
export const browserAgentErrorCodes = Object.freeze([
  "ACTION_FAILED",
  "ADAPTER_NOT_FOUND",
  "ADAPTER_VERSION_UNSUPPORTED",
  "BUSY",
  "CANCELLED",
  "CLOSED",
  "CONFIGURATION",
  "CONFIRMATION_REQUIRED",
  "DISCONNECTED",
  "DOCUMENT_CHANGED",
  "DUPLICATE",
  "EDITOR_NOT_READY",
  "EDITOR_RESULT_UNKNOWN",
  "EDITOR_WRITE_DECLINED",
  "ELEMENT_STALE",
  "EXPIRED",
  "FORBIDDEN",
  "INTERNAL",
  "INVALID_INPUT",
  "NOT_AUTHORIZED",
  "NOT_EDITABLE",
  "NO_TEXT_TARGET",
  "PAGE_CHANGED",
  "PAGE_UNAVAILABLE",
  "PAUSED",
  "PAYLOAD_TOO_LARGE",
  "PROTOCOL",
  "RATE_LIMITED",
  "REVISION_CONFLICT",
  "SELECTION_CONFLICT",
  "SENSITIVE_FIELD",
  "TAB_CHANGED",
  "TAB_NOT_ACTIVE",
  "TARGET_NOT_FOUND",
  "TIMEOUT",
  "UNAVAILABLE",
  "UNKNOWN_TOOL",
  "UNSUPPORTED",
] as const)

export type BrowserAgentErrorCode = (typeof browserAgentErrorCodes)[number]

const browserAgentErrorCodeSet = new Set<string>(browserAgentErrorCodes)

export const browserAgentErrorLimits = Object.freeze({
  maxMessageLength: 240,
})

const structuredErrorSnapshots = new WeakMap<object, { readonly code: string; readonly message: string }>()

/**
 * Shared base class for structured Browser Agent and Extension SDK errors.
 * Snapshots immutable `code` and `message` into a module-private WeakMap at
 * construction time so forged symbols, prototypes, or post-construction getter
 * overrides cannot spoof codes or leak untrusted messages.
 */
export class BrowserAgentError<Code extends string = string> extends Error {
  readonly code: Code

  constructor(code: Code, message: string) {
    const safeCode = (typeof code === "string" ? code : "UNKNOWN") as Code
    const safeMessage = typeof message === "string" ? message : ""
    super(safeMessage)
    this.name = "BrowserAgentError"
    this.code = safeCode
    structuredErrorSnapshots.set(this, Object.freeze({ code: safeCode, message: safeMessage }))
  }
}

/**
 * Read the immutable construction-time snapshot of a genuine `BrowserAgentError`
 * (including `BrowserAgentToolError` and `BridgeError`) using direct `WeakMap`
 * object-identity lookup without walking prototype chains or invoking Proxy traps.
 */
export function readBrowserAgentError(error: unknown): { readonly code: string; readonly message: string } | undefined {
  if (error === null || typeof error !== "object") return undefined
  return structuredErrorSnapshots.get(error)
}

export function isBrowserAgentErrorCode(value: unknown): value is BrowserAgentErrorCode {
  return typeof value === "string" && browserAgentErrorCodeSet.has(value)
}

function normalizeBoundedText(input: string, cap: number): string {
  const scanLimit = Math.min(input.length, Math.max(cap * 4, 2_048))
  let normalized = ""
  let lastWasSpace = true
  for (let i = 0; i < scanLimit;) {
    const unit = input.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : -1
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (i + 1 >= scanLimit) break
        normalized += input.slice(i, i + 2)
        lastWasSpace = false
        i += 2
      } else {
        // Drop lone high surrogate.
        i += 1
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      // Drop lone low surrogate.
      i += 1
    } else {
      const ch = input[i]!
      const isControlOrWhitespace =
        unit <= 0x20 || (unit >= 0x7f && unit <= 0x9f) || unit === 0x2028 || unit === 0x2029 || unit === 0xfeff || /\s/.test(ch)
      if (isControlOrWhitespace) {
        if (!lastWasSpace) {
          normalized += " "
          lastWasSpace = true
        }
      } else {
        normalized += ch
        lastWasSpace = false
      }
      i += 1
    }
    if (normalized.length > cap + 1) break
  }
  const trimmed = normalized.trim()
  if (!trimmed) return ""
  if (trimmed.length <= cap) return trimmed
  if (cap === 1) return "…"
  let end = cap - 1
  if (end > 0) {
    const lastUnit = trimmed.charCodeAt(end - 1)
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--
  }
  const head = end > 0 ? trimmed.slice(0, end).trimEnd() : ""
  return head ? `${head}…` : "…"
}

export function sanitizeBrowserAgentErrorMessage(
  message: unknown,
  maxLength: number = browserAgentErrorLimits.maxMessageLength,
  fallback: string = "Browser Agent tool failed",
): string {
  const cap =
    typeof maxLength === "number" && Number.isFinite(maxLength)
      ? Math.min(Math.max(1, Math.trunc(maxLength)), 1_024)
      : browserAgentErrorLimits.maxMessageLength
  const normalizedMessage = typeof message === "string" ? normalizeBoundedText(message, cap) : ""
  if (normalizedMessage) return normalizedMessage
  if (typeof fallback !== "string" || fallback.length === 0) return ""
  return normalizeBoundedText(fallback, cap) || normalizeBoundedText("Browser Agent tool failed", cap)
}

export interface SafeBrowserAgentErrorSummary {
  code: BrowserAgentErrorCode | "UNKNOWN"
  message: string
}

export function extractBrowserAgentError(
  error: unknown,
  fallbackCode: BrowserAgentErrorCode = "INTERNAL",
  fallbackMessage: string = "Extension request failed",
  maxLength: number = browserAgentErrorLimits.maxMessageLength,
): { readonly code: BrowserAgentErrorCode; readonly message: string } {
  const safeFallbackCode: BrowserAgentErrorCode = isBrowserAgentErrorCode(fallbackCode) ? fallbackCode : "INTERNAL"
  const safeFallbackMessage = sanitizeBrowserAgentErrorMessage(fallbackMessage, maxLength, "Browser Agent tool failed")
  const snapshot = readBrowserAgentError(error)
  if (snapshot && isBrowserAgentErrorCode(snapshot.code)) {
    if (snapshot.code === "INTERNAL") {
      return { code: "INTERNAL", message: safeFallbackMessage }
    }
    return {
      code: snapshot.code,
      message: sanitizeBrowserAgentErrorMessage(snapshot.message, maxLength, safeFallbackMessage),
    }
  }
  return {
    code: safeFallbackCode,
    message: safeFallbackMessage,
  }
}

export function formatSafeErrorSummary(
  error: unknown,
  maxLength: number = browserAgentErrorLimits.maxMessageLength,
): SafeBrowserAgentErrorSummary {
  const defaultMessage = sanitizeBrowserAgentErrorMessage("Browser Agent tool failed", maxLength)
  const snapshot = readBrowserAgentError(error)
  if (snapshot && isBrowserAgentErrorCode(snapshot.code)) {
    if (snapshot.code === "INTERNAL") {
      return { code: "INTERNAL", message: defaultMessage }
    }
    return {
      code: snapshot.code,
      message: sanitizeBrowserAgentErrorMessage(snapshot.message, maxLength, "Browser Agent tool failed"),
    }
  }
  return {
    code: "UNKNOWN",
    message: defaultMessage,
  }
}

export const browserActionLimits = Object.freeze({ clickCoordinate: 32_768, keyLength: 32, navigationUrlLength: 2_048 })

export const browserSnapshotLimits = Object.freeze({
  defaultMaxElements: 80,
  maxElements: 120,
  maxNameLength: 120,
  maxRoleLength: 32,
  maxRefLength: 16,
  maxSnapshotIdLength: 64,
  minWaitMs: 100,
  maxWaitMs: 5_000,
  defaultWaitMs: 2_000,
  maxWaitTextLength: 200,
})

export const browserTabsLimits = Object.freeze({
  maxListedTabs: 32,
  maxTitleLength: 160,
  maxDynamicOrigins: 32,
})

export interface BrowserTabSummary {
  tabId: number
  origin: string
  title: string
  active: boolean
  windowId?: number
}

export interface BrowserTabsListResult {
  tabs: BrowserTabSummary[]
  truncated: boolean
}

export interface BrowserTabFocusResult {
  accepted: true
  tabId: number
  origin: string
}

export interface BrowserTabOpenResult {
  accepted: true
  tabId: number
  origin: string
}

export interface BrowserSiteOriginsResult {
  staticOrigins: string[]
  dynamicOrigins: string[]
}

export interface BrowserSiteAllowResult {
  origin: string
  added: boolean
}

export interface BrowserSiteRevokeResult {
  origin: string
  removed: boolean
}

export const browserNativeLimits = Object.freeze({
  maxFrameBytes: 131_072,
  maxHostNameLength: 128,
})

export interface BrowserSessionActivity {
  method: string
  context: "ui" | "web" | "native"
  outcome: "ok" | "error"
  code?: string
  at: number
}

export interface BrowserControlState {
  paused: boolean
  activeSessions: { web: number; native: number; ui: number }
  activeGrants: number
  pendingRequests: number
  lastActivity?: BrowserSessionActivity
}

export interface BrowserControlPauseResult {
  paused: boolean
}

export interface BrowserControlRevokeAllResult {
  revokedGrants: number
  disconnectedSessions: number
}

export interface InteractiveElementBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface InteractiveElementSnapshot {
  ref: string
  role: string
  name: string
  bounds: InteractiveElementBounds
  disabled?: boolean
  checked?: boolean
  focused?: boolean
  requiresConfirmation?: boolean
}

export interface PageInteractiveSnapshot {
  snapshotId: string
  truncated: boolean
  suppressedCount: number
  elements: InteractiveElementSnapshot[]
}

export interface BrowserElementTarget {
  snapshotId: string
  ref: string
}

export type BrowserWaitRefState = "detached" | "enabled" | "disabled"

export type BrowserWaitCondition =
  | { kind: "text"; text: string; present?: boolean; timeoutMs?: number }
  | { kind: "ref"; snapshotId: string; ref: string; state: BrowserWaitRefState; timeoutMs?: number }

export interface BrowserWaitResult {
  matched: true
  elapsedMs: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasExactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

export function isBrowserNativeHostName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= browserNativeLimits.maxHostNameLength &&
    /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/.test(value)
  )
}

export function isBrowserTabId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
}

export function isBrowserDynamicOrigin(value: unknown): value is string {
  if (!editorOrigin(value)) return false
  try {
    const url = new URL(value)
    if (url.protocol === "https:") return true
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  } catch {
    return false
  }
}

export function browserOriginMatchPattern(origin: string): string {
  if (!isBrowserDynamicOrigin(origin)) throw new Error("Use a canonical HTTPS or localhost HTTP origin")
  const url = new URL(origin)
  return `${url.protocol}//${url.hostname}/*`
}

export function isBrowserClickCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= browserActionLimits.clickCoordinate
}

export function isBrowserElementRef(value: unknown): value is string {
  return typeof value === "string" && value.length <= browserSnapshotLimits.maxRefLength && /^e[1-9][0-9]{0,4}$/.test(value)
}

export function isBrowserSnapshotId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 8 &&
    value.length <= browserSnapshotLimits.maxSnapshotIdLength &&
    /^[A-Za-z0-9_-]+$/.test(value)
  )
}

export function isBrowserElementTarget(value: unknown): value is BrowserElementTarget {
  return (
    isPlainRecord(value) &&
    hasExactKeys(value, ["snapshotId", "ref"]) &&
    isBrowserSnapshotId(value.snapshotId) &&
    isBrowserElementRef(value.ref)
  )
}

export function isBrowserMaxElements(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= browserSnapshotLimits.maxElements
}

export function isBrowserWaitTimeoutMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= browserSnapshotLimits.minWaitMs &&
    value <= browserSnapshotLimits.maxWaitMs
  )
}

export function isBrowserWaitCondition(value: unknown): value is BrowserWaitCondition {
  if (!isPlainRecord(value) || typeof value.kind !== "string") return false
  if (value.timeoutMs !== undefined && !isBrowserWaitTimeoutMs(value.timeoutMs)) return false
  if (value.kind === "text") {
    return (
      hasExactKeys(value, ["kind", "text", "present", "timeoutMs"]) &&
      typeof value.text === "string" &&
      value.text.trim().length > 0 &&
      value.text.length <= browserSnapshotLimits.maxWaitTextLength &&
      !value.text.includes("\0") &&
      (value.present === undefined || typeof value.present === "boolean")
    )
  }
  if (value.kind === "ref") {
    return (
      hasExactKeys(value, ["kind", "snapshotId", "ref", "state", "timeoutMs"]) &&
      isBrowserSnapshotId(value.snapshotId) &&
      isBrowserElementRef(value.ref) &&
      (value.state === "detached" || value.state === "enabled" || value.state === "disabled")
    )
  }
  return false
}

export function isBrowserKey(value: unknown): value is string {
  return typeof value === "string" && value.length <= browserActionLimits.keyLength && /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(value)
}

function hasControlOrWhitespace(value: string): boolean {
  if (/\s/.test(value)) return true
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

export function isBrowserNavigationUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > browserActionLimits.navigationUrlLength || hasControlOrWhitespace(value))
    return false
  const authorityMatch = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/([^/?#]+)/.exec(value)
  if (!authorityMatch) return false
  const authority = authorityMatch[1]
  if (authority.includes("@") || authority.includes("\\")) return false
  // Reject bare ":" or explicit port 0 / leading-zero ports for consistency with schema and origin rules.
  const hostPort = authority.startsWith("[")
    ? authority.slice(authority.indexOf("]") + 1)
    : authority.slice(authority.indexOf(":"))
  if (hostPort.startsWith(":") && !/^:[1-9][0-9]{0,4}$/.test(hostPort)) return false
  try {
    const url = new URL(value)
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && url.port !== "0"
  } catch {
    return false
  }
}
