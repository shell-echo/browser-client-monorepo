import { browserOriginMatchPattern, isBrowserDynamicOrigin, isBrowserNavigationUrl } from "@browser-client/browser-agent"
import type { BrowserSiteOriginsResult } from "@browser-client/browser-agent"

export const DYNAMIC_ORIGINS_STORAGE_KEYS = ["bridge:dynamic-origins:v1:regular", "bridge:dynamic-origins:v1:private"] as const

export interface SiteAuthorizationBridge {
  allowSite(origin: string, options?: { rollbackPermissionOnFailure?: boolean }): Promise<unknown>
  listSites(): Promise<BrowserSiteOriginsResult>
}

export interface SitePermissionApi {
  request(details: { origins: string[] }): Promise<boolean>
}

export interface DynamicOriginStorageApi {
  get(keys: string | string[]): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
  remove?(keys: string | string[]): Promise<void>
}

export interface DynamicOriginPermissionRemovalApi {
  remove(details: { origins: string[] }): Promise<boolean>
}

export type AuthorizeDynamicSiteResult =
  { granted: false } | { granted: true; origin: string; staticOrigins: string[]; dynamicOrigins: string[] }

/**
 * Create storage and permission-revocation callbacks for a broker instance.
 * Checks both regular and split-incognito storage keys before removing Chrome's
 * shared optional host permission, and optionally serializes across contexts via Web Locks.
 */
export function createDynamicOriginStore(
  storage: DynamicOriginStorageApi,
  permissions: DynamicOriginPermissionRemovalApi,
  options: {
    profileScope: "regular" | "private"
    staticMatches: readonly string[]
    withLock?: <T>(fn: () => Promise<T>) => Promise<T>
  },
) {
  const key = `bridge:dynamic-origins:v1:${options.profileScope}`
  const withSiteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    if (options.withLock) return options.withLock(fn)
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined
    if (locks && typeof locks.request === "function") {
      return locks.request("browser-client:dynamic-origins", fn)
    }
    return fn()
  }
  return {
    key,
    withSiteLock,
    loadDynamicOrigins: async () => (await storage.get(key))[key],
    saveDynamicOrigins: async (origins: string[]) => {
      await storage.set({ [key]: origins })
    },
    clearDynamicOrigins: async () => {
      if (storage.remove) await storage.remove(key)
      else await storage.set({ [key]: [] })
    },
    revokeOriginPermission: async (origin: string) => {
      const pattern = browserOriginMatchPattern(origin)
      if (options.staticMatches.includes(pattern)) return
      const stored = await storage.get([...DYNAMIC_ORIGINS_STORAGE_KEYS])
      for (const storageKey of DYNAMIC_ORIGINS_STORAGE_KEYS) {
        const remaining = stored[storageKey]
        if (
          Array.isArray(remaining) &&
          remaining.some((item) => {
            if (typeof item !== "string") return false
            // Ignore the exact origin being revoked/rolled back in this profile's own key
            // (for example, if a revert write failed) while still preserving sibling ports
            // and origins committed in the other profile.
            if (storageKey === key && item === origin) return false
            try {
              return browserOriginMatchPattern(item) === pattern
            } catch {
              return false
            }
          })
        )
          return
      }
      await permissions.remove({ origins: [pattern] })
    },
  }
}

/**
 * Parse a user-entered HTTP(S) URL or origin into a canonical dynamic origin.
 * Rejects embedded credentials, non-HTTP(S) outer schemes (e.g. blob:), whitespace/controls,
 * bare empty ports, and non-localhost HTTP origins; path/query/hash are stripped to the origin.
 */
export function parseDynamicSiteOrigin(raw: string): string {
  const trimmed = raw.trim()
  if (!isBrowserNavigationUrl(trimmed)) {
    throw new Error("Enter a valid HTTPS or localhost origin without credentials (for example https://example.com)")
  }
  const normalized = new URL(trimmed).origin
  if (!isBrowserDynamicOrigin(normalized)) {
    throw new Error("Dynamic site authorization supports HTTPS origins and localhost HTTP origins only")
  }
  return normalized
}

export async function authorizeDynamicSite(
  normalized: string,
  permissions: SitePermissionApi,
  bridge: SiteAuthorizationBridge,
  options: { hadPermission?: boolean } = {},
): Promise<AuthorizeDynamicSiteResult> {
  if (!isBrowserDynamicOrigin(normalized)) {
    throw new Error("Dynamic site authorization supports HTTPS origins and localhost HTTP origins only")
  }
  const pattern = browserOriginMatchPattern(normalized)
  // Request Chrome optional host permission synchronously inside the user gesture.
  const granted = await permissions.request({ origins: [pattern] })
  if (!granted) return { granted: false }
  // Only ask the broker to roll back Chrome host permission on failure when the caller
  // positively observed that the permission was absent before this request.
  const rollbackPermissionOnFailure = options.hadPermission === false
  await bridge.allowSite(normalized, rollbackPermissionOnFailure ? { rollbackPermissionOnFailure: true } : undefined)
  const updated = await bridge.listSites()
  return {
    granted: true,
    origin: normalized,
    staticOrigins: updated.staticOrigins,
    dynamicOrigins: updated.dynamicOrigins,
  }
}
