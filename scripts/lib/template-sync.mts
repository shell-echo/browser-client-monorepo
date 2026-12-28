import assert from "node:assert/strict"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { readApplications } from "./apps.mts"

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

export async function verifyTemplateSync(root: string) {
  // Always verify independent template seed files exist regardless of active app composition.
  for (const [, templatePath] of [...EXTENSION_TEMPLATE_PAIRS, ...WEB_EXTENSION_DEMO_PAIRS]) {
    const stat = await lstat(join(root, templatePath))
    assert(stat.isFile() && !stat.isSymbolicLink(), `Template seed file must be a regular file: ${templatePath}`)
  }

  const apps = await readApplications(root)
  const hasLegacyExtension = apps.some((app) => app.id === "extension" && app.type === "extension" && app.legacy)
  const hasLegacyWeb = apps.some((app) => app.id === "web" && app.type === "web" && app.legacy)
  const hasAnyExtension = apps.some((app) => app.type === "extension")

  const pairsToCheck: Array<readonly [string, string]> = []
  if (hasLegacyExtension) pairsToCheck.push(...EXTENSION_TEMPLATE_PAIRS)
  if (hasLegacyWeb && hasAnyExtension) {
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
      `Template drift detected between ${appPath} and ${templatePath}; synchronize both copies`,
    )
  }

  return { checkedPairs: pairsToCheck.length }
}
