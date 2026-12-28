export const editorCapabilities = Object.freeze([
  "editor.state.read",
  "editor.selection.read",
  "editor.content.read",
  "editor.content.insert",
  "editor.content.replace",
] as const)

export type EditorCapability = (typeof editorCapabilities)[number]

export interface EditorAdapterDescriptor {
  id: string
  version: number
  origins: readonly string[]
  capabilities: readonly EditorCapability[]
  maxInputChars: number
  maxOutputChars: number
}

export type EditorJsonSchema = Readonly<{
  type: "object" | "array" | "string" | "number" | "boolean" | "null"
  properties?: Readonly<Record<string, EditorJsonSchema>>
  required?: readonly string[]
  items?: EditorJsonSchema
  additionalProperties?: boolean
  maxProperties?: number
  maxItems?: number
  maxLength?: number
}>

/**
 * Creates a reusable single-pass `EditorJsonSchema` snapshotter whose internal caches (`seenSchemas`,
 * `seenProps`, `seenRequired`) span multiple schema roots (for example `inputSchema` and `outputSchema`
 * during adapter registration). Reuses deeply frozen snapshots for shared sub-schemas, `properties` maps,
 * and `required` arrays (and memoizes repeated `(properties, required)` pair checks) without re-reading
 * prototypes or getters, while enforcing the 0..8 nesting depth cap on every path.
 */
export function createEditorJsonSchemaSnapshotter(): (value: unknown, initialDepth?: number) => EditorJsonSchema | null {
  const seenSchemas = new Map<
    object,
    { state: "visiting" } | { state: "done"; value: EditorJsonSchema; maxSubtreeDepth: number }
  >()
  const seenProps = new Map<
    object,
    { state: "visiting" } | { state: "done"; value: Record<string, EditorJsonSchema>; maxChildDepth: number; hasKeys: boolean }
  >()
  const seenRequired = new Map<object, { value: readonly string[]; checkedProps: WeakSet<object> }>()
  const optionalCount = (count: unknown) =>
    count === undefined || (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)

  const visitRequired = (rawReq: unknown, propsOut: Record<string, EditorJsonSchema> | undefined): readonly string[] | null => {
    if (!rawReq || typeof rawReq !== "object") return null
    const cached = seenRequired.get(rawReq)
    if (cached) {
      if (cached.value.length === 0) return cached.value
      if (!propsOut) return null
      if (cached.checkedProps.has(propsOut)) return cached.value
      for (const key of cached.value) {
        if (!Object.hasOwn(propsOut, key)) return null
      }
      cached.checkedProps.add(propsOut)
      return cached.value
    }
    if (!Array.isArray(rawReq) || Object.prototype.hasOwnProperty.call(rawReq, "toJSON")) return null
    const len = rawReq.length
    if (!Number.isSafeInteger(len) || len < 0) return null
    // Validate every index descriptor BEFORE invoking any getter so getters cannot backfill sparse holes.
    const descs: PropertyDescriptor[] = []
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(rawReq, String(i))
      if (!desc || !desc.enumerable) return null
      descs.push(desc)
    }
    const reqSet = new Set<string>()
    for (let i = 0; i < len; i++) {
      const desc = descs[i]
      const key = desc.get ? Reflect.apply(desc.get, rawReq, []) : desc.value
      if (typeof key !== "string") return null
      reqSet.add(key)
    }
    const frozenReq = Object.freeze([...reqSet])
    const checkedProps = new WeakSet<object>()
    seenRequired.set(rawReq, { value: frozenReq, checkedProps })
    if (frozenReq.length > 0) {
      if (!propsOut) return null
      for (const key of frozenReq) {
        if (!Object.hasOwn(propsOut, key)) return null
      }
      checkedProps.add(propsOut)
    }
    return frozenReq
  }

  const visitProps = (
    rawProps: unknown,
    depth: number,
  ): { value: Record<string, EditorJsonSchema>; maxChildDepth: number; hasKeys: boolean } | null => {
    if (!rawProps || typeof rawProps !== "object") return null
    const prior = seenProps.get(rawProps)
    if (prior) {
      if (prior.state === "visiting") return null
      if (prior.hasKeys && depth + 1 + prior.maxChildDepth > 8) return null
      return { value: prior.value, maxChildDepth: prior.maxChildDepth, hasKeys: prior.hasKeys }
    }
    if (Object.getPrototypeOf(rawProps) !== Object.prototype) return null
    seenProps.set(rawProps, { state: "visiting" })
    try {
      const ownKeys = Reflect.ownKeys(rawProps)
      const entries: Array<[string, PropertyDescriptor]> = []
      for (const ownKey of ownKeys) {
        if (typeof ownKey !== "string") continue
        const desc = Object.getOwnPropertyDescriptor(rawProps, ownKey)
        if (!desc) continue
        if (!desc.enumerable) {
          if (ownKey === "toJSON") return null
          continue
        }
        entries.push([ownKey, desc])
      }
      const propsOut: Record<string, EditorJsonSchema> = {}
      let maxChildDepth = 0
      for (const [ownKey, desc] of entries) {
        const rawChild = desc.get ? Reflect.apply(desc.get, rawProps, []) : desc.value
        const child = visit(rawChild, depth + 1)
        if (!child) return null
        if (child.maxSubtreeDepth > maxChildDepth) maxChildDepth = child.maxSubtreeDepth
        Object.defineProperty(propsOut, ownKey, {
          value: child.value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      const frozenProps = Object.freeze(propsOut)
      const done = { value: frozenProps, maxChildDepth, hasKeys: entries.length > 0 }
      seenProps.set(rawProps, { state: "done", ...done })
      return done
    } finally {
      if (seenProps.get(rawProps)?.state === "visiting") seenProps.delete(rawProps)
    }
  }

  const visit = (item: unknown, depth: number): { value: EditorJsonSchema; maxSubtreeDepth: number } | null => {
    if (depth > 8 || !item || typeof item !== "object") return null
    const prior = seenSchemas.get(item)
    if (prior) {
      if (prior.state === "visiting") return null
      if (depth + prior.maxSubtreeDepth > 8) return null
      return { value: prior.value, maxSubtreeDepth: prior.maxSubtreeDepth }
    }
    if (Object.getPrototypeOf(item) !== Object.prototype || Object.prototype.hasOwnProperty.call(item, "toJSON")) return null
    seenSchemas.set(item, { state: "visiting" })
    try {
      const raw = item as Record<string, unknown>
      const keys = Object.keys(raw)
      const type = raw.type
      let out: EditorJsonSchema | null = null
      let maxSubtreeDepth = 0
      switch (type) {
        case "object": {
          if (!keys.every((key) => ["type", "properties", "required", "additionalProperties", "maxProperties"].includes(key)))
            return null
          const obj: Record<string, unknown> = { type: "object" }
          const rawProps = Object.hasOwn(raw, "properties") ? raw.properties : undefined
          let propsOut: Record<string, EditorJsonSchema> | undefined
          if (rawProps !== undefined) {
            const snapProps = visitProps(rawProps, depth)
            if (!snapProps) return null
            propsOut = snapProps.value
            if (snapProps.hasKeys) maxSubtreeDepth = 1 + snapProps.maxChildDepth
            obj.properties = propsOut
          }
          const rawReq = Object.hasOwn(raw, "required") ? raw.required : undefined
          if (rawReq !== undefined) {
            const frozenReq = visitRequired(rawReq, propsOut)
            if (!frozenReq) return null
            obj.required = frozenReq
          }
          const rawAdditional = Object.hasOwn(raw, "additionalProperties") ? raw.additionalProperties : undefined
          if (rawAdditional !== undefined) {
            if (typeof rawAdditional !== "boolean") return null
            obj.additionalProperties = rawAdditional
          }
          const rawMaxProps = Object.hasOwn(raw, "maxProperties") ? raw.maxProperties : undefined
          if (!optionalCount(rawMaxProps)) return null
          if (rawMaxProps !== undefined) obj.maxProperties = rawMaxProps
          out = Object.freeze(obj) as EditorJsonSchema
          break
        }
        case "array": {
          if (!keys.every((key) => ["type", "items", "maxItems"].includes(key))) return null
          const arr: Record<string, unknown> = { type: "array" }
          const rawItems = Object.hasOwn(raw, "items") ? raw.items : undefined
          if (rawItems !== undefined) {
            const child = visit(rawItems, depth + 1)
            if (!child) return null
            maxSubtreeDepth = 1 + child.maxSubtreeDepth
            arr.items = child.value
          }
          const rawMaxItems = Object.hasOwn(raw, "maxItems") ? raw.maxItems : undefined
          if (!optionalCount(rawMaxItems)) return null
          if (rawMaxItems !== undefined) arr.maxItems = rawMaxItems
          out = Object.freeze(arr) as EditorJsonSchema
          break
        }
        case "string": {
          if (!keys.every((key) => ["type", "maxLength"].includes(key))) return null
          const str: Record<string, unknown> = { type: "string" }
          const rawMaxLength = Object.hasOwn(raw, "maxLength") ? raw.maxLength : undefined
          if (!optionalCount(rawMaxLength)) return null
          if (rawMaxLength !== undefined) str.maxLength = rawMaxLength
          out = Object.freeze(str) as EditorJsonSchema
          break
        }
        case "number":
        case "boolean":
        case "null": {
          if (!keys.every((key) => key === "type")) return null
          out = Object.freeze({ type }) as EditorJsonSchema
          break
        }
        default:
          return null
      }
      seenSchemas.set(item, { state: "done", value: out, maxSubtreeDepth })
      return { value: out, maxSubtreeDepth }
    } finally {
      if (seenSchemas.get(item)?.state === "visiting") seenSchemas.delete(item)
    }
  }

  return (value: unknown, initialDepth = 0): EditorJsonSchema | null => {
    if (typeof initialDepth !== "number" || !Number.isFinite(initialDepth) || initialDepth < 0 || initialDepth > 8) return null
    return visit(value, initialDepth)?.value ?? null
  }
}

/**
 * Validates and single-pass clones an `EditorJsonSchema` into a deeply frozen, detached plain JSON schema.
 * Reuses already-snapshotted frozen shared sub-schemas, `properties` maps, and `required` arrays without
 * re-reading prototypes or getters, while enforcing the 0..8 nesting depth cap on every path.
 */
export function snapshotEditorJsonSchema(value: unknown, initialDepth = 0): EditorJsonSchema | null {
  return createEditorJsonSchemaSnapshotter()(value, initialDepth)
}

export function validEditorJsonSchema(value: unknown, depth = 0): value is EditorJsonSchema {
  return snapshotEditorJsonSchema(value, depth) !== null
}

export function editorJsonMatches(schema: EditorJsonSchema, value: unknown): boolean {
  if (schema.type === "null") return value === null
  if (schema.type === "string")
    return typeof value === "string" && (schema.maxLength === undefined || value.length <= schema.maxLength)
  if (schema.type === "number") return typeof value === "number" && Number.isFinite(value)
  if (schema.type === "boolean") return typeof value === "boolean"
  if (schema.type === "array")
    return (
      Array.isArray(value) &&
      (schema.maxItems === undefined || value.length <= schema.maxItems) &&
      (!schema.items || value.every((item) => editorJsonMatches(schema.items!, item)))
    )
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (schema.maxProperties !== undefined && entries.length > schema.maxProperties) return false
  if (schema.required && schema.required.some((key) => !Object.hasOwn(value, key))) return false
  if (
    schema.additionalProperties === false &&
    entries.some(([key]) => !schema.properties || !Object.hasOwn(schema.properties, key))
  )
    return false
  return entries.every(
    ([key, item]) =>
      !schema.properties || !Object.hasOwn(schema.properties, key) || editorJsonMatches(schema.properties[key], item),
  )
}

export interface EditorReference {
  adapterId: string
  adapterVersion: number
  tabId: number
  documentId: string
  origin: string
  instanceId: string
}

export interface EditorState {
  reference: EditorReference
  adapter: EditorAdapterDescriptor
  ready: boolean
  editable: boolean
  focused: boolean
  selectionAvailable: boolean
  contentAvailable: boolean
  revision: string
  updatedAt: number
}

export interface EditorSelection {
  reference: EditorReference
  text: string
  fingerprint: string
  documentRevision: string
  truncated: boolean
  start: { offset: number }
  end: { offset: number }
}

export interface EditorContent {
  reference: EditorReference
  text: string
  fingerprint: string
  revision: string
  truncated: boolean
  length: number
}

export interface EditorPayload {
  format: "text"
  value: string
}

export interface EditorWriteInput {
  reference: EditorReference
  content: EditorPayload
  expectedRevision?: string
  expectedSelectionFingerprint?: string
  confirm: true
}

export interface EditorWriteResult {
  reference: EditorReference
  accepted: true
  action: "insert" | "replace"
  previousRevision: string
  revision: string
  selectionFingerprint: string
  length: number
}

export interface EditorWriteApproval {
  id: string
  reference: EditorReference
  action: "insert" | "replace"
  preview: string
  fullText?: string
  length: number
  start: number
  end: number
  expiresAt: number
}

export const editorLimits = Object.freeze({
  inputChars: 4096,
  outputChars: 8192,
  documentChars: 32768,
  previewChars: 240,
})

export function editorRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every((key) => keys.includes(key))
  )
}

export function editorId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9._-]{0,79}$/.test(value)
}

export function editorVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

const HTTP_PORT =
  "(?:[1-9]|[1-79][0-9]|8[1-9]|[1-9][0-9]{2,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])"
const HTTPS_PORT =
  "(?:[1-9]|[1-9][0-9]|[1-35-9][0-9]{2}|4[0-35-9][0-9]|44[0-24-9]|[1-9][0-9]{3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])"
const IPV4_OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])"
const IPV4_HOST = `${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}`
const DOMAIN_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const ALPHA_TLD = "(?:[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?|xn--[a-z0-9-]{1,59})"
const DOMAIN_HOST = `(?:${DOMAIN_LABEL}\\.)*${ALPHA_TLD}`
const NZ_HEXTET = "[1-9a-f][0-9a-f]{0,3}"

const HEXTET = `(?:0|${NZ_HEXTET})`

// Build a compact, exact, lookahead-free (RE2-compatible) RFC 5952 canonical IPv6 host pattern.
function ipv6Run(len: number, maxZeros: number, requireFirstNz: boolean, requireLastNz: boolean): string {
  if (len === 0) return ""
  const maxPossibleZeros = len - (requireFirstNz ? 1 : 0) - (requireLastNz ? 1 : 0)
  if (maxPossibleZeros <= maxZeros) {
    if (len === 1) return requireFirstNz || requireLastNz ? NZ_HEXTET : HEXTET
    const parts: string[] = []
    if (requireFirstNz) parts.push(NZ_HEXTET)
    const mid = len - (requireFirstNz ? 1 : 0) - (requireLastNz ? 1 : 0)
    if (mid === 1) parts.push(HEXTET)
    else if (mid > 1) parts.push(`${HEXTET}(?::${HEXTET}){${mid - 1}}`)
    if (requireLastNz) parts.push(NZ_HEXTET)
    return parts.join(":")
  }
  const memo = new Map<string, string>()
  function build(pos: number, zeros: number): string {
    if (pos === len) return ""
    // Once remaining positions cannot possibly exceed maxZeros, collapse to HEXTET{rem}.
    const rem = len - pos
    const sep = pos === 0 ? "" : ":"
    if (zeros + rem - (requireLastNz ? 1 : 0) <= maxZeros) {
      return sep + ipv6Run(rem, maxZeros, pos === 0 && requireFirstNz, requireLastNz)
    }
    const key = `${pos}:${zeros}`
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    const canZero = zeros < maxZeros && !(pos === 0 && requireFirstNz) && !(pos === len - 1 && requireLastNz)
    const nzTail = build(pos + 1, 0)
    let result: string
    if (canZero) {
      const zeroTail = build(pos + 1, zeros + 1)
      result = zeroTail === nzTail ? `${sep}${HEXTET}${nzTail}` : `${sep}(?:0${zeroTail}|${NZ_HEXTET}${nzTail})`
    } else {
      result = `${sep}${NZ_HEXTET}${nzTail}`
    }
    memo.set(key, result)
    return result
  }
  return build(0, 0)
}

function buildCanonicalIpv6Body(): string {
  const branches: string[] = [
    // Uncompressed: 8 hextets with no 0:0 run (maxZeros = 1).
    ipv6Run(8, 1, false, false),
    // Compressed c in [4..8] zeros (L + R <= 4): neither side can contain >= 4 consecutive zeros.
    "::",
    `::${NZ_HEXTET}(?::${HEXTET}){0,3}`,
    `(?:${HEXTET}:){0,3}${NZ_HEXTET}::`,
    `${NZ_HEXTET}::${NZ_HEXTET}(?::${HEXTET}){0,2}`,
    `${HEXTET}:${NZ_HEXTET}::${NZ_HEXTET}(?::${HEXTET})?`,
    `${HEXTET}:${HEXTET}:${NZ_HEXTET}::${NZ_HEXTET}`,
  ]
  // Compressed c = 3 (L + R = 5) and c = 2 (L + R = 6):
  // RFC 5952 §4.2.3: left side maxZeros = c - 1, right side maxZeros = c.
  for (const c of [3, 2]) {
    const rem = 8 - c
    for (let left = 0; left <= rem; left++) {
      const right = rem - left
      branches.push(`${ipv6Run(left, c - 1, false, true)}::${ipv6Run(right, c, true, false)}`)
    }
  }
  return branches.join("|")
}

const CANONICAL_IPV6_HOST = `\\[(?:${buildCanonicalIpv6Body()})\\]`
const NORMALIZED_HOST = `(?:${IPV4_HOST}|${DOMAIN_HOST}|${CANONICAL_IPV6_HOST})`

export const normalizedOriginPattern = `^(?:http://${NORMALIZED_HOST}(?::${HTTP_PORT})?|https://${NORMALIZED_HOST}(?::${HTTPS_PORT})?)$`
const normalizedOriginRegex = new RegExp(normalizedOriginPattern)

export function editorOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 256 || !normalizedOriginRegex.test(value)) return false
  try {
    const url = new URL(value)
    return (url.protocol === "http:" || url.protocol === "https:") && value === url.origin
  } catch {
    return false
  }
}

export function editorDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
}

export function editorToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

export function validEditorDescriptor(value: unknown): value is EditorAdapterDescriptor {
  return (
    editorRecord(value, ["id", "version", "origins", "capabilities", "maxInputChars", "maxOutputChars"]) &&
    editorId(value.id) &&
    editorVersion(value.version) &&
    Array.isArray(value.origins) &&
    value.origins.length > 0 &&
    value.origins.length <= 16 &&
    value.origins.every(editorOrigin) &&
    new Set(value.origins).size === value.origins.length &&
    Array.isArray(value.capabilities) &&
    value.capabilities.includes("editor.state.read") &&
    value.capabilities.length <= editorCapabilities.length &&
    value.capabilities.every((item) => editorCapabilities.includes(item)) &&
    new Set(value.capabilities).size === value.capabilities.length &&
    editorVersion(value.maxInputChars) &&
    value.maxInputChars <= editorLimits.inputChars &&
    editorVersion(value.maxOutputChars) &&
    value.maxOutputChars <= editorLimits.outputChars
  )
}

export function validEditorReference(value: unknown): value is EditorReference {
  return (
    editorRecord(value, ["adapterId", "adapterVersion", "tabId", "documentId", "origin", "instanceId"]) &&
    editorId(value.adapterId) &&
    editorVersion(value.adapterVersion) &&
    typeof value.tabId === "number" &&
    Number.isSafeInteger(value.tabId) &&
    value.tabId >= 0 &&
    editorToken(value.documentId) &&
    editorToken(value.instanceId) &&
    editorOrigin(value.origin)
  )
}

export function validEditorWriteInput(value: unknown, replace: boolean): value is EditorWriteInput {
  return (
    editorRecord(value, ["reference", "content", "expectedRevision", "expectedSelectionFingerprint", "confirm"]) &&
    validEditorReference(value.reference) &&
    editorRecord(value.content, ["format", "value"]) &&
    value.content.format === "text" &&
    typeof value.content.value === "string" &&
    value.content.value.length <= editorLimits.inputChars &&
    !value.content.value.includes("\0") &&
    (replace
      ? editorDigest(value.expectedRevision)
      : value.expectedRevision === undefined || editorDigest(value.expectedRevision)) &&
    (value.expectedSelectionFingerprint === undefined || editorDigest(value.expectedSelectionFingerprint)) &&
    value.confirm === true
  )
}
