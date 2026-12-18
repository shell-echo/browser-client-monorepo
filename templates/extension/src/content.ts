import { createPageAgent } from "@browser-client/extension-sdk/agent"
import { createPagePrivacyPolicy } from "@browser-client/extension-sdk/page-policy"
import { BridgeError, PORT_NAME } from "@browser-client/extension-sdk/protocol"
import type { PageAction, PageActionResult, PageInfo, PageObservation } from "@browser-client/extension-sdk/protocol"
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

// ISOLATED world only. No window.postMessage/CustomEvent bridge into page scripts.
const scope = globalThis as typeof globalThis & { __browserClientPageAgent?: { connect(): void } }
if (!scope.__browserClientPageAgent) {
  const privacy = createPagePrivacyPolicy()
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
  const action = (value: PageAction): PageActionResult => {
    if (value.action === "click") {
      const target = deepElementFromPoint(value.x, value.y)
      if (!(target instanceof Element)) throw new BridgeError("TARGET_NOT_FOUND", "No page element is at those coordinates")
      const interactive = target.closest(INTERACTIVE_SELECTOR) ?? target
      if (isRegisteredEditorTarget(target) || isRegisteredEditorTarget(interactive))
        throw new BridgeError("CONFIRMATION_REQUIRED", "Use the editor write tools for this field")
      if (sensitive(target) || sensitive(interactive))
        throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
      if ((requiresConfirmation(target) || requiresConfirmation(interactive)) && value.confirm !== true)
        throw new BridgeError("CONFIRMATION_REQUIRED", "This action requires explicit confirmation")
      if (!(interactive instanceof HTMLElement)) throw new BridgeError("TARGET_NOT_FOUND", "The target is not interactive")
      interactive.focus({ preventScroll: true })
      interactive.click()
      return { accepted: true, action: "click" }
    }
    if (value.action === "scroll") {
      window.scrollBy({ left: value.deltaX, top: value.deltaY, behavior: "instant" })
      return { accepted: true, action: "scroll", scrollX: window.scrollX, scrollY: window.scrollY }
    }
    if (value.action === "type") {
      const focused = deepActiveElement()
      const active = focused instanceof HTMLElement ? focused : null
      if (!active) throw new BridgeError("NO_TEXT_TARGET", "Focus a text field before typing")
      if (isRegisteredEditorTarget(active))
        throw new BridgeError("CONFIRMATION_REQUIRED", "Use the editor write tools for this field")
      const editable = active.isContentEditable
      if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || editable))
        throw new BridgeError("NO_TEXT_TARGET", "Focus a text field before typing")
      if (sensitive(active)) throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
      if (active instanceof HTMLInputElement && !["text", "search", "email", "url", "tel", "number"].includes(active.type))
        throw new BridgeError("NO_TEXT_TARGET", "The focused control does not accept text")
      if (editable) {
        if (value.replace !== false) active.textContent = value.text
        else active.textContent = `${active.textContent ?? ""}${value.text}`
        active.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value.text }))
      } else {
        const field = active as HTMLInputElement | HTMLTextAreaElement
        const supportsSelection = field instanceof HTMLTextAreaElement || ["text", "search", "url", "tel"].includes(field.type)
        if (supportsSelection) {
          const start = value.replace === false ? (field.selectionStart ?? field.value.length) : 0
          const end = value.replace === false ? (field.selectionEnd ?? field.value.length) : field.value.length
          field.setRangeText(value.text, start, end, "end")
        } else {
          field.value = value.replace === false ? `${field.value}${value.text}` : value.text
        }
        field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value.text }))
        field.dispatchEvent(new Event("change", { bubbles: true }))
      }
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
    observe: (): PageObservation => ({
      page: pageInfo(),
      viewport: {
        width: Math.max(1, Math.min(8192, window.innerWidth)),
        height: Math.max(1, Math.min(8192, window.innerHeight)),
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        devicePixelRatio: Math.max(0.1, Math.min(8, window.devicePixelRatio || 1)),
      },
      sensitiveFields: hasSensitiveFields(),
    }),
    action,
  })
  scope.__browserClientPageAgent = { connect: agent.connect }
  if (webOrigins.includes(location.origin)) agent.connect()
  const show = (event: PageTransitionEvent) => {
    if (event.isTrusted && event.persisted && webOrigins.includes(location.origin)) agent.connect()
  }
  const hide = (event: PageTransitionEvent) => {
    if (!event.isTrusted) return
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
