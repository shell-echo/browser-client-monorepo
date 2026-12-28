import { browserSnapshotLimits } from "@browser-client/browser-agent"
import type { InteractiveElementSnapshot, PageInteractiveSnapshot } from "@browser-client/browser-agent"

export interface PageShadowRootLike {
  host?: PageElementLike | null
  activeElement?: PageElementLike | null
  childNodes?: Iterable<PageNodeLike>
  getElementById?(id: string): PageElementLike | null
  querySelector(selector: string): PageElementLike | null
  querySelectorAll(selector: string): Iterable<PageElementLike>
}

export interface PageElementRectLike {
  left: number
  top: number
  width: number
  height: number
  right?: number
  bottom?: number
}

export interface PageElementLike {
  tagName: string
  textContent: string | null
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  closest(selector: string): PageElementLike | null
  parentElement?: PageElementLike | null
  children?: Iterable<PageElementLike>
  childNodes?: Iterable<PageNodeLike>
  shadowRoot?: PageShadowRootLike | null
  getRootNode?(): unknown
  getBoundingClientRect?(): PageElementRectLike
  type?: string
  name?: string
  id?: string
  autocomplete?: string
  placeholder?: string
  value?: string
  alt?: string
  title?: string
  disabled?: boolean
  checked?: boolean
  isContentEditable?: boolean
}

export interface PageNodeLike {
  nodeType: number
  parentElement: PageElementLike | null
  nodeValue?: string | null
  textContent?: string | null
}

export interface PageRangeLike {
  intersectsNode?(node: never): boolean
}

export interface PageDocumentLike {
  activeElement: PageElementLike | null
  body?: PageElementLike | null
  documentElement?: PageElementLike | null
  getElementById?(id: string): PageElementLike | null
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

export type VisibleTextMatchResult = "found" | "not-found" | "indeterminate"

export interface PagePrivacyPolicyOptions {
  /** Extension-configured hook to classify custom or domain-specific sensitive elements. */
  isSensitiveElement?: (element: PageElementLike) => boolean
  /** Extension-configured hook to suppress screenshots on sensitive views. */
  isSensitiveDocument?: (document: PageDocumentLike) => boolean
  /** Extension-configured hook to classify custom or localized high-impact controls. */
  isHighImpactElement?: (element: PageElementLike) => boolean
  /** Additional pattern matched against control text, aria-label, name, value, alt and title. Stateful g/y flags are stripped automatically. */
  extraHighImpactPattern?: RegExp
  /** Maximum elements scanned per privacy pass before failing closed (1..100000, default 20000). */
  maxScannedElements?: number
}

const SENSITIVE_FIELD_SELECTOR = 'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])'
const SNAPSHOT_INTERACTIVE_SELECTOR =
  'button, a[href], input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [role="menuitem"], [role="tab"], [role="option"], [contenteditable]:not([contenteditable="false"])'
const SENSITIVE_MARKER_SELECTOR = "[data-browser-client-sensitive]"
const HIGH_IMPACT_MARKER_SELECTOR = "[data-browser-client-high-impact]"
const SENSITIVE_AUTOCOMPLETE = /\b(current-password|new-password|one-time-code|cc-[a-z-]+)\b/i
const SENSITIVE_METADATA = /password|passcode|secret|otp|token|card|cvv|cvc|security.?code|iban|ssn/i
const DEFAULT_HIGH_IMPACT = /\b(submit|send|purchase|buy|pay|delete|remove|transfer|publish|confirm)\b/i
const MAX_SHADOW_DEPTH = 8
const DEFAULT_MAX_SCANNED_ELEMENTS = 20_000
const MAX_CONFIGURABLE_SCANNED_ELEMENTS = 100_000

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

function collectRoots(
  doc: PageDocumentLike,
  maxScannedElements: number,
): {
  roots: Array<PageDocumentLike | PageShadowRootLike>
  rootElements: Map<PageDocumentLike | PageShadowRootLike, PageElementLike[]>
  parentRoots: Map<PageShadowRootLike, PageDocumentLike | PageShadowRootLike>
  rootHosts: Map<PageShadowRootLike, PageElementLike>
  truncated: boolean
} {
  const roots: Array<PageDocumentLike | PageShadowRootLike> = [doc]
  const rootElements = new Map<PageDocumentLike | PageShadowRootLike, PageElementLike[]>()
  const parentRoots = new Map<PageShadowRootLike, PageDocumentLike | PageShadowRootLike>()
  const rootHosts = new Map<PageShadowRootLike, PageElementLike>()
  const seen = new Set<PageDocumentLike | PageShadowRootLike>([doc])
  let scanned = 0
  let truncated = false
  const visit = (root: PageDocumentLike | PageShadowRootLike, depth: number) => {
    const collected: PageElementLike[] = []
    rootElements.set(root, collected)
    for (const element of root.querySelectorAll("*")) {
      if (++scanned > maxScannedElements) {
        truncated = true
        return
      }
      collected.push(element)
      const shadow = element.shadowRoot
      if (shadow && !seen.has(shadow)) {
        if (depth >= MAX_SHADOW_DEPTH) {
          truncated = true
          return
        }
        seen.add(shadow)
        parentRoots.set(shadow, root)
        rootHosts.set(shadow, element)
        roots.push(shadow)
        visit(shadow, depth + 1)
        if (truncated) return
      }
    }
  }
  visit(doc, 0)
  return { roots, rootElements, parentRoots, rootHosts, truncated }
}

export function createPagePrivacyPolicy(options: PagePrivacyPolicyOptions = {}) {
  const extraHighImpact = statelessPattern(options.extraHighImpactPattern)
  const maxScannedElements =
    typeof options.maxScannedElements === "number" && Number.isFinite(options.maxScannedElements)
      ? Math.min(MAX_CONFIGURABLE_SCANNED_ELEMENTS, Math.max(1, Math.trunc(options.maxScannedElements)))
      : DEFAULT_MAX_SCANNED_ELEMENTS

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

  function sensitiveInRoot(
    root: PageDocumentLike | PageShadowRootLike,
    elements: readonly PageElementLike[],
    add: (element: PageElementLike) => void,
  ): boolean {
    let hit = false
    const mark = (element: PageElementLike) => {
      hit = true
      add(element)
    }
    for (const element of root.querySelectorAll(SENSITIVE_MARKER_SELECTOR)) mark(element)
    for (const element of root.querySelectorAll(SENSITIVE_FIELD_SELECTOR)) {
      if (isSensitiveElement(element)) mark(element)
    }
    for (const element of elements) {
      if (options.isSensitiveElement?.(element)) mark(element)
      else if (element.isContentEditable && hasSensitiveFieldMetadata(element)) mark(element)
    }
    return hit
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
    const { roots, rootElements, truncated } = collectRoots(doc, maxScannedElements)
    for (const root of roots) sensitiveInRoot(root, rootElements.get(root) ?? [], add)
    return { elements: found, truncated }
  }

  function taintedElementsIn(doc: PageDocumentLike): {
    roots: Array<PageDocumentLike | PageShadowRootLike>
    rootElements: Map<PageDocumentLike | PageShadowRootLike, PageElementLike[]>
    parentRoots: Map<PageShadowRootLike, PageDocumentLike | PageShadowRootLike>
    rootHosts: Map<PageShadowRootLike, PageElementLike>
    tainted: Set<PageElementLike>
    truncated: boolean
  } {
    const { roots, rootElements, parentRoots, rootHosts, truncated } = collectRoots(doc, maxScannedElements)
    const tainted = new Set<PageElementLike>()
    const markAncestors = (element: PageElementLike) => {
      for (const ancestor of walkAncestors(element)) tainted.add(ancestor)
    }
    for (const root of roots) {
      if (!sensitiveInRoot(root, rootElements.get(root) ?? [], markAncestors)) continue
      // Propagate taint across shadow hosts even when fake/detached nodes omit getRootNode().
      let cursor: PageDocumentLike | PageShadowRootLike | undefined = root
      while (cursor && (rootHosts.has(cursor as PageShadowRootLike) || "host" in cursor)) {
        const host = rootHosts.get(cursor as PageShadowRootLike) ?? (cursor as PageShadowRootLike).host
        if (host) markAncestors(host)
        cursor = parentRoots.get(cursor as PageShadowRootLike)
      }
    }
    return { roots, rootElements, parentRoots, rootHosts, tainted, truncated }
  }

  function hasSensitiveContent(doc: PageDocumentLike): boolean {
    if (options.isSensitiveDocument?.(doc)) return true
    const { roots, rootElements, truncated } = collectRoots(doc, maxScannedElements)
    if (truncated) return true
    for (const root of roots) {
      if (root.querySelector("iframe") !== null) return true
      if (root.querySelector(SENSITIVE_MARKER_SELECTOR) !== null) return true
      for (const element of root.querySelectorAll(SENSITIVE_FIELD_SELECTOR)) {
        if (isSensitiveElement(element)) return true
      }
      for (const element of rootElements.get(root) ?? []) {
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

  function deepActiveElement(doc: PageDocumentLike): PageElementLike | null {
    let current = doc.activeElement
    let depth = 0
    while (current?.shadowRoot?.activeElement && depth++ < MAX_SHADOW_DEPTH) {
      const inner = current.shadowRoot.activeElement
      if (inner === current) break
      current = inner
    }
    return current
  }

  function normalizeText(value: string | null | undefined, maxLength = browserSnapshotLimits.maxNameLength): string {
    return (value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength)
  }

  function inferRole(element: PageElementLike): string {
    const explicit = element.getAttribute("role")?.trim().toLowerCase()
    if (explicit) return explicit.slice(0, browserSnapshotLimits.maxRoleLength)
    const tag = element.tagName.toLowerCase()
    if (tag === "a") return "link"
    if (tag === "button") return "button"
    if (tag === "textarea") return "textbox"
    if (tag === "select") return "combobox"
    if (tag === "input") {
      const type = (element.type ?? element.getAttribute("type") ?? "text").toLowerCase()
      if (type === "checkbox") return "checkbox"
      if (type === "radio") return "radio"
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return "button"
      if (type === "file") return "button"
      return "textbox"
    }
    if (element.isContentEditable || element.getAttribute("contenteditable") !== null) return "textbox"
    return tag.slice(0, browserSnapshotLimits.maxRoleLength)
  }

  function accessibleName(
    element: PageElementLike,
    root: PageDocumentLike | PageShadowRootLike,
    tainted: ReadonlySet<PageElementLike>,
  ): string {
    const ariaLabel = normalizeText(element.getAttribute("aria-label"))
    if (ariaLabel) return ariaLabel
    const labelledBy = element.getAttribute("aria-labelledby")?.trim()
    if (labelledBy && typeof root.getElementById === "function") {
      const parts: string[] = []
      for (const id of labelledBy.split(/\s+/).slice(0, 6)) {
        const refEl = root.getElementById(id)
        if (refEl && !tainted.has(refEl) && !isSensitiveElement(refEl)) {
          const text = normalizeText(refEl.textContent)
          if (text) parts.push(text)
        }
      }
      const joined = normalizeText(parts.join(" "))
      if (joined) return joined
    }
    const id = element.id ?? element.getAttribute("id") ?? ""
    if (id && /^[A-Za-z0-9_-]{1,80}$/.test(id)) {
      const label = root.querySelector(`label[for="${id}"]`)
      if (label && !tainted.has(label) && !isSensitiveElement(label)) {
        const text = normalizeText(label.textContent)
        if (text) return text
      }
    }
    const wrappingLabel = element.closest("label")
    if (wrappingLabel && !tainted.has(wrappingLabel) && !isSensitiveElement(wrappingLabel)) {
      const text = normalizeText(wrappingLabel.textContent)
      if (text) return text
    }
    const tag = element.tagName.toLowerCase()
    if (tag === "input") {
      const type = (element.type ?? element.getAttribute("type") ?? "text").toLowerCase()
      if (type === "submit" || type === "button" || type === "reset") {
        const buttonValue = normalizeText(element.value ?? element.getAttribute("value"))
        if (buttonValue) return buttonValue
      }
      const alt = normalizeText(element.alt ?? element.getAttribute("alt"))
      if (alt) return alt
      const placeholder = normalizeText(element.placeholder ?? element.getAttribute("placeholder"))
      if (placeholder) return placeholder
      const title = normalizeText(element.title ?? element.getAttribute("title"))
      if (title) return title
      return normalizeText(element.name ?? element.getAttribute("name"))
    }
    if (tag === "textarea" || tag === "select") {
      const placeholder = normalizeText(element.placeholder ?? element.getAttribute("placeholder"))
      if (placeholder) return placeholder
      const title = normalizeText(element.title ?? element.getAttribute("title"))
      if (title) return title
      return normalizeText(element.name ?? element.getAttribute("name"))
    }
    const text = normalizeText(element.textContent)
    if (text) return text
    return normalizeText(element.title ?? element.getAttribute("title") ?? element.alt ?? element.getAttribute("alt"))
  }

  function isElementDisabled(element: PageElementLike): boolean {
    if (element.disabled === true) return true
    if (element.hasAttribute("disabled")) return true
    return element.getAttribute("aria-disabled")?.toLowerCase() === "true"
  }

  function isElementChecked(element: PageElementLike): boolean | undefined {
    const tag = element.tagName.toLowerCase()
    const type = (element.type ?? element.getAttribute("type") ?? "").toLowerCase()
    if (tag === "input" && (type === "checkbox" || type === "radio")) return Boolean(element.checked)
    const ariaChecked = element.getAttribute("aria-checked")?.toLowerCase()
    if (ariaChecked === "true") return true
    if (ariaChecked === "false") return false
    return undefined
  }

  function collectInteractiveSnapshot<E extends PageElementLike = PageElementLike>(
    doc: PageDocumentLike,
    config: {
      snapshotId: string
      maxElements?: number
      viewport?: { width: number; height: number }
      isHidden?: (element: PageElementLike) => boolean
      isExcluded?: (element: PageElementLike) => boolean
    },
  ): { snapshot: PageInteractiveSnapshot; refs: Map<string, E> } {
    const limit = Math.min(
      browserSnapshotLimits.maxElements,
      Math.max(1, config.maxElements ?? browserSnapshotLimits.defaultMaxElements),
    )
    const refs = new Map<string, E>()
    if (options.isSensitiveDocument?.(doc)) {
      return {
        snapshot: { snapshotId: config.snapshotId, truncated: false, suppressedCount: 1, elements: [] },
        refs,
      }
    }
    const { roots, tainted, truncated: rootsTruncated } = taintedElementsIn(doc)
    if (rootsTruncated) {
      return {
        snapshot: { snapshotId: config.snapshotId, truncated: true, suppressedCount: 1, elements: [] },
        refs,
      }
    }
    const seen = new Set<PageElementLike>()
    const elements: InteractiveElementSnapshot[] = []
    let suppressedCount = 0
    let truncated = false
    const focusedElement = deepActiveElement(doc)

    outer: for (const root of roots) {
      for (const element of root.querySelectorAll(SNAPSHOT_INTERACTIVE_SELECTOR)) {
        if (seen.has(element)) continue
        seen.add(element)
        if (config.isExcluded?.(element)) continue
        if (tainted.has(element) || isSensitiveElement(element)) {
          suppressedCount++
          continue
        }
        if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden")?.toLowerCase() === "true") continue
        if (config.isHidden?.(element)) continue
        let bounds = { x: 0, y: 0, width: 0, height: 0 }
        if (typeof element.getBoundingClientRect === "function") {
          const rect = element.getBoundingClientRect()
          const right = rect.right ?? rect.left + rect.width
          const bottom = rect.bottom ?? rect.top + rect.height
          if (rect.width <= 0 || rect.height <= 0) continue
          if (
            config.viewport &&
            (right <= 0 || bottom <= 0 || rect.left >= config.viewport.width || rect.top >= config.viewport.height)
          )
            continue
          bounds = {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          }
        }
        if (elements.length >= limit) {
          truncated = true
          break outer
        }
        const ref = `e${elements.length + 1}`
        const disabled = isElementDisabled(element)
        const checked = isElementChecked(element)
        const focused = focusedElement === element
        const needsConfirm = requiresConfirmation(element)
        const item: InteractiveElementSnapshot = {
          ref,
          role: inferRole(element),
          name: accessibleName(element, root, tainted),
          bounds,
          ...(disabled ? { disabled: true } : {}),
          ...(checked !== undefined ? { checked } : {}),
          ...(focused ? { focused: true } : {}),
          ...(needsConfirm ? { requiresConfirmation: true } : {}),
        }
        elements.push(item)
        refs.set(ref, element as E)
      }
    }

    return {
      snapshot: { snapshotId: config.snapshotId, truncated, suppressedCount, elements },
      refs,
    }
  }

  function evaluateVisibleNonSensitiveText(
    doc: PageDocumentLike,
    needle: string,
    config: {
      isHidden?: (element: PageElementLike) => boolean
      isExcluded?: (element: PageElementLike) => boolean
    } = {},
  ): VisibleTextMatchResult {
    const target = needle.trim()
    if (!target) return "not-found"
    if (options.isSensitiveDocument?.(doc)) return "indeterminate"
    const { roots, rootElements, parentRoots, rootHosts, tainted, truncated } = taintedElementsIn(doc)
    if (truncated) return "indeterminate"

    const isNonVisibleTag = (tag: string) =>
      tag === "script" || tag === "style" || tag === "noscript" || tag === "template" || tag === "head"

    // When walking childNodes we descend through non-sensitive layout ancestors (like <body>)
    // and skip only genuinely non-visible, hidden, sensitive, or excluded subtrees.
    const isSkippedSubtree = (element: PageElementLike): boolean => {
      const tag = element.tagName.toLowerCase()
      if (isNonVisibleTag(tag)) return true
      if (isSensitiveElement(element) || config.isExcluded?.(element)) return true
      if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden")?.toLowerCase() === "true") return true
      if (config.isHidden?.(element)) return true
      return false
    }

    const isShadowRootSkipped = (root: PageDocumentLike | PageShadowRootLike): boolean => {
      let current: PageDocumentLike | PageShadowRootLike | undefined = root
      const seenRoots = new Set<PageDocumentLike | PageShadowRootLike>()
      while (current && !seenRoots.has(current)) {
        seenRoots.add(current)
        const host = rootHosts.get(current as PageShadowRootLike) ?? (current as PageShadowRootLike).host
        if (!host) break
        for (const ancestor of walkAncestors(host)) {
          if (isSkippedSubtree(ancestor)) return true
        }
        current = parentRoots.get(current as PageShadowRootLike)
      }
      return false
    }

    const isSkippedFlatElement = (element: PageElementLike): boolean => tainted.has(element) || isSkippedSubtree(element)

    const collectVisibleTextFromNodes = (nodes: Iterable<PageNodeLike>): { text: string; truncated: boolean } => {
      const chunks: string[] = []
      const stack: PageNodeLike[] = [...nodes].reverse()
      let visited = 0
      let budgetExhausted = false
      while (stack.length > 0) {
        if (++visited > maxScannedElements * 2) {
          budgetExhausted = true
          break
        }
        const node = stack.pop()!
        if (node.nodeType === 3) {
          const text = node.nodeValue ?? node.textContent ?? ""
          if (text) chunks.push(text)
          continue
        }
        if (node.nodeType === 1) {
          const element = node as unknown as PageElementLike
          if (isSkippedSubtree(element)) continue
          if (element.childNodes) {
            const children = [...element.childNodes]
            for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
          }
        }
      }
      return { text: chunks.join(""), truncated: budgetExhausted }
    }

    let anyTruncated = false
    for (const root of roots) {
      if (isShadowRootSkipped(root)) continue
      // Real DOM and rich node trees expose childNodes, letting us read only visible Text nodes
      // without leaking <script>, <style>, hidden, sensitive, or excluded descendant text.
      const docRoot = root as PageDocumentLike
      const shadowRoot = root as PageShadowRootLike
      const entryElement = docRoot.body ?? docRoot.documentElement
      if (entryElement?.childNodes) {
        if (!isSkippedSubtree(entryElement)) {
          const collected = collectVisibleTextFromNodes(entryElement.childNodes)
          if (collected.text.includes(target) || collected.text.replace(/\s+/g, " ").includes(target)) return "found"
          if (collected.truncated) anyTruncated = true
        }
        continue
      }
      if (shadowRoot.childNodes) {
        const collected = collectVisibleTextFromNodes(shadowRoot.childNodes)
        if (collected.text.includes(target) || collected.text.replace(/\s+/g, " ").includes(target)) return "found"
        if (collected.truncated) anyTruncated = true
        continue
      }

      // Fallback for minimal mock documents that omit childNodes: inspect only non-container leaf
      // elements so aggregate parent textContent cannot leak excluded/script descendants.
      const elements = rootElements.get(root) ?? []
      const excludedAncestors = new Set<PageElementLike>()
      const hasElementChildren = new Set<PageElementLike>()
      for (const element of elements) {
        if (element.parentElement) hasElementChildren.add(element.parentElement)
        if (element.children && !element.children[Symbol.iterator]().next().done) {
          hasElementChildren.add(element)
        }
        if (isSkippedFlatElement(element)) {
          for (const ancestor of walkAncestors(element)) excludedAncestors.add(ancestor)
        }
      }
      for (const element of elements) {
        if (isSkippedFlatElement(element) || excludedAncestors.has(element) || hasElementChildren.has(element)) continue
        const tag = element.tagName.toLowerCase()
        if ((tag === "body" || tag === "html") && elements.length > 1) continue
        const text = element.textContent
        if (text && text.includes(target)) return "found"
      }
    }
    return anyTruncated ? "indeterminate" : "not-found"
  }

  function hasVisibleNonSensitiveText(
    doc: PageDocumentLike,
    needle: string,
    config: {
      isHidden?: (element: PageElementLike) => boolean
      isExcluded?: (element: PageElementLike) => boolean
    } = {},
  ): boolean {
    return evaluateVisibleNonSensitiveText(doc, needle, config) === "found"
  }

  return {
    isSensitiveElement,
    hasSensitiveContent,
    readSafeSelection,
    requiresConfirmation,
    collectInteractiveSnapshot,
    evaluateVisibleNonSensitiveText,
    hasVisibleNonSensitiveText,
  }
}
