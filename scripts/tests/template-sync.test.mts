import assert from "node:assert/strict"
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { readApplications } from "../lib/apps.mts"

const EXTENSION_TEMPLATE_PAIRS = [
  ["apps/extension/manifest.config.ts", "templates/extension/manifest.config.ts"],
  ["apps/extension/src/bridge-background.ts", "templates/extension/src/bridge-background.ts"],
  ["apps/extension/src/content.ts", "templates/extension/src/content.ts"],
  ["apps/extension/src/pages/connections.tsx", "templates/extension/src/pages/connections.tsx"],
] as const

const WEB_EXTENSION_DEMO_PAIRS = [
  ["apps/web/src/app/extension/connection.tsx", "templates/web-extension-demo/src/app/extension/connection.tsx"],
] as const

async function verifyTemplateSync(root: string) {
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

test("registered legacy starter instances stay byte-for-byte in sync with their template seeds", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  await verifyTemplateSync(root)
})

test("template sync supports empty and custom compositions while still catching legacy starter drift", async (t) => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
  const sandbox = await mkdtemp(join(tmpdir(), "browser-client-template-sync-"))
  t.after(() => rm(sandbox, { recursive: true, force: true }))

  await mkdir(join(sandbox, "apps"), { recursive: true })
  await mkdir(join(sandbox, "packages"), { recursive: true })
  await cp(join(repoRoot, "templates"), join(sandbox, "templates"), { recursive: true })
  await writeFile(join(sandbox, "package.json"), JSON.stringify({ name: "browser-client", private: true }) + "\n")
  await writeFile(join(sandbox, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n  - packages/*\n")

  // 1. Empty composition succeeds without requiring default starter directories.
  await writeFile(join(sandbox, "apps.config.json"), JSON.stringify({ schemaVersion: 1, apps: {} }) + "\n")
  await writeFile(join(sandbox, "template-versions.json"), JSON.stringify({ schemaVersion: 2, applications: {} }) + "\n")
  assert.deepEqual(await verifyTemplateSync(sandbox), { checkedPairs: 0 })

  // 2. Custom non-legacy instances are free to diverge from starter seeds.
  await mkdir(join(sandbox, "apps/addon/src"), { recursive: true })
  await writeFile(join(sandbox, "apps/addon/package.json"), JSON.stringify({ name: "@browser-client/addon" }) + "\n")
  await writeFile(
    join(sandbox, "apps/addon/app-identity.json"),
    JSON.stringify({ instanceId: "app-addon", type: "extension", legacy: false, integrationVersion: 1 }) + "\n",
  )
  await writeFile(join(sandbox, "apps/addon/src/content.ts"), "// custom downstream content script\n")
  await writeFile(
    join(sandbox, "apps.config.json"),
    JSON.stringify({ schemaVersion: 1, apps: { addon: { type: "extension", port: 5214 } } }) + "\n",
  )
  await writeFile(
    join(sandbox, "template-versions.json"),
    JSON.stringify({
      schemaVersion: 2,
      applications: { addon: { instanceId: "app-addon", type: "extension", legacy: false, integrationVersion: 1 } },
    }) + "\n",
  )
  assert.deepEqual(await verifyTemplateSync(sandbox), { checkedPairs: 0 })

  // 3. Registered legacy starter extension detects template drift immediately.
  await mkdir(join(sandbox, "apps/extension/src/pages"), { recursive: true })
  await cp(join(repoRoot, "templates/extension/manifest.config.ts"), join(sandbox, "apps/extension/manifest.config.ts"))
  await cp(
    join(repoRoot, "templates/extension/src/bridge-background.ts"),
    join(sandbox, "apps/extension/src/bridge-background.ts"),
  )
  await cp(join(repoRoot, "templates/extension/src/content.ts"), join(sandbox, "apps/extension/src/content.ts"))
  await cp(
    join(repoRoot, "templates/extension/src/pages/connections.tsx"),
    join(sandbox, "apps/extension/src/pages/connections.tsx"),
  )
  await writeFile(join(sandbox, "apps/extension/package.json"), JSON.stringify({ name: "@browser-client/extension" }) + "\n")
  await writeFile(
    join(sandbox, "apps/extension/app-identity.json"),
    JSON.stringify({ instanceId: "starter-extension", type: "extension", legacy: true, integrationVersion: 1 }) + "\n",
  )
  await writeFile(
    join(sandbox, "apps.config.json"),
    JSON.stringify({
      schemaVersion: 1,
      apps: { addon: { type: "extension", port: 5214 }, extension: { type: "extension", port: 5174 } },
    }) + "\n",
  )
  await writeFile(
    join(sandbox, "template-versions.json"),
    JSON.stringify({
      schemaVersion: 2,
      applications: {
        addon: { instanceId: "app-addon", type: "extension", legacy: false, integrationVersion: 1 },
        extension: { instanceId: "starter-extension", type: "extension", legacy: true, integrationVersion: 1 },
      },
    }) + "\n",
  )
  assert.deepEqual(await verifyTemplateSync(sandbox), { checkedPairs: 4 })

  await writeFile(join(sandbox, "apps/extension/src/content.ts"), "// drifted\n")
  await assert.rejects(verifyTemplateSync(sandbox), /Template drift detected/)
})
