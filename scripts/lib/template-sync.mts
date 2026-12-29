import assert from "node:assert/strict"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { assertAppId, readApplications } from "./apps.mts"

export const EXTENSION_TEMPLATE_PAIRS = [
  ["apps/extension/manifest.config.ts", "templates/extension/manifest.config.ts"],
  ["apps/extension/src/bridge-background.ts", "templates/extension/src/bridge-background.ts"],
  ["apps/extension/src/content.ts", "templates/extension/src/content.ts"],
  ["apps/extension/src/lib/agent-policy.ts", "templates/extension/src/lib/agent-policy.ts"],
  ["apps/extension/src/pages/connections.tsx", "templates/extension/src/pages/connections.tsx"],
] as const

export const WEB_EXTENSION_DEMO_PAIRS = [
  ["apps/web/src/app/extension/connection.tsx", "templates/web-extension-demo/src/app/extension/connection.tsx"],
] as const

export const SUPPORTED_STARTER_SYNC_TARGETS = new Set(["extension", "web"] as const)
type SupportedStarterSyncTarget = "extension" | "web"

function isSupportedStarterSyncTarget(value: string): value is SupportedStarterSyncTarget {
  return value === "extension" || value === "web"
}

async function readStarterSyncTargets(root: string): Promise<Set<SupportedStarterSyncTarget>> {
  const manifestPath = join(root, "package.json")
  const stat = await lstat(manifestPath)
  assert(stat.isFile() && !stat.isSymbolicLink(), "Root package.json must be a regular file")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    browserClient?: unknown
  }
  if (manifest.browserClient === undefined) return new Set()
  assert(
    manifest.browserClient !== null && typeof manifest.browserClient === "object" && !Array.isArray(manifest.browserClient),
    "package.json#browserClient must be an object",
  )
  const browserClient = manifest.browserClient as Record<string, unknown>
  for (const key of Object.keys(browserClient)) {
    assert(key === "starterSync", `Unknown package.json#browserClient field: ${key}`)
  }
  const raw = browserClient.starterSync
  if (raw === undefined) return new Set()
  assert(Array.isArray(raw), "package.json#browserClient.starterSync must be an array of application IDs")
  const targets = new Set<SupportedStarterSyncTarget>()
  for (const entry of raw) {
    assert(typeof entry === "string", "package.json#browserClient.starterSync entries must be strings")
    assertAppId(entry)
    assert(
      isSupportedStarterSyncTarget(entry),
      `Unsupported package.json#browserClient.starterSync target: ${entry} (supported: ${[...SUPPORTED_STARTER_SYNC_TARGETS].join(", ")})`,
    )
    assert(!targets.has(entry), `Duplicate package.json#browserClient.starterSync target: ${entry}`)
    targets.add(entry)
  }
  return targets
}

/**
 * Verifies independent template seed files exist and, for repositories that explicitly
 * declare `package.json#browserClient.starterSync`, checks registered reference starter
 * instances stay byte-for-byte in sync with `templates/*`.
 *
 * Completely decoupled from `app-identity.json#legacy` (which governs storage migration only),
 * so downstream projects can freely customize `apps/extension` (including `agent-policy.ts`)
 * by removing their instance ID from `browserClient.starterSync` without modifying `templates/*`.
 */
export async function verifyTemplateSync(root: string) {
  for (const [, templatePath] of [...EXTENSION_TEMPLATE_PAIRS, ...WEB_EXTENSION_DEMO_PAIRS]) {
    const stat = await lstat(join(root, templatePath))
    assert(stat.isFile() && !stat.isSymbolicLink(), `Template seed file must be a regular file: ${templatePath}`)
  }

  const apps = await readApplications(root)
  const syncedTargets = await readStarterSyncTargets(root)
  const hasSyncedExtension =
    syncedTargets.has("extension") && apps.some((app) => app.id === "extension" && app.type === "extension")
  const hasSyncedWeb = syncedTargets.has("web") && apps.some((app) => app.id === "web" && app.type === "web")
  const hasAnyExtension = apps.some((app) => app.type === "extension")

  const pairsToCheck: Array<readonly [string, string]> = []
  if (hasSyncedExtension) pairsToCheck.push(...EXTENSION_TEMPLATE_PAIRS)
  if (hasSyncedWeb && hasAnyExtension) {
    for (const pair of WEB_EXTENSION_DEMO_PAIRS) {
      let stat: Awaited<ReturnType<typeof lstat>> | null = null
      try {
        stat = await lstat(join(root, pair[0]))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      if (stat) {
        assert(stat.isFile() && !stat.isSymbolicLink(), `Web extension demo file must be a regular file: ${pair[0]}`)
        pairsToCheck.push(pair)
      }
    }
  }

  for (const [appPath, templatePath] of pairsToCheck) {
    const [appBytes, templateBytes] = await Promise.all([readFile(join(root, appPath)), readFile(join(root, templatePath))])
    assert.equal(
      appBytes.equals(templateBytes),
      true,
      `Template drift detected between ${appPath} and ${templatePath}; synchronize both copies or remove the instance from package.json#browserClient.starterSync when customizing downstream`,
    )
  }

  return { checkedPairs: pairsToCheck.length }
}
