import { editorCapabilities } from "./editor.mts"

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
  ...editorCapabilities,
] as const)

export type BrowserAgentCapability = (typeof browserAgentCapabilities)[number]

export type BrowserAgentTransport = "chrome-port"

export interface BrowserAgentDescriptor {
  apiVersion: 1
  capabilities: readonly BrowserAgentCapability[]
  transports: readonly BrowserAgentTransport[]
  authorization: "document-scoped"
}

export const browserAgentDescriptor: BrowserAgentDescriptor = Object.freeze({
  apiVersion: 1,
  capabilities: browserAgentCapabilities,
  transports: Object.freeze(["chrome-port"] as const),
  authorization: "document-scoped",
})

export const browserActionLimits = Object.freeze({ clickCoordinate: 32_768, keyLength: 32, navigationUrlLength: 2_048 })

export function isBrowserClickCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= browserActionLimits.clickCoordinate
}

export function isBrowserKey(value: unknown): value is string {
  return typeof value === "string" && value.length <= browserActionLimits.keyLength && /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(value)
}

export function isBrowserNavigationUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > browserActionLimits.navigationUrlLength) return false
  try {
    const url = new URL(value)
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
  } catch {
    return false
  }
}
