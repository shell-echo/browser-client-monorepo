import type { EditorAdapterDescriptor, EditorReference } from "@browser-client/browser-agent"
import { capabilities, editorMethod, fail, identifier, record, snapshotBoundedJson } from "./protocol.mts"
import type { AccessRequest, Capability, Port, Topic } from "./protocol.mts"

export interface Sender {
  id?: string
  url?: string
  origin?: string
  documentId?: string
  documentLifecycle?: string
  frameId?: number
  tab?: { id?: number; incognito?: boolean }
}

export interface Identity {
  kind: "ui" | "web" | "agent" | "native"
  key: string
  origin: string
  tabId: number
  documentId: string
}

export interface Policy {
  extensionId: string
  origins: string[]
  incognito: boolean
}

export interface Grant extends AccessRequest {
  key: string
}

export interface Session {
  port: Port
  editorInstance: string
  editorSalt: string
  identity: Identity
  topics: Set<Topic>
  pending: Map<string, { abort(): void }>
  seen: Map<string, number>
  tokens: number
  tokenAt: number
  dirty: Set<Topic>
  flushing: boolean
  timer?: unknown
  requestOutcomes: Map<string, "granted" | "denied" | "expired">
  dispose: () => void
}

export function identify(sender: Sender | undefined, external: boolean, policy: Policy): Identity {
  if (!sender?.url || (sender.documentLifecycle && sender.documentLifecycle !== "active"))
    fail("FORBIDDEN", "Inactive or missing document identity")
  const url = new URL(sender.url)
  if (
    !external &&
    sender.id === policy.extensionId &&
    url.protocol === "chrome-extension:" &&
    url.hostname === policy.extensionId &&
    ["/index.html", "/options.html", "/sidepanel.html"].includes(url.pathname)
  ) {
    return {
      kind: "ui",
      key: `ui:${url.pathname}`,
      origin: `chrome-extension://${policy.extensionId}`,
      tabId: -1,
      documentId: "",
    }
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    sender.origin !== url.origin ||
    sender.frameId !== 0 ||
    !Number.isSafeInteger(sender.tab?.id) ||
    Number(sender.tab?.id) < 0 ||
    !sender.documentId ||
    sender.documentId.length > 128 ||
    Boolean(sender.tab?.incognito) !== policy.incognito
  )
    fail("FORBIDDEN", "Only an active top-level document may connect")
  if (external ? Boolean(sender.id) || !policy.origins.includes(url.origin) : sender.id !== policy.extensionId)
    fail("FORBIDDEN", "Origin is not allowed")
  const kind = external ? "web" : "agent"
  return {
    kind,
    key: `${kind}:${url.origin}:${sender.tab!.id}:${sender.documentId}`,
    origin: url.origin,
    tabId: sender.tab!.id!,
    documentId: sender.documentId,
  }
}

export function compileOriginPattern(pattern: string): ((origin: string) => boolean) | "all" {
  if (pattern === "<all_urls>") return "all"
  const match = /^(\*|http|https):\/\/([^/?#]+)\/.*$/.exec(pattern)
  if (!match) return "all"
  const [, scheme, rawHost] = match
  const host = rawHost.toLowerCase()
  if (!/^(\*|(\*\.)?[a-z0-9.-]+|\[[0-9a-f:]+\])$/.test(host)) return "all"
  const matchesScheme = (url: URL) =>
    scheme === "*" ? url.protocol === "http:" || url.protocol === "https:" : url.protocol === `${scheme}:`
  if (host === "*") {
    if (scheme === "*") return "all"
    return (origin) => {
      try {
        return matchesScheme(new URL(origin))
      } catch {
        return true
      }
    }
  }
  if (host.startsWith("*.")) {
    const suffix = host.slice(2)
    if (!suffix || suffix.includes("*")) return "all"
    return (origin) => {
      try {
        const url = new URL(origin)
        if (!matchesScheme(url)) return false
        const target = url.hostname.toLowerCase()
        return target === suffix || target.endsWith(`.${suffix}`)
      } catch {
        return true
      }
    }
  }
  return (origin) => {
    try {
      const url = new URL(origin)
      return matchesScheme(url) && url.hostname.toLowerCase() === host
    } catch {
      return true
    }
  }
}

export function parseHttpOrigin(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

export function resolveTabOrigin(entry: { url?: string; pendingUrl?: string } | undefined): string | undefined {
  if (!entry) return undefined
  const hasUrl = typeof entry.url === "string" && entry.url.length > 0
  const hasPending = typeof entry.pendingUrl === "string" && entry.pendingUrl.length > 0
  if (hasUrl) {
    const currentOrigin = parseHttpOrigin(entry.url)
    if (!currentOrigin) return undefined
    // Fail closed if the tab is actively navigating to a different origin or non-HTTP URL.
    if (hasPending) {
      const pendingOrigin = parseHttpOrigin(entry.pendingUrl)
      if (!pendingOrigin || pendingOrigin !== currentOrigin) return undefined
    }
    return currentOrigin
  }
  // Only fall back to pendingUrl when the tab has no committed url yet (for example, a newly created tab).
  return parseHttpOrigin(entry.pendingUrl)
}

export function agentKey(tabId: number, documentId: string): string {
  return `${tabId}:${documentId}`
}

export function sameReference(left: EditorReference, right: EditorReference): boolean {
  return (
    left.adapterId === right.adapterId &&
    left.adapterVersion === right.adapterVersion &&
    left.tabId === right.tabId &&
    left.documentId === right.documentId &&
    left.origin === right.origin &&
    left.instanceId === right.instanceId
  )
}

export function decodePersistedGrantEnvelope(
  raw: unknown,
  isOriginAllowed: (origin: string) => boolean,
  descriptors: readonly EditorAdapterDescriptor[],
): { corrupted: boolean; paused: boolean; grants: Grant[] } {
  const snap = snapshotBoundedJson(raw)
  if (!snap.ok) return { corrupted: true, paused: true, grants: [] }
  const value = snap.value
  if (
    !record(value) ||
    value.version !== 1 ||
    !Array.isArray(value.grants) ||
    value.grants.length > 64 ||
    (value.paused !== undefined && typeof value.paused !== "boolean")
  ) {
    return { corrupted: true, paused: true, grants: [] }
  }
  const now = Date.now()
  const parsedGrants = value.grants.filter(
    (g): g is Grant =>
      record(g) &&
      identifier(g.id) &&
      typeof g.key === "string" &&
      g.key.length < 512 &&
      typeof g.origin === "string" &&
      isOriginAllowed(g.origin) &&
      Number.isSafeInteger(g.tabId) &&
      Number(g.tabId) >= 0 &&
      typeof g.documentId === "string" &&
      g.documentId.length > 0 &&
      g.documentId.length <= 128 &&
      Array.isArray(g.capabilities) &&
      g.capabilities.length > 0 &&
      new Set(g.capabilities).size === g.capabilities.length &&
      g.capabilities.every((c) => typeof c === "string" && capabilities.includes(c as Capability)) &&
      typeof g.expiresAt === "number" &&
      g.expiresAt > now &&
      g.expiresAt <= now + 3_600_000 &&
      (g.editor === undefined ||
        descriptors.some(
          (item) =>
            record(g.editor) &&
            g.editor.id === item.id &&
            g.editor.version === item.version &&
            item.origins.includes(g.origin as string),
        )) &&
      (!g.capabilities.some(editorMethod) || g.editor !== undefined) &&
      g.key === `web:${g.origin}:${g.tabId}:${g.documentId}`,
  )
  return { corrupted: false, paused: value.paused === true, grants: parsedGrants }
}
