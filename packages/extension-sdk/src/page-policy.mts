export interface PageShadowRootLike {
  host?: PageElementLike | null
  querySelector(selector: string): PageElementLike | null
  querySelectorAll(selector: string): Iterable<PageElementLike>
}

export interface PageElementLike {
  tagName: string
  textContent: string | null
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  closest(selector: string): PageElementLike | null
  parentElement?: PageElementLike | null
  shadowRoot?: PageShadowRootLike | null
  getRootNode?(): unknown
  type?: string
  name?: string
  id?: string
  autocomplete?: string
  value?: string
  alt?: string
  title?: string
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
  /** Additional pattern matched against control text, aria-label, name, value, alt and title. Stateful g/y flags are stripped automatically. */
  extraHighImpactPattern?: RegExp
}

const SENSITIVE_FIELD_SELECTOR = 'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])'
const SENSITIVE_MARKER_SELECTOR = "[data-browser-client-sensitive]"
const HIGH_IMPACT_MARKER_SELECTOR = "[data-browser-client-high-impact]"
const SENSITIVE_AUTOCOMPLETE = /\b(current-password|new-password|one-time-code|cc-[a-z-]+)\b/i
const SENSITIVE_METADATA = /password|passcode|secret|otp|token|card|cvv|cvc|security.?code|iban|ssn/i
const DEFAULT_HIGH_IMPACT = /\b(submit|send|purchase|buy|pay|delete|remove|transfer|publish|confirm)\b/i
const MAX_SHADOW_DEPTH = 8
const MAX_SCANNED_ELEMENTS = 4096

function isElementLike(node: PageNodeLike | null): node is PageNodeLike & PageElementLike {
  return Boolean(node && node.nodeType === 1 && typeof (node as unknown as PageElementLike).closest === "function")
}

function elementOf(node: PageNodeLike | null): PageElementLike | null {
  if (!node) return null
  if (isElementLike(node)) return node
  return node.parentElement ?? null
}

function isFieldOrEditableElement(element: PageElementLike): boolean {
  const tag = element.tagName.toLowerCase()
  if (tag === "input" || tag === "textarea" || tag === "select") return true
  if (element.getAttribute("role")?.toLowerCase() === "textbox") return true
  const ce = element.getAttribute("contenteditable")
  if (ce !== null && ce.toLowerCase() !== "false") return true
  return Boolean(element.isContentEditable)
}

function isInteractiveControl(element: PageElementLike): boolean {
  const tag = element.tagName.toLowerCase()
  if (tag === "button" || tag === "a" || tag === "input") return true
  const role = element.getAttribute("role")?.toLowerCase()
  return role === "button" || role === "menuitem" || role === "link" || role === "option"
}

function parentOrHost(element: PageElementLike): PageElementLike | null {
  if (element.parentElement) return element.parentElement
  if (typeof element.getRootNode === "function") {
    const root = element.getRootNode()
    if (root && typeof root === "object" && "host" in root) {
      const host = (root as { host?: unknown }).host
      if (host && typeof host === "object" && "tagName" in host) return host as PageElementLike
    }
  }
  return null
}

function walkAncestors(element: PageElementLike): PageElementLike[] {
  const chain: PageElementLike[] = []
  const seen = new Set<PageElementLike>()
  let current: PageElementLike | null = element
  while (current && !seen.has(current) && chain.length < 64) {
    seen.add(current)
    chain.push(current)
    current = parentOrHost(current)
  }
  return chain
}

function fieldMetadata(element: PageElementLike) {
  const name = element.name ?? element.getAttribute("name") ?? ""
  const id = element.id ?? element.getAttribute("id") ?? ""
  const autocomplete = element.autocomplete ?? element.getAttribute("autocomplete") ?? ""
  const ariaLabel = element.getAttribute("aria-label") ?? ""
  const placeholder = element.getAttribute("placeholder") ?? ""
  return { name, id, autocomplete, ariaLabel, placeholder }
}

function hasSensitiveFieldMetadata(element: PageElementLike): boolean {
  const tag = element.tagName.toLowerCase()
  const type = (element.type ?? element.getAttribute("type") ?? "").toLowerCase()
  if (tag === "input" && type === "password") return true
  const { name, id, autocomplete, ariaLabel, placeholder } = fieldMetadata(element)
  if (SENSITIVE_AUTOCOMPLETE.test(autocomplete)) return true
  if (SENSITIVE_METADATA.test(`${name} ${id} ${autocomplete} ${ariaLabel} ${placeholder}`)) return true
  return false
}

function statelessPattern(pattern: RegExp | undefined): RegExp | undefined {
  if (!pattern) return undefined
  const flags = pattern.flags.replace(/[gy]/g, "")
  return new RegExp(pattern.source, flags)
}

function collectRoots(doc: PageDocumentLike): {
  roots: Array<PageDocumentLike | PageShadowRootLike>
  truncated: boolean
} {
  const roots: Array<PageDocumentLike | PageShadowRootLike> = [doc]
  const seen = new Set<PageDocumentLike | PageShadowRootLike>([doc])
  let scanned = 0
  let truncated = false
  const visit = (root: PageDocumentLike | PageShadowRootLike, depth: number) => {
    for (const element of root.querySelectorAll("*")) {
      if (++scanned > MAX_SCANNED_ELEMENTS) {
        truncated = true
        return
      }
      const shadow = element.shadowRoot
      if (shadow && !seen.has(shadow)) {
        if (depth >= MAX_SHADOW_DEPTH) {
          truncated = true
          return
        }
        seen.add(shadow)
        roots.push(shadow)
        visit(shadow, depth + 1)
        if (truncated) return
      }
    }
  }
  visit(doc, 0)
  return { roots, truncated }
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
    for (const ancestor of walkAncestors(element)) {
      if (ancestor === element) continue
      if (ancestor.hasAttribute("data-browser-client-sensitive") || ancestor.closest(SENSITIVE_MARKER_SELECTOR) !== null)
        return true
      if (options.isSensitiveElement?.(ancestor)) return true
      if (isFieldOrEditableElement(ancestor) && hasSensitiveFieldMetadata(ancestor)) return true
    }
    return false
  }

  function sensitiveElementsIn(doc: PageDocumentLike): { elements: PageElementLike[]; truncated: boolean } {
    const found: PageElementLike[] = []
    const seen = new Set<PageElementLike>()
    const add = (element: PageElementLike) => {
      if (!seen.has(element)) {
        seen.add(element)
        found.push(element)
      }
    }
    const { roots, truncated } = collectRoots(doc)
    for (const root of roots) {
      for (const element of root.querySelectorAll(SENSITIVE_MARKER_SELECTOR)) add(element)
      for (const element of root.querySelectorAll(SENSITIVE_FIELD_SELECTOR)) {
        if (isSensitiveElement(element)) add(element)
      }
      for (const element of root.querySelectorAll("*")) {
        if (options.isSensitiveElement?.(element)) add(element)
        else if (element.isContentEditable && hasSensitiveFieldMetadata(element)) add(element)
      }
    }
    return { elements: found, truncated }
  }

  function hasSensitiveContent(doc: PageDocumentLike): boolean {
    if (options.isSensitiveDocument?.(doc)) return true
    const { roots, truncated } = collectRoots(doc)
    if (truncated) return true
    for (const root of roots) {
      if (root.querySelector("iframe") !== null) return true
      if (root.querySelector(SENSITIVE_MARKER_SELECTOR) !== null) return true
      for (const element of root.querySelectorAll(SENSITIVE_FIELD_SELECTOR)) {
        if (isSensitiveElement(element)) return true
      }
      for (const element of root.querySelectorAll("*")) {
        if (options.isSensitiveElement?.(element)) return true
        if (element.isContentEditable && hasSensitiveFieldMetadata(element)) return true
      }
    }
    return false
  }

  function selectionIntersectsSensitive(doc: PageDocumentLike, selection: PageSelectionLike): boolean {
    if (options.isSensitiveDocument?.(doc)) return true
    const { elements: targets, truncated } = sensitiveElementsIn(doc)
    if (truncated) return true
    if (!targets.length) return false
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
    const value = element.value ?? element.getAttribute("value") ?? ""
    const alt = element.alt ?? element.getAttribute("alt") ?? ""
    const title = element.title ?? element.getAttribute("title") ?? ""
    return `${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""} ${element.getAttribute("name") ?? ""} ${value} ${alt} ${title}`
      .trim()
      .toLowerCase()
  }

  function controlRequiresConfirmation(element: PageElementLike): boolean {
    const tag = element.tagName.toLowerCase()
    const type = (element.type ?? element.getAttribute("type") ?? "").toLowerCase()
    if (tag === "button" && (element.closest("form") !== null || element.hasAttribute("form"))) return true
    if (tag === "input" && (type === "submit" || type === "image" || type === "file")) return true
    if (element.hasAttribute("data-browser-client-high-impact") || element.closest(HIGH_IMPACT_MARKER_SELECTOR) !== null)
      return true
    const text = impactText(element)
    if (DEFAULT_HIGH_IMPACT.test(text)) return true
    if (extraHighImpact?.test(text)) return true
    if (options.isHighImpactElement?.(element)) return true
    return false
  }

  function requiresConfirmation(element: PageElementLike | null): boolean {
    if (!element) return false
    if (controlRequiresConfirmation(element)) return true
    for (const ancestor of walkAncestors(element)) {
      if (ancestor === element) continue
      if (ancestor.hasAttribute("data-browser-client-high-impact") || ancestor.closest(HIGH_IMPACT_MARKER_SELECTOR) !== null)
        return true
      if (options.isHighImpactElement?.(ancestor)) return true
      if (isInteractiveControl(ancestor) && controlRequiresConfirmation(ancestor)) return true
    }
    return false
  }

  return {
    isSensitiveElement,
    hasSensitiveContent,
    readSafeSelection,
    requiresConfirmation,
  }
}
