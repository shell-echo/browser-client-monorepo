import { browserSnapshotLimits } from "@browser-client/browser-agent"
import { createPageAgent } from "@browser-client/extension-sdk/agent"
import { createPagePrivacyPolicy } from "@browser-client/extension-sdk/page-policy"
import type { PageElementLike } from "@browser-client/extension-sdk/page-policy"
import { BridgeError, PORT_NAME } from "@browser-client/extension-sdk/protocol"
import type {
  AgentPageObservation,
  BrowserElementTarget,
  BrowserWaitCondition,
  BrowserWaitResult,
  PageAction,
  PageActionResult,
  PageInfo,
  PageObserveOptions,
} from "@browser-client/extension-sdk/protocol"
import { webOrigins } from "./bridge-policy.ts"
import { editorCommit, editorIdentity, isRegisteredEditorTarget } from "./lib/editor-adapters.ts"

const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [role="menuitem"], [role="link"], [role="option"], [contenteditable]:not([contenteditable="false"])'

function deepElementFromPoint(x: number, y: number): Element | null {
  let current = document.elementFromPoint(x, y)
  let depth = 0
  while (current?.shadowRoot && depth++ < 8) {
    const inner = current.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === current) break
    current = inner
  }
  return current
}

function deepActiveElement(): Element | null {
  let current = document.activeElement
  let depth = 0
  while (current?.shadowRoot?.activeElement && depth++ < 8) {
    const inner = current.shadowRoot.activeElement
    if (inner === current) break
    current = inner
  }
  return current
}

function isElementHidden(element: PageElementLike): boolean {
  if (!(element instanceof Element)) return false
  const style = window.getComputedStyle(element)
  return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse"
}

function isControlDisabled(element: Element): boolean {
  if ("disabled" in element && Boolean((element as HTMLButtonElement).disabled)) return true
  if (element.hasAttribute("disabled")) return true
  return element.getAttribute("aria-disabled")?.toLowerCase() === "true"
}

// ISOLATED world only. No window.postMessage/CustomEvent bridge into page scripts.
const scope = globalThis as typeof globalThis & { __browserClientPageAgent?: { connect(): void } }
if (!scope.__browserClientPageAgent) {
  const privacy = createPagePrivacyPolicy({
    // Registered editors require explicit editor.* grants rather than general page selection, screenshots, or waits.
    isSensitiveElement: (element) => element instanceof Element && isRegisteredEditorTarget(element),
  })
  let activeSnapshot: { id: string; refs: Map<string, WeakRef<Element>> } | null = null
  const pageInfo = (): PageInfo => ({
    title: document.title.slice(0, 512),
    url: `${location.origin}${location.pathname}`.slice(0, 2048),
    selection: privacy.readSafeSelection(document, window.getSelection()),
  })
  const sensitive = (element: Element | null) => privacy.isSensitiveElement(element)
  // The template intentionally runs only in the top frame. An iframe may host
  // a cross-origin payment/password control we cannot inspect, so suppress the
  // screenshot conservatively instead of trying to inspect another origin.
  const hasSensitiveFields = () => privacy.hasSensitiveContent(document)
  const requiresConfirmation = (element: Element) => privacy.requiresConfirmation(element)

  const resolveSnapshotTarget = (target: BrowserElementTarget): Element => {
    if (!activeSnapshot || activeSnapshot.id !== target.snapshotId)
      throw new BridgeError("ELEMENT_STALE", "Snapshot expired; call page.observe again")
    const element = activeSnapshot.refs.get(target.ref)?.deref()
    if (!(element instanceof Element) || !element.isConnected)
      throw new BridgeError("ELEMENT_STALE", "Target element is no longer in the document; call page.observe again")
    if (isElementHidden(element))
      throw new BridgeError("ELEMENT_STALE", "Target element is no longer visible; call page.observe again")
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0)
      throw new BridgeError("ELEMENT_STALE", "Target element is no longer visible; call page.observe again")
    if (isRegisteredEditorTarget(element))
      throw new BridgeError("CONFIRMATION_REQUIRED", "Use the editor write tools for this field")
    if (sensitive(element)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
    return element
  }

  const typeIntoElement = (active: HTMLElement, text: string, replace: boolean | undefined, confirm: boolean | undefined) => {
    if (isRegisteredEditorTarget(active))
      throw new BridgeError("CONFIRMATION_REQUIRED", "Use the editor write tools for this field")
    const editable = active.isContentEditable
    if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || editable))
      throw new BridgeError("NO_TEXT_TARGET", "Focus a text field before typing")
    if (sensitive(active)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
    if (requiresConfirmation(active) && confirm !== true)
      throw new BridgeError("CONFIRMATION_REQUIRED", "This action requires explicit confirmation")
    if (active instanceof HTMLInputElement && !["text", "search", "email", "url", "tel", "number"].includes(active.type))
      throw new BridgeError("NO_TEXT_TARGET", "The focused control does not accept text")
    if (isControlDisabled(active)) throw new BridgeError("ACTION_FAILED", "The text control is disabled")
    if (editable) {
      if (replace !== false) active.textContent = text
      else active.textContent = `${active.textContent ?? ""}${text}`
      active.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }))
    } else {
      const field = active as HTMLInputElement | HTMLTextAreaElement
      const supportsSelection = field instanceof HTMLTextAreaElement || ["text", "search", "url", "tel"].includes(field.type)
      if (supportsSelection) {
        const start = replace === false ? (field.selectionStart ?? field.value.length) : 0
        const end = replace === false ? (field.selectionEnd ?? field.value.length) : field.value.length
        field.setRangeText(text, start, end, "end")
      } else {
        field.value = replace === false ? `${field.value}${text}` : text
      }
      field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }))
      field.dispatchEvent(new Event("change", { bubbles: true }))
    }
  }

  const action = (value: PageAction): PageActionResult => {
    if (value.action === "click") {
      const target = "target" in value ? resolveSnapshotTarget(value.target) : deepElementFromPoint(value.x, value.y)
      if (!(target instanceof Element)) throw new BridgeError("TARGET_NOT_FOUND", "No page element is at those coordinates")
      const interactive = target.closest(INTERACTIVE_SELECTOR) ?? target
      if (isRegisteredEditorTarget(target) || isRegisteredEditorTarget(interactive))
        throw new BridgeError("CONFIRMATION_REQUIRED", "Use the editor write tools for this field")
      if (sensitive(target) || sensitive(interactive))
        throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
      if ((requiresConfirmation(target) || requiresConfirmation(interactive)) && value.confirm !== true)
        throw new BridgeError("CONFIRMATION_REQUIRED", "This action requires explicit confirmation")
      if (!(interactive instanceof HTMLElement)) throw new BridgeError("TARGET_NOT_FOUND", "The target is not interactive")
      if (isControlDisabled(interactive)) throw new BridgeError("ACTION_FAILED", "The target control is disabled")
      interactive.focus({ preventScroll: true })
      interactive.click()
      return { accepted: true, action: "click", ...("target" in value ? { ref: value.target.ref } : {}) }
    }
    if (value.action === "scroll") {
      window.scrollBy({ left: value.deltaX, top: value.deltaY, behavior: "instant" })
      return { accepted: true, action: "scroll", scrollX: window.scrollX, scrollY: window.scrollY }
    }
    if (value.action === "type") {
      if (value.target) {
        const resolved = resolveSnapshotTarget(value.target)
        if (requiresConfirmation(resolved) && value.confirm !== true)
          throw new BridgeError("CONFIRMATION_REQUIRED", "This action requires explicit confirmation")
        if (!(resolved instanceof HTMLElement))
          throw new BridgeError("NO_TEXT_TARGET", "The target control does not accept text")
        resolved.focus({ preventScroll: true })
        typeIntoElement(resolved, value.text, value.replace, value.confirm)
        return { accepted: true, action: "type", ref: value.target.ref }
      }
      const focused = deepActiveElement()
      const active = focused instanceof HTMLElement ? focused : null
      if (!active) throw new BridgeError("NO_TEXT_TARGET", "Focus a text field before typing")
      typeIntoElement(active, value.text, value.replace, value.confirm)
      return { accepted: true, action: "type" }
    }
    if (value.action === "keypress") {
      const active = deepActiveElement()
      if (isRegisteredEditorTarget(active))
        throw new BridgeError("CONFIRMATION_REQUIRED", "Use the editor write tools for this field")
      if (active && sensitive(active)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
      const formSubmitEnter =
        value.key === "Enter" &&
        active !== null &&
        (requiresConfirmation(active) || active.closest("form") !== null || active.hasAttribute("form"))
      const highImpactSpace = value.key === " " && active !== null && requiresConfirmation(active)
      if ((formSubmitEnter || highImpactSpace) && value.confirm !== true)
        throw new BridgeError("CONFIRMATION_REQUIRED", "Submitting this form requires explicit confirmation")
      const init = { key: value.key, code: value.key, bubbles: true, cancelable: true }
      active?.dispatchEvent(new KeyboardEvent("keydown", init))
      active?.dispatchEvent(new KeyboardEvent("keyup", init))
      return { accepted: true, action: "keypress" }
    }
    throw new BridgeError("UNSUPPORTED", "This action is handled by the extension worker")
  }

  const wait = (condition: BrowserWaitCondition, signal?: AbortSignal): Promise<BrowserWaitResult> => {
    const startedAt = Date.now()
    const timeoutMs = condition.timeoutMs ?? browserSnapshotLimits.defaultWaitMs
    const evaluate = (): boolean => {
      if (condition.kind === "text") {
        const match = privacy.evaluateVisibleNonSensitiveText(document, condition.text, {
          isHidden: isElementHidden,
          isExcluded: (element) => element instanceof Element && isRegisteredEditorTarget(element),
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
      const observer =
        typeof MutationObserver === "function" && document.documentElement ? new MutationObserver(() => check()) : undefined
      observer?.observe(document.documentElement, {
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

  const agent = createPageAgent({
    connect() {
      const port = chrome.runtime.connect({ name: PORT_NAME })
      port.onDisconnect.addListener(() => {
        try {
          void chrome.runtime.lastError
        } catch {
          /* Extension context was reloaded. */
        }
      })
      return port
    },
    editorIdentity,
    editorCommit,
    read: pageInfo,
    observe: (_signal?: AbortSignal, options?: PageObserveOptions): AgentPageObservation => {
      const viewport = {
        width: Math.max(1, Math.min(8192, window.innerWidth)),
        height: Math.max(1, Math.min(8192, window.innerHeight)),
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        devicePixelRatio: Math.max(0.1, Math.min(8, window.devicePixelRatio || 1)),
      }
      const observation: AgentPageObservation = {
        page: pageInfo(),
        viewport,
        sensitiveFields: hasSensitiveFields(),
      }
      if (options?.includeSnapshot === true) {
        const snapshotId = crypto.randomUUID().replace(/-/g, "").slice(0, 24)
        const { snapshot, refs } = privacy.collectInteractiveSnapshot<Element>(document, {
          snapshotId,
          maxElements: options.maxElements,
          viewport: { width: viewport.width, height: viewport.height },
          isHidden: isElementHidden,
          isExcluded: (element) => element instanceof Element && isRegisteredEditorTarget(element),
        })
        activeSnapshot = {
          id: snapshotId,
          refs: new Map([...refs.entries()].map(([ref, element]) => [ref, new WeakRef(element)])),
        }
        observation.snapshot = snapshot
      }
      return observation
    },
    action,
    wait,
  })
  scope.__browserClientPageAgent = { connect: agent.connect }
  if (webOrigins.includes(location.origin)) agent.connect()
  const show = (event: PageTransitionEvent) => {
    if (event.isTrusted && event.persisted && webOrigins.includes(location.origin)) agent.connect()
  }
  const hide = (event: PageTransitionEvent) => {
    if (!event.isTrusted) return
    activeSnapshot = null
    agent.suspend()
    if (!event.persisted) {
      agent.close()
      delete scope.__browserClientPageAgent
      window.removeEventListener("pagehide", hide)
      window.removeEventListener("pageshow", show)
    }
  }
  window.addEventListener("pagehide", hide)
  window.addEventListener("pageshow", show)
}
