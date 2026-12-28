import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { verifyTemplateSync } from "../lib/template-sync.mts"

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
  await mkdir(join(sandbox, "apps/extension/src/lib"), { recursive: true })
  await cp(join(repoRoot, "templates/extension/manifest.config.ts"), join(sandbox, "apps/extension/manifest.config.ts"))
  await cp(
    join(repoRoot, "templates/extension/src/bridge-background.ts"),
    join(sandbox, "apps/extension/src/bridge-background.ts"),
  )
  await cp(join(repoRoot, "templates/extension/src/content.ts"), join(sandbox, "apps/extension/src/content.ts"))
  await cp(
    join(repoRoot, "templates/extension/src/lib/agent-policy.ts"),
    join(sandbox, "apps/extension/src/lib/agent-policy.ts"),
  )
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
  assert.deepEqual(await verifyTemplateSync(sandbox), { checkedPairs: 5 })

  await writeFile(join(sandbox, "apps/extension/src/content.ts"), "// drifted\n")
  await assert.rejects(verifyTemplateSync(sandbox), /Template drift detected/)
})
