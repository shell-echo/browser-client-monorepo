import { browserSnapshotLimits, type EditorWriteResult } from "@browser-client/browser-agent"
import { createPageAgent } from "./agent.mts"
import { createPagePrivacyPolicy } from "./page-policy.mts"
import type { PageElementLike, PagePrivacyPolicyOptions } from "./page-policy.mts"
import { BridgeError } from "./protocol.mts"
import type {
  AgentPageObservation,
  BrowserElementTarget,
  BrowserWaitCondition,
  BrowserWaitResult,
  EditorCommitOperation,
  EditorIdentity,
  PageAction,
  PageActionResult,
  PageInfo,
  PageObserveOptions,
  Port,
} from "./protocol.mts"

const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [role="menuitem"], [role="link"], [role="option"], [contenteditable]:not([contenteditable="false"])'

interface DomGlobalScope {
  document: Document
  window: Window
  location: Location
  Element?: typeof Element
  HTMLElement?: typeof HTMLElement
  HTMLInputElement?: typeof HTMLInputElement
  HTMLTextAreaElement?: typeof HTMLTextAreaElement
  InputEvent: typeof InputEvent
  KeyboardEvent: typeof KeyboardEvent
  MutationObserver?: typeof MutationObserver
}

function domScope(): DomGlobalScope {
  return globalThis as unknown as DomGlobalScope
}

function isDomElement(value: unknown): value is Element {
  const Ctor = domScope().Element
  return typeof Ctor === "function" && value instanceof Ctor
}

function isDomHtmlElement(value: unknown): value is HTMLElement {
  const Ctor = domScope().HTMLElement
  return typeof Ctor === "function" && value instanceof Ctor
}

function isDomInput(value: unknown): value is HTMLInputElement {
  const Ctor = domScope().HTMLInputElement
  return typeof Ctor === "function" && value instanceof Ctor
}

function isDomTextArea(value: unknown): value is HTMLTextAreaElement {
  const Ctor = domScope().HTMLTextAreaElement
  return typeof Ctor === "function" && value instanceof Ctor
}

export interface DomPageHandlersOptions {
  /** Additional privacy & high-impact confirmation policy overrides. */
  policyOptions?: PagePrivacyPolicyOptions
  /**
   * Optional predicate marking DOM elements managed by a controlled editor or
   * other protected surface that must be excluded from general page reads,
   * screenshots, interactive snapshots, text waits, and generic actions.
   */
  isProtectedTarget?: (element: unknown) => boolean
  /** Error message returned with `CONFIRMATION_REQUIRED` when a generic action targets a protected element. */
  protectedTargetMessage?: string
}

export interface DomPageHandlers {
  read(): PageInfo
  observe(signal?: AbortSignal, options?: PageObserveOptions): AgentPageObservation
  action(value: PageAction): PageActionResult
  wait(condition: BrowserWaitCondition, signal?: AbortSignal): Promise<BrowserWaitResult>
  /** Clears the active snapshot WeakRef map (for example on pagehide or custom teardown). */
  resetSnapshot(): void
}

export interface MountDomPageAgentOptions extends DomPageHandlersOptions {
  /** Creates a native extension Port to the Service Worker broker. */
  connect(): Port
  /** Exact origins (`location.origin`) on which the agent connects immediately and reconnects on trusted BFCache pageshow. */
  autoConnectOrigins?: readonly string[]
  /** Optional isolated editor identity callback wired into `createPageAgent`. */
  editorIdentity?: () => EditorIdentity | null
  /** Optional isolated editor commit callback wired into `createPageAgent`. */
  editorCommit?: (operation: EditorCommitOperation) => EditorWriteResult
  /** Global singleton slot name on `globalThis` preventing duplicate content-script mounts. Defaults to `"__browserClientPageAgent"`. */
  globalKey?: string
}

export interface MountedDomPageAgent {
  connect(): void
  suspend(): void
  close(): void
}

function deepElementFromPoint(x: number, y: number): Element | null {
  let current = domScope().document.elementFromPoint(x, y)
  let depth = 0
  while (current?.shadowRoot && depth++ < 8) {
    const inner = current.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === current) break
    current = inner
  }
  return current
}

function deepActiveElement(): Element | null {
  let current = domScope().document.activeElement
  let depth = 0
  while (current?.shadowRoot?.activeElement && depth++ < 8) {
    const inner = current.shadowRoot.activeElement
    if (inner === current) break
    current = inner
  }
  return current
}

function isElementHidden(element: PageElementLike): boolean {
  if (!isDomElement(element)) return false
  const style = domScope().window.getComputedStyle(element)
  return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse"
}

function isControlDisabled(element: Element): boolean {
  if ("disabled" in element && Boolean((element as HTMLButtonElement).disabled)) return true
  if (element.hasAttribute("disabled")) return true
  return element.getAttribute("aria-disabled")?.toLowerCase() === "true"
}

/**
 * Creates reusable, privacy-enforcing isolated-world DOM handlers (`read`,
 * `observe`, `action`, `wait`) backed by `@browser-client/extension-sdk/page-policy`.
 * Intended to run in a browser content script (ISOLATED world).
 */
export function createDomPageHandlers(options: DomPageHandlersOptions = {}): DomPageHandlers {
  const isProtected = (element: unknown): boolean => isDomElement(element) && Boolean(options.isProtectedTarget?.(element))
  const protectedMessage = options.protectedTargetMessage ?? "Use the editor write tools for this field"

  const privacy = createPagePrivacyPolicy({
    ...options.policyOptions,
    isSensitiveElement: (element) => Boolean(options.policyOptions?.isSensitiveElement?.(element)) || isProtected(element),
  })

  let activeSnapshot: { id: string; refs: Map<string, WeakRef<Element>> } | null = null

  const read = (): PageInfo => {
    const env = domScope()
    return {
      title: env.document.title.slice(0, 512),
      url: `${env.location.origin}${env.location.pathname}`.slice(0, 2048),
      selection: privacy.readSafeSelection(env.document, env.window.getSelection()),
    }
  }
  const sensitive = (element: Element | null) => privacy.isSensitiveElement(element)
  const hasSensitiveFields = () => privacy.hasSensitiveContent(domScope().document)
  const requiresConfirmation = (element: Element) => privacy.requiresConfirmation(element)

  const resolveSnapshotTarget = (target: BrowserElementTarget): Element => {
    if (!activeSnapshot || activeSnapshot.id !== target.snapshotId)
      throw new BridgeError("ELEMENT_STALE", "Snapshot expired; call page.observe again")
    const element = activeSnapshot.refs.get(target.ref)?.deref()
    if (!isDomElement(element) || !element.isConnected)
      throw new BridgeError("ELEMENT_STALE", "Target element is no longer in the document; call page.observe again")
    if (isElementHidden(element))
      throw new BridgeError("ELEMENT_STALE", "Target element is no longer visible; call page.observe again")
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0)
      throw new BridgeError("ELEMENT_STALE", "Target element is no longer visible; call page.observe again")
    if (isProtected(element)) throw new BridgeError("CONFIRMATION_REQUIRED", protectedMessage)
    if (sensitive(element)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
    return element
  }

  const typeIntoElement = (active: HTMLElement, text: string, replace: boolean | undefined, confirm: boolean | undefined) => {
    const env = domScope()
    if (isProtected(active)) throw new BridgeError("CONFIRMATION_REQUIRED", protectedMessage)
    const editable = active.isContentEditable
    if (!(isDomInput(active) || isDomTextArea(active) || editable))
      throw new BridgeError("NO_TEXT_TARGET", "Focus a text field before typing")
    if (sensitive(active)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
    if (requiresConfirmation(active) && confirm !== true)
      throw new BridgeError("CONFIRMATION_REQUIRED", "This action requires explicit confirmation")
    if (isDomInput(active) && !["text", "search", "email", "url", "tel", "number"].includes(active.type))
      throw new BridgeError("NO_TEXT_TARGET", "The focused control does not accept text")
    if (isControlDisabled(active)) throw new BridgeError("ACTION_FAILED", "The text control is disabled")
    if (editable) {
      if (replace !== false) active.textContent = text
      else active.textContent = `${active.textContent ?? ""}${text}`
      active.dispatchEvent(new env.InputEvent("input", { bubbles: true, inputType: "insertText", data: text }))
    } else {
      const field = active as HTMLInputElement | HTMLTextAreaElement
      const supportsSelection = isDomTextArea(field) || ["text", "search", "url", "tel"].includes(field.type)
      if (supportsSelection) {
        const start = replace === false ? (field.selectionStart ?? field.value.length) : 0
        const end = replace === false ? (field.selectionEnd ?? field.value.length) : field.value.length
        field.setRangeText(text, start, end, "end")
      } else {
        field.value = replace === false ? `${field.value}${text}` : text
      }
      field.dispatchEvent(new env.InputEvent("input", { bubbles: true, inputType: "insertText", data: text }))
      field.dispatchEvent(new Event("change", { bubbles: true }))
    }
  }

  const action = (value: PageAction): PageActionResult => {
    const env = domScope()
    if (value.action === "click") {
      const target = "target" in value ? resolveSnapshotTarget(value.target) : deepElementFromPoint(value.x, value.y)
      if (!isDomElement(target)) throw new BridgeError("TARGET_NOT_FOUND", "No page element is at those coordinates")
      const interactive = target.closest(INTERACTIVE_SELECTOR) ?? target
      if (isProtected(target) || isProtected(interactive)) throw new BridgeError("CONFIRMATION_REQUIRED", protectedMessage)
      if (sensitive(target) || sensitive(interactive))
        throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
      if ((requiresConfirmation(target) || requiresConfirmation(interactive)) && value.confirm !== true)
        throw new BridgeError("CONFIRMATION_REQUIRED", "This action requires explicit confirmation")
      if (!isDomHtmlElement(interactive)) throw new BridgeError("TARGET_NOT_FOUND", "The target is not interactive")
      if (isControlDisabled(interactive)) throw new BridgeError("ACTION_FAILED", "The target control is disabled")
      interactive.focus({ preventScroll: true })
      interactive.click()
      return { accepted: true, action: "click", ...("target" in value ? { ref: value.target.ref } : {}) }
    }
    if (value.action === "scroll") {
      env.window.scrollBy({ left: value.deltaX, top: value.deltaY, behavior: "instant" })
      return { accepted: true, action: "scroll", scrollX: env.window.scrollX, scrollY: env.window.scrollY }
    }
    if (value.action === "type") {
      if (value.target) {
        const resolved = resolveSnapshotTarget(value.target)
        if (requiresConfirmation(resolved) && value.confirm !== true)
          throw new BridgeError("CONFIRMATION_REQUIRED", "This action requires explicit confirmation")
        if (!isDomHtmlElement(resolved)) throw new BridgeError("NO_TEXT_TARGET", "The target control does not accept text")
        resolved.focus({ preventScroll: true })
        typeIntoElement(resolved, value.text, value.replace, value.confirm)
        return { accepted: true, action: "type", ref: value.target.ref }
      }
      const focused = deepActiveElement()
      const active = isDomHtmlElement(focused) ? focused : null
      if (!active) throw new BridgeError("NO_TEXT_TARGET", "Focus a text field before typing")
      typeIntoElement(active, value.text, value.replace, value.confirm)
      return { accepted: true, action: "type" }
    }
    if (value.action === "keypress") {
      const active = deepActiveElement()
      if (isProtected(active)) throw new BridgeError("CONFIRMATION_REQUIRED", protectedMessage)
      if (active && sensitive(active)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
      const formSubmitEnter =
        value.key === "Enter" &&
        active !== null &&
        (requiresConfirmation(active) || active.closest("form") !== null || active.hasAttribute("form"))
      const highImpactSpace = value.key === " " && active !== null && requiresConfirmation(active)
      if ((formSubmitEnter || highImpactSpace) && value.confirm !== true)
        throw new BridgeError("CONFIRMATION_REQUIRED", "Submitting this form requires explicit confirmation")
      const init = { key: value.key, code: value.key, bubbles: true, cancelable: true }
      active?.dispatchEvent(new env.KeyboardEvent("keydown", init))
      active?.dispatchEvent(new env.KeyboardEvent("keyup", init))
      return { accepted: true, action: "keypress" }
    }
    throw new BridgeError("UNSUPPORTED", "This action is handled by the extension worker")
  }

  const wait = (condition: BrowserWaitCondition, signal?: AbortSignal): Promise<BrowserWaitResult> => {
    const env = domScope()
    const startedAt = Date.now()
    const timeoutMs = condition.timeoutMs ?? browserSnapshotLimits.defaultWaitMs
    const evaluate = (): boolean => {
      if (condition.kind === "text") {
        const match = privacy.evaluateVisibleNonSensitiveText(env.document, condition.text, {
          isHidden: isElementHidden,
          isExcluded: (element) => isProtected(element),
        })
        if (match === "indeterminate") return false
        return condition.present === false ? match === "not-found" : match === "found"
      }
      if (!activeSnapshot || activeSnapshot.id !== condition.snapshotId)
        throw new BridgeError("ELEMENT_STALE", "Snapshot expired; call page.observe again")
      const element = activeSnapshot.refs.get(condition.ref)?.deref()
      if (condition.state === "detached") return !element || !element.isConnected || isElementHidden(element)
      if (!element || !element.isConnected)
        throw new BridgeError("ELEMENT_STALE", "Target element detached before reaching the expected state")
      if (sensitive(element)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be observed")
      const disabled = isControlDisabled(element)
      return condition.state === "disabled" ? disabled : !disabled
    }
    if (signal?.aborted) return Promise.reject(new BridgeError("CANCELLED", "Wait cancelled"))
    try {
      if (evaluate()) return Promise.resolve({ matched: true, elapsedMs: 0 })
    } catch (reason) {
      return Promise.reject(reason)
    }
    return new Promise<BrowserWaitResult>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timeout)
        clearInterval(interval)
        observer?.disconnect()
        signal?.removeEventListener("abort", onAbort)
      }
      const finish = (value?: BrowserWaitResult, reason?: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        if (reason !== undefined) reject(reason)
        else resolve(value!)
      }
      const check = () => {
        try {
          if (evaluate()) finish({ matched: true, elapsedMs: Math.max(0, Date.now() - startedAt) })
        } catch (reason) {
          finish(undefined, reason)
        }
      }
      const onAbort = () => finish(undefined, new BridgeError("CANCELLED", "Wait cancelled"))
      signal?.addEventListener("abort", onAbort, { once: true })
      const ObserverCtor = env.MutationObserver
      const observer =
        typeof ObserverCtor === "function" && env.document.documentElement ? new ObserverCtor(() => check()) : undefined
      observer?.observe(env.document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["disabled", "aria-disabled", "hidden", "aria-hidden", "style", "class"],
      })
      const interval = setInterval(check, 50)
      const timeout = setTimeout(
        () => finish(undefined, new BridgeError("TIMEOUT", "Wait condition was not met before timeout")),
        timeoutMs,
      )
    })
  }

  const observe = (_signal?: AbortSignal, observeOptions?: PageObserveOptions): AgentPageObservation => {
    const env = domScope()
    const viewport = {
      width: Math.max(1, Math.min(8192, env.window.innerWidth)),
      height: Math.max(1, Math.min(8192, env.window.innerHeight)),
      scrollX: env.window.scrollX,
      scrollY: env.window.scrollY,
      devicePixelRatio: Math.max(0.1, Math.min(8, env.window.devicePixelRatio || 1)),
    }
    const observation: AgentPageObservation = {
      page: read(),
      viewport,
      sensitiveFields: hasSensitiveFields(),
    }
    if (observeOptions?.includeSnapshot === true) {
      const snapshotId = crypto.randomUUID().replace(/-/g, "").slice(0, 24)
      const { snapshot, refs } = privacy.collectInteractiveSnapshot<Element>(env.document, {
        snapshotId,
        maxElements: observeOptions.maxElements,
        viewport: { width: viewport.width, height: viewport.height },
        isHidden: isElementHidden,
        isExcluded: (element) => isProtected(element),
      })
      activeSnapshot = {
        id: snapshotId,
        refs: new Map([...refs.entries()].map(([ref, element]) => [ref, new WeakRef(element)])),
      }
      observation.snapshot = snapshot
    }
    return observation
  }

  return {
    read,
    observe,
    action,
    wait,
    resetSnapshot() {
      activeSnapshot = null
    },
  }
}

/**
 * Mounts a singleton ISOLATED-world DOM page agent with trusted `pagehide` and
 * `pageshow` (BFCache) lifecycle management. Never uses `window.postMessage` or
 * `CustomEvent` bridges into page scripts.
 */
export function mountDomPageAgent(options: MountDomPageAgentOptions): MountedDomPageAgent {
  const globalKey = options.globalKey ?? "__browserClientPageAgent"
  const scope = globalThis as Record<string, unknown>
  const existing = scope[globalKey] as MountedDomPageAgent | undefined
  if (existing) return existing

  const env = domScope()
  const handlers = createDomPageHandlers(options)
  const autoConnect = new Set(options.autoConnectOrigins ?? [])
  const agent = createPageAgent({
    connect: options.connect,
    editorIdentity: options.editorIdentity,
    editorCommit: options.editorCommit,
    read: handlers.read,
    observe: handlers.observe,
    action: handlers.action,
    wait: handlers.wait,
  })

  const teardown = () => {
    handlers.resetSnapshot()
    agent.close()
    if (scope[globalKey] === handle) delete scope[globalKey]
    env.window.removeEventListener("pagehide", hide)
    env.window.removeEventListener("pageshow", show)
  }

  const show = (event: PageTransitionEvent) => {
    if (event.isTrusted && event.persisted && autoConnect.has(env.location.origin)) agent.connect()
  }
  const hide = (event: PageTransitionEvent) => {
    if (!event.isTrusted) return
    handlers.resetSnapshot()
    agent.suspend()
    if (!event.persisted) teardown()
  }

  const handle: MountedDomPageAgent = {
    connect: agent.connect,
    suspend() {
      handlers.resetSnapshot()
      agent.suspend()
    },
    close: teardown,
  }

  scope[globalKey] = handle
  if (autoConnect.has(env.location.origin)) agent.connect()
  env.window.addEventListener("pagehide", hide)
  env.window.addEventListener("pageshow", show)
  return handle
}
