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
  isContentEditable?: boolean
}

export interface PageNodeLike {
  nodeType: number
  parentElement: PageElementLike | null
}

export interface PageRangeLike {
  intersectsNode?(node: never): boolean
}

export interface PageDocumentLike {
  activeElement: PageElementLike | null
  querySelector(selector: string): PageElementLike | null
  querySelectorAll(selector: string): Iterable<PageElementLike>
}

export interface PageSelectionLike {
  anchorNode: PageNodeLike | null
  focusNode: PageNodeLike | null
  rangeCount?: number
  getRangeAt?(index: number): PageRangeLike
  toString(): string
}

export interface PagePrivacyPolicyOptions {
  /** Extension-configured hook to classify custom or domain-specific sensitive elements. */
  isSensitiveElement?: (element: PageElementLike) => boolean
  /** Extension-configured hook to suppress screenshots on sensitive views. */
  isSensitiveDocument?: (document: PageDocumentLike) => boolean
  /** Extension-configured hook to classify custom or localized high-impact controls. */
  isHighImpactElement?: (element: PageElementLike) => boolean
  /** Additional pattern matched against control text, aria-label and name. Stateful g/y flags are stripped automatically. */
  extraHighImpactPattern?: RegExp
}

const SENSITIVE_FIELD_SELECTOR = 'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])'
const SENSITIVE_MARKER_SELECTOR = "[data-browser-client-sensitive]"
const HIGH_IMPACT_MARKER_SELECTOR = "[data-browser-client-high-impact]"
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

function hasSensitiveFieldMetadata(element: PageElementLike): boolean {
  const tag = element.tagName.toLowerCase()
  const type = (element.type ?? element.getAttribute("type") ?? "").toLowerCase()
  if (tag === "input" && type === "password") return true
  const { name, id, autocomplete, ariaLabel } = fieldMetadata(element)
  if (SENSITIVE_AUTOCOMPLETE.test(autocomplete)) return true
  if (SENSITIVE_METADATA.test(`${name} ${id} ${autocomplete} ${ariaLabel}`)) return true
  return false
}

function statelessPattern(pattern: RegExp | undefined): RegExp | undefined {
  if (!pattern) return undefined
  const flags = pattern.flags.replace(/[gy]/g, "")
  return new RegExp(pattern.source, flags)
}

export function createPagePrivacyPolicy(options: PagePrivacyPolicyOptions = {}) {
  const extraHighImpact = statelessPattern(options.extraHighImpactPattern)

  function isSensitiveElement(element: PageElementLike | null): boolean {
    if (!element) return false
    if (element.closest(SENSITIVE_MARKER_SELECTOR) !== null) return true
    if (options.isSensitiveElement?.(element)) return true
    const hostField = element.closest(SENSITIVE_FIELD_SELECTOR)
    if (hostField) {
      if (hostField !== element && options.isSensitiveElement?.(hostField)) return true
      if (hasSensitiveFieldMetadata(hostField)) return true
    }
    if (element.isContentEditable && element !== hostField && hasSensitiveFieldMetadata(element)) return true
    return false
  }

  function sensitiveElementsIn(doc: PageDocumentLike): PageElementLike[] {
    const found: PageElementLike[] = []
    const add = (element: PageElementLike) => {
      if (!found.includes(element)) found.push(element)
    }
    for (const element of doc.querySelectorAll(SENSITIVE_MARKER_SELECTOR)) add(element)
    for (const element of doc.querySelectorAll(SENSITIVE_FIELD_SELECTOR)) {
      if (isSensitiveElement(element)) add(element)
    }
    if (options.isSensitiveElement) {
      for (const element of doc.querySelectorAll("*")) {
        if (options.isSensitiveElement(element)) add(element)
      }
    }
    return found
  }

  function hasSensitiveContent(doc: PageDocumentLike): boolean {
    if (doc.querySelector("iframe") !== null) return true
    if (doc.querySelector(SENSITIVE_MARKER_SELECTOR) !== null) return true
    if (options.isSensitiveDocument?.(doc)) return true
    for (const element of doc.querySelectorAll(SENSITIVE_FIELD_SELECTOR)) {
      if (isSensitiveElement(element)) return true
    }
    if (options.isSensitiveElement) {
      for (const element of doc.querySelectorAll("*")) {
        if (options.isSensitiveElement(element)) return true
      }
    }
    return false
  }

  function selectionIntersectsSensitive(doc: PageDocumentLike, selection: PageSelectionLike): boolean {
    const targets = sensitiveElementsIn(doc)
    if (!targets.length) return Boolean(options.isSensitiveDocument?.(doc))
    const count = selection.rangeCount
    if (typeof count !== "number" || typeof selection.getRangeAt !== "function") {
      // Cannot inspect intermediate nodes safely when sensitive elements exist in the document; fail closed.
      return true
    }
    for (let index = 0; index < count; index++) {
      let range: PageRangeLike
      try {
        range = selection.getRangeAt(index)
      } catch {
        return true
      }
      if (typeof range.intersectsNode !== "function") return true
      for (const target of targets) {
        try {
          if (range.intersectsNode(target as never)) return true
        } catch {
          return true
        }
      }
    }
    return false
  }

  function readSafeSelection(doc: PageDocumentLike, selection: PageSelectionLike | null): string {
    if (isSensitiveElement(doc.activeElement)) return ""
    if (!selection) return ""
    if (isSensitiveElement(elementOf(selection.anchorNode)) || isSensitiveElement(elementOf(selection.focusNode))) return ""
    if (selectionIntersectsSensitive(doc, selection)) return ""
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
    if (element.hasAttribute("data-browser-client-high-impact") || element.closest(HIGH_IMPACT_MARKER_SELECTOR) !== null)
      return true
    const text = impactText(element)
    if (DEFAULT_HIGH_IMPACT.test(text)) return true
    if (extraHighImpact?.test(text)) return true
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
