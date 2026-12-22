import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"

const SYNCED_TEMPLATE_PAIRS = [
  ["apps/extension/manifest.config.ts", "templates/extension/manifest.config.ts"],
  ["apps/extension/src/bridge-background.ts", "templates/extension/src/bridge-background.ts"],
  ["apps/extension/src/content.ts", "templates/extension/src/content.ts"],
  ["apps/extension/src/pages/connections.tsx", "templates/extension/src/pages/connections.tsx"],
  ["apps/web/src/app/extension/connection.tsx", "templates/web-extension-demo/src/app/extension/connection.tsx"],
] as const

test("default app instances stay byte-for-byte in sync with their template seeds", async () => {
  const root = new URL("../../", import.meta.url)
  for (const [appPath, templatePath] of SYNCED_TEMPLATE_PAIRS) {
    const [appBytes, templateBytes] = await Promise.all([
      readFile(new URL(appPath, root)),
      readFile(new URL(templatePath, root)),
    ])
    assert.equal(
      appBytes.equals(templateBytes),
      true,
      `Template drift detected between ${appPath} and ${templatePath}; synchronize both copies`,
    )
  }
})
