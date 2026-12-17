export interface PageElementLike {
  tagName: string
  textContent: string | null
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  closest(selector: string): PageElementLike | null
  type?: string
  name?: string
  id?: string
  autocomplete?: string
}

export interface PageNodeLike {
  nodeType: number
  parentElement: PageElementLike | null
}

export interface PageDocumentLike {
  activeElement: PageElementLike | null
  querySelector(selector: string): PageElementLike | null
  querySelectorAll(selector: string): Iterable<PageElementLike>
}

export interface PageSelectionLike {
  anchorNode: PageNodeLike | null
  focusNode: PageNodeLike | null
  toString(): string
}

export interface PagePrivacyPolicyOptions {
  /** Extension-configured hook to classify custom or domain-specific sensitive elements. */
  isSensitiveElement?: (element: PageElementLike) => boolean
  /** Extension-configured hook to suppress screenshots on sensitive views. */
  isSensitiveDocument?: (document: PageDocumentLike) => boolean
  /** Extension-configured hook to classify custom or localized high-impact controls. */
  isHighImpactElement?: (element: PageElementLike) => boolean
  /** Additional pattern matched against control text, aria-label and name. */
  extraHighImpactPattern?: RegExp
}

const SENSITIVE_FIELD_SELECTOR = 'input, textarea, select, [role="textbox"], [contenteditable="true"]'
const SENSITIVE_MARKER_SELECTOR = "[data-browser-client-sensitive]"
const SENSITIVE_AUTOCOMPLETE = /\b(current-password|new-password|one-time-code|cc-[a-z-]+)\b/i
const SENSITIVE_METADATA = /password|passcode|secret|otp|token|card|cvv|cvc|security.?code|iban|ssn/i
const DEFAULT_HIGH_IMPACT = /\b(submit|send|purchase|buy|pay|delete|remove|transfer|publish|confirm)\b/i

function isElementLike(node: PageNodeLike | null): node is PageNodeLike & PageElementLike {
  return Boolean(node && node.nodeType === 1 && typeof (node as unknown as PageElementLike).closest === "function")
}

function elementOf(node: PageNodeLike | null): PageElementLike | null {
  if (!node) return null
  if (isElementLike(node)) return node
  return node.parentElement ?? null
}

function fieldMetadata(element: PageElementLike) {
  const name = element.name ?? element.getAttribute("name") ?? ""
  const id = element.id ?? element.getAttribute("id") ?? ""
  const autocomplete = element.autocomplete ?? element.getAttribute("autocomplete") ?? ""
  const ariaLabel = element.getAttribute("aria-label") ?? ""
  return { name, id, autocomplete, ariaLabel }
}

export function createPagePrivacyPolicy(options: PagePrivacyPolicyOptions = {}) {
  function isSensitiveElement(element: PageElementLike | null): boolean {
    if (!element) return false
    if (element.closest(SENSITIVE_MARKER_SELECTOR) !== null) return true
    if (options.isSensitiveElement?.(element)) return true
    const field = element.closest(SENSITIVE_FIELD_SELECTOR)
    if (!field) return false
    if (field !== element && options.isSensitiveElement?.(field)) return true
    const tag = field.tagName.toLowerCase()
    const type = (field.type ?? field.getAttribute("type") ?? "").toLowerCase()
    if (tag === "input" && type === "password") return true
    const { name, id, autocomplete, ariaLabel } = fieldMetadata(field)
    if (SENSITIVE_AUTOCOMPLETE.test(autocomplete)) return true
    if (SENSITIVE_METADATA.test(`${name} ${id} ${autocomplete} ${ariaLabel}`)) return true
    return false
  }

  function hasSensitiveContent(doc: PageDocumentLike): boolean {
    if (doc.querySelector("iframe") !== null) return true
    if (doc.querySelector(SENSITIVE_MARKER_SELECTOR) !== null) return true
    if (options.isSensitiveDocument?.(doc)) return true
    for (const element of doc.querySelectorAll(SENSITIVE_FIELD_SELECTOR)) {
      if (isSensitiveElement(element)) return true
    }
    return false
  }

  function readSafeSelection(doc: PageDocumentLike, selection: PageSelectionLike | null): string {
    if (isSensitiveElement(doc.activeElement)) return ""
    if (!selection) return ""
    if (isSensitiveElement(elementOf(selection.anchorNode)) || isSensitiveElement(elementOf(selection.focusNode))) return ""
    return selection.toString().slice(0, 4096)
  }

  function impactText(element: PageElementLike): string {
    return `${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""} ${element.getAttribute("name") ?? ""}`
      .trim()
      .toLowerCase()
  }

  function requiresConfirmation(element: PageElementLike | null): boolean {
    if (!element) return false
    const tag = element.tagName.toLowerCase()
    const type = (element.type ?? element.getAttribute("type") ?? "").toLowerCase()
    if (tag === "button" && element.closest("form") !== null) return true
    if (tag === "input" && type === "submit") return true
    if (element.hasAttribute("data-browser-client-high-impact")) return true
    const text = impactText(element)
    if (DEFAULT_HIGH_IMPACT.test(text)) return true
    if (options.extraHighImpactPattern?.test(text)) return true
    if (options.isHighImpactElement?.(element)) return true
    return false
  }

  return {
    isSensitiveElement,
    hasSensitiveContent,
    readSafeSelection,
    requiresConfirmation,
  }
}
