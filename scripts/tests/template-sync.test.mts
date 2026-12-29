import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { verifyTemplateSync } from "../lib/template-sync.mts"

test("upstream reference starter instances declared in browserClient.starterSync stay byte-for-byte in sync with templates", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  await verifyTemplateSync(root)
})

test("template sync is decoupled from legacy storage identity and enforces opt-in starterSync strictly", async (t) => {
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

  // 2. Downstream repository retaining `id: "extension", legacy: true` (storage migration only) without
  // opting into `browserClient.starterSync` can freely customize `agent-policy.ts`, `content.ts`, etc.
  await mkdir(join(sandbox, "apps/extension/src/pages"), { recursive: true })
  await mkdir(join(sandbox, "apps/extension/src/lib"), { recursive: true })
  await cp(join(repoRoot, "templates/extension/manifest.config.ts"), join(sandbox, "apps/extension/manifest.config.ts"))
  await cp(
    join(repoRoot, "templates/extension/src/bridge-background.ts"),
    join(sandbox, "apps/extension/src/bridge-background.ts"),
  )
  await cp(join(repoRoot, "templates/extension/src/content.ts"), join(sandbox, "apps/extension/src/content.ts"))
  await writeFile(
    join(sandbox, "apps/extension/src/lib/agent-policy.ts"),
    "// Downstream custom agent policy — templates/extension stays untouched\nexport const extensionAgentPolicy = {}\n",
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
    JSON.stringify({ schemaVersion: 1, apps: { extension: { type: "extension", port: 5174 } } }) + "\n",
  )
  await writeFile(
    join(sandbox, "template-versions.json"),
    JSON.stringify({
      schemaVersion: 2,
      applications: {
        extension: { instanceId: "starter-extension", type: "extension", legacy: true, integrationVersion: 1 },
      },
    }) + "\n",
  )
  assert.deepEqual(await verifyTemplateSync(sandbox), { checkedPairs: 0 })

  // 3. Opting "extension" into package.json#browserClient.starterSync catches drift immediately, even when legacy is false.
  await writeFile(
    join(sandbox, "package.json"),
    JSON.stringify({ name: "browser-client", private: true, browserClient: { starterSync: ["extension"] } }) + "\n",
  )
  await writeFile(
    join(sandbox, "apps/extension/app-identity.json"),
    JSON.stringify({ instanceId: "starter-extension", type: "extension", legacy: false, integrationVersion: 1 }) + "\n",
  )
  await writeFile(
    join(sandbox, "template-versions.json"),
    JSON.stringify({
      schemaVersion: 2,
      applications: {
        extension: { instanceId: "starter-extension", type: "extension", legacy: false, integrationVersion: 1 },
      },
    }) + "\n",
  )
  await assert.rejects(verifyTemplateSync(sandbox), /Template drift detected/)

  // Restoring byte-for-byte sync passes all 5 extension pairs, including when valid target "web" is absent.
  await writeFile(
    join(sandbox, "package.json"),
    JSON.stringify({ name: "browser-client", private: true, browserClient: { starterSync: ["extension", "web"] } }) + "\n",
  )
  await cp(
    join(repoRoot, "templates/extension/src/lib/agent-policy.ts"),
    join(sandbox, "apps/extension/src/lib/agent-policy.ts"),
  )
  assert.deepEqual(await verifyTemplateSync(sandbox), { checkedPairs: 5 })

  // 4. Malformed, unknown, duplicate, or unsupported browserClient.starterSync values fail closed.
  for (const [browserClient, expected] of [
    [{ starterSync: "extension" }, /must be an array/],
    [{ starterSync: null }, /must be an array/],
    [{ starterSync: [42] }, /must be strings/],
    [{ starterSync: ["Bad"] }, /Invalid application identifier/],
    [{ starterSync: ["extensoin"] }, /Unsupported package\.json#browserClient\.starterSync target: extensoin/],
    [{ starterSync: ["admin"] }, /Unsupported package\.json#browserClient\.starterSync target: admin/],
    [{ starterSync: ["extension", "extension"] }, /Duplicate package\.json#browserClient\.starterSync target: extension/],
    [{ starterSync: [], extra: true }, /Unknown package\.json#browserClient field: extra/],
  ] as const) {
    await writeFile(
      join(sandbox, "package.json"),
      JSON.stringify({ name: "browser-client", private: true, browserClient }) + "\n",
    )
    await assert.rejects(verifyTemplateSync(sandbox), expected, JSON.stringify(browserClient))
  }
})
