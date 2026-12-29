import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath, readdir, cp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { parseAppsConfig, readApplications, selectApplications, type AppsConfig } from "../lib/apps.mts"
import { verifyBrowserCoverage } from "../lib/browser-suite.mts"
import { assertRemovable, runMaintenance } from "../lib/maintenance.mts"
import { planCleanup } from "../clean-reinit.mts"
import { createCommandRunner } from "../lib/commands.mts"
import { exists, fingerprint } from "../lib/workspace.mts"
import { parsePnpmLockfile, updatePnpmLockfile } from "../lib/lockfile.mts"
import { migrateRestoredApplication } from "../lib/restore-migration.mts"
import { verifyTemplateSync } from "../lib/template-sync.mts"

const config = (apps: AppsConfig["apps"]) => ({ schemaVersion: 1, apps })
async function fixture(
  t: import("node:test").TestContext,
  apps: AppsConfig["apps"] = { admin: { type: "admin", port: 5173 } },
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "browser-client-apps-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "apps"))
  await mkdir(join(root, "packages"))
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "fixture-root" }))
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n  - packages/*\n")
  await writeFile(join(root, "apps.config.json"), JSON.stringify(config(apps)))
  const applications: Record<string, unknown> = {}
  for (const [id, definition] of Object.entries(apps)) {
    const identity = { instanceId: `fixture-${id}`, type: definition.type, legacy: false, integrationVersion: 1 }
    applications[id] = identity
    await mkdir(join(root, "apps", id))
    await writeFile(join(root, "apps", id, "package.json"), JSON.stringify({ name: `@browser-client/${id}` }))
    await writeFile(join(root, "apps", id, "app-identity.json"), JSON.stringify(identity))
  }
  await writeFile(join(root, "template-versions.json"), JSON.stringify({ schemaVersion: 2, applications }))
  return root
}

test("application combinations include single clients, multiple instances and an explicit empty workspace", async (t) => {
  for (const apps of [
    {},
    { admin: { type: "admin", port: 5173 } },
    { site: { type: "web", port: 3000 } },
    { addon: { type: "extension", port: 5174 } },
    {
      website: { type: "web", port: 3000 },
      portal: { type: "web", port: 3001 },
      admin: { type: "admin", port: 5173 },
      operations: { type: "admin", port: 5175 },
      addon: { type: "extension", port: 5174 },
    },
  ] as AppsConfig["apps"][]) {
    const root = await fixture(t, apps)
    const found = await readApplications(root)
    assert.deepEqual(
      found.map((app) => app.id),
      Object.keys(apps),
    )
    for (const app of found) assert.equal(app.type, apps[app.id].type)
    assert.throws(() => selectApplications(found, "unknown"), /Unknown application/)
  }
})

test("Git exports retain workspace boundaries for an explicit empty application registry", async (t) => {
  const root = await fixture(t, {})
  const source = fileURLToPath(new URL("../../", import.meta.url))
  await writeFile(join(root, "apps/.gitkeep"), await readFile(join(source, "apps/.gitkeep")))
  await writeFile(join(root, "packages/.gitkeep"), "")
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", root, ...args], {
      encoding: "utf8",
      env,
    }).trim()
  git("init", "--quiet")
  git("add", "--all")
  const tree = git("write-tree")
  const archive = join(root, "source.tar")
  git("archive", "--output", archive, tree)
  const exported = join(root, "exported")
  await mkdir(exported)
  execFileSync("tar", ["-xf", archive, "-C", exported])
  assert.deepEqual(await readApplications(exported), [])
})

test("reinit keeps the registry bytes intact before generation", async (t) => {
  const root = await fixture(t)
  const before = await readFile(join(root, "apps.config.json"), "utf8")
  const baseline = await fingerprint(root)
  let observed = false
  await assert.rejects(
    runMaintenance(root, { kind: "reinit", ids: ["admin"] }, true, {
      boundary: async (name) => {
        if (name !== "candidate-configured") return
        const [id] = await readdir(join(root, ".reinit/staging"))
        assert.equal(await readFile(join(root, ".reinit/staging", id, "apps.config.json"), "utf8"), before)
        observed = true
        throw new Error("fixture stopped before generation")
      },
    }),
    /fixture stopped before generation/,
  )
  assert(observed)
  assert.equal(await fingerprint(root), baseline)
})

test("invalid maintenance timeout settings never acquire a lock and corrected settings can retry", async (t) => {
  const root = await fixture(t)
  const before = await fingerprint(root)
  const keys = ["REINIT_COMMAND_TIMEOUT_MS", "REINIT_BROWSER_TIMEOUT_MS"] as const
  const previous = keys.map((key) => process.env[key])
  try {
    for (const key of keys) delete process.env[key]
    for (const key of keys) {
      for (const value of ["invalid", "0", "2147483648"]) {
        process.env[key] = value
        await assert.rejects(runMaintenance(root, { kind: "reinit", ids: ["admin"] }, true), /positive integer/)
        assert.equal(await exists(join(root, ".reinit/lock")), false, `${key}=${value} left a lock`)
        assert.equal(await fingerprint(root), before)
        delete process.env[key]
      }
    }
    let reachedCandidate = false
    await assert.rejects(
      runMaintenance(root, { kind: "reinit", ids: ["admin"] }, true, {
        boundary(name) {
          if (name === "candidate-configured") {
            reachedCandidate = true
            throw new Error("fixture stopped before generation")
          }
        },
      }),
      /fixture stopped before generation/,
    )
    assert(reachedCandidate, "Correcting the settings did not unblock maintenance")
    assert.equal(await exists(join(root, ".reinit/lock")), false)
    assert.equal(await fingerprint(root), before)
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    })
  }
})

test("an occupied maintenance lock preserves its owner and does not leak cancellation listeners", async (t) => {
  const root = await fixture(t)
  const lock = join(root, ".reinit/lock")
  await mkdir(lock, { recursive: true })
  const owner = JSON.stringify({ id: "existing-operation", pid: process.pid })
  await writeFile(join(lock, "owner.json"), owner)
  const signals = ["SIGINT", "SIGTERM"] as const
  const listeners = signals.map((signal) => process.listenerCount(signal))
  await assert.rejects(runMaintenance(root, { kind: "reinit", ids: ["admin"] }, true), /Maintenance lock exists/)
  assert.equal(await readFile(join(lock, "owner.json"), "utf8"), owner)
  assert.deepEqual(
    signals.map((signal) => process.listenerCount(signal)),
    listeners,
  )
})

test("registry rejects ambiguous JSON, unknown fields, reserved names, path traversal and port conflicts", () => {
  for (const source of [
    '{"schemaVersion":1,"apps":{},"apps":{}}',
    '{"schemaVersion":1,"apps":{"admin":{"type":"admin","type":"web","port":5173}}}',
    JSON.stringify({ ...config({}), schemaVersion: 2 }),
    JSON.stringify({ ...config({}), enabled: true }),
    JSON.stringify(config({ "../outside": { type: "web", port: 3000 } })),
    JSON.stringify(config({ all: { type: "web", port: 3000 } })),
    JSON.stringify(config({ con: { type: "web", port: 3000 } })),
    JSON.stringify(config({ web: { type: "web", port: 3000 }, admin: { type: "admin", port: 3000 } })),
    '{"schemaVersion":1,"apps":{"admin":{"type":"unknown","port":5173}}}',
    '{"schemaVersion":1,"apps":{"admin":{"type":"admin","port":"5173"}}}',
    '{"schemaVersion":1,"apps":{"admin":{"type":"admin","port":0}}}',
    '{"schemaVersion":1,"apps":{"admin":{"type":"admin","port":5173,"enabled":false}}}',
  ])
    assert.throws(() => parseAppsConfig(source), source)
})

test("configuration omissions, type changes, missing identities and package-name drift fail closed", async (t) => {
  for (const change of ["omitted", "type", "identity", "package", "missing"]) {
    const root = await fixture(t)
    if (change === "omitted") await writeFile(join(root, "apps.config.json"), JSON.stringify(config({})))
    if (change === "type")
      await writeFile(join(root, "apps.config.json"), JSON.stringify(config({ admin: { type: "web", port: 5173 } })))
    if (change === "identity") await writeFile(join(root, "apps/admin/app-identity.json"), "{}")
    if (change === "package") await writeFile(join(root, "apps/admin/package.json"), '{"name":"different"}')
    if (change === "missing") await rm(join(root, "apps/admin"), { recursive: true })
    const before = await fingerprint(root)
    await assert.rejects(readApplications(root))
    assert.equal(await fingerprint(root), before)
  }
})

test("external workspaces remain present, while reverse references prevent application removal", async (t) => {
  const root = await fixture(t)
  await mkdir(join(root, "apps/custom"))
  const file = join(root, "apps/custom/package.json")
  await writeFile(file, JSON.stringify({ name: "external", dependencies: { alias: "workspace:@browser-client/admin@*" } }))
  const apps = await readApplications(root)
  assert.equal(apps.length, 1)
  await assert.rejects(assertRemovable(root, apps[0]), /still referenced/)
  assert.equal(JSON.parse(await readFile(file, "utf8")).name, "external")
})

test("source configuration symlinks and duplicate workspace package names are rejected", async (t) => {
  const root = await fixture(t)
  await mkdir(join(root, "packages/duplicate"))
  await writeFile(join(root, "packages/duplicate/package.json"), '{"name":"@browser-client/admin"}')
  await assert.rejects(readApplications(root), /duplicate workspace name/)
  await rm(join(root, "packages/duplicate"), { recursive: true })
  await rm(join(root, "apps/admin/app-identity.json"))
  await symlink(join(root, "template-versions.json"), join(root, "apps/admin/app-identity.json"))
  await assert.rejects(readApplications(root), /regular file/)
})

test("relative, absolute and URL local dependencies prevent removing a referenced application", async (t) => {
  const root = await fixture(t)
  const app = (await readApplications(root))[0]
  const path = join(root, "package.json")
  for (const specifier of [
    "file:apps/admin",
    "link:apps/admin",
    `file:${join(root, app.path)}`,
    `link:${join(root, app.path)}`,
    pathToFileURL(join(root, app.path)).href,
    "workspace:./apps/admin",
  ]) {
    await writeFile(path, JSON.stringify({ name: "fixture-root", dependencies: { alias: specifier } }))
    await assert.rejects(assertRemovable(root, app), /still referenced/, specifier)
  }
})

test("maintenance refuses symlinked state directories before generating or changing external files", async (t) => {
  for (const name of ["staging", "backups", "reports", "archives"]) {
    const root = await fixture(t)
    const external = join(root, "external")
    await mkdir(external)
    await writeFile(join(external, "keep.txt"), "private source")
    await mkdir(join(root, ".reinit"))
    await symlink(external, join(root, ".reinit", name))
    const before = await fingerprint(external)
    await assert.rejects(runMaintenance(root, { kind: "reinit", ids: ["admin"] }, true), /real directory/)
    assert.equal(await fingerprint(external), before)
    await assert.rejects(readFile(join(root, ".reinit/lock/owner.json")), /ENOENT/)
  }
})

test("browser coverage cannot pass with missing, duplicate, skipped, unknown or stale instance reports", () => {
  const good = {
    appId: "admin",
    status: "passed",
    sourceFingerprint: "baseline",
    accessibility: { status: "passed" as const, engine: "4.14.0", scans: 4, violations: 0 as const },
  }
  assert.doesNotThrow(() => verifyBrowserCoverage([], [], "baseline"))
  assert.doesNotThrow(() => verifyBrowserCoverage(["admin"], [good], "baseline"))
  for (const reports of [
    [],
    [good, good],
    [{ ...good, appId: "other" }],
    [{ ...good, status: "skipped" }],
    [{ ...good, sourceFingerprint: "old" }],
    [{ ...good, accessibility: undefined }],
    [{ ...good, accessibility: { ...good.accessibility, scans: 0 } }],
  ])
    assert.throws(() => verifyBrowserCoverage(["admin"], reports, "baseline"))
})

test("application archives are never candidates for normal reinit cleanup", async (t) => {
  const root = await fixture(t)
  const archive = join(root, ".reinit/archives/old/app")
  await mkdir(archive, { recursive: true })
  await writeFile(join(archive, "business.ts"), "preserve this application")
  const plan = await planCleanup(root, { keep: 1, days: 0 })
  assert(!plan.candidates.some((candidate) => candidate.path.includes("archives")))
  assert.equal(await readFile(join(archive, "business.ts"), "utf8"), "preserve this application")
})

test("real maintenance previews and invalid selectors do not alter project source", async (t) => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const runner = createCommandRunner({ cwd: root, timeoutMs: 30_000 })
  t.after(() => runner.close())
  const before = await fingerprint(root)
  const apps = await readApplications(root)
  let port = 60000
  while (apps.some((app) => app.port === port)) port--
  const previewId = `preview-${randomUUID().slice(0, 8)}`
  await runner.run(process.execPath, ["scripts/app.mts", "add", previewId, "--type", "web", "--port", String(port)])
  for (const args of [
    ["remove", "all"],
    ["dev", "all"],
    ["add", "portal", "--type=web=admin", "--port=3001"],
    ["add", "ui", "--type", "admin", "--port", "5298"],
  ])
    await assert.rejects(runner.run(process.execPath, ["scripts/app.mts", ...args]))
  assert.equal(await fingerprint(root), before)
})

test("maintenance rejects edits between planning and lock acquisition without overwriting them", async (t) => {
  const root = await fixture(t)
  await assert.rejects(
    runMaintenance(root, { kind: "reinit", ids: ["admin"] }, true, {
      boundary: async (name) => {
        if (name === "planned") await writeFile(join(root, "apps/admin/user.txt"), "concurrent edit")
      },
    }),
    /Workspace changed while planning/,
  )
  assert.equal(await readFile(join(root, "apps/admin/user.txt"), "utf8"), "concurrent edit")
  await assert.rejects(readFile(join(root, ".reinit/lock/owner.json")), /ENOENT/)
})

test("planning cannot commit a transient registry version even when its bytes are restored before locking", async (t) => {
  const root = await fixture(t)
  const path = join(root, "apps.config.json")
  const original = await readFile(path, "utf8")
  const before = await fingerprint(root)
  await assert.rejects(
    runMaintenance(root, { kind: "reinit", ids: ["admin"] }, true, {
      boundary: async (name) => {
        if (name === "baseline-read") await writeFile(path, JSON.stringify(config({ admin: { type: "admin", port: 5199 } })))
        if (name === "planned") await writeFile(path, original)
      },
    }),
    /inputs changed|configuration changed/,
  )
  assert.equal(await fingerprint(root), before)
  await assert.rejects(readFile(join(root, ".reinit/lock/owner.json")), /ENOENT/)
})

test("updatePnpmLockfile preserves pnpm 12 multi-document packageManagerDependencies while restoring importers", () => {
  const multiDoc = [
    "lockfileVersion: '9.0'",
    "importers:",
    "  .:",
    "    packageManagerDependencies:",
    "      '@pnpm/exe.darwin-arm64':",
    "        specifier: 12.29.0",
    "        version: 12.29.0",
    "---",
    "lockfileVersion: '9.0'",
    "settings:",
    "  autoInstallPeers: true",
    "importers:",
    "  .: {}",
    "",
  ].join("\n")
  const updated = updatePnpmLockfile<{ importers?: Record<string, unknown> }>(multiDoc, (main) => {
    main.importers ??= {}
    main.importers["apps/portal"] = { dependencies: { next: { specifier: "16.5.3", version: "16.5.3" } } }
  })
  assert.match(updated, /packageManagerDependencies/)
  assert.match(updated, /\n---\n/)
  const main = parsePnpmLockfile<{ importers: Record<string, unknown> }>(updated)
  assert.deepEqual(main.importers["apps/portal"], { dependencies: { next: { specifier: "16.5.3", version: "16.5.3" } } })
})

test("restoring pre-Batch-10 archives migrates build adapters, starter fixtures, and unmodified legacy extension policy without mutating the archive", async (t) => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
  const preB04Content = [
    'import { mountDomPageAgent } from "@browser-client/extension-sdk/dom-agent"',
    'import { PORT_NAME } from "@browser-client/extension-sdk/protocol"',
    'import { webOrigins } from "./bridge-policy.ts"',
    'import { editorCommit, editorIdentity, isRegisteredEditorTarget } from "./lib/editor-adapters.ts"',
    "",
    "// ISOLATED world only. No window.postMessage/CustomEvent bridge into page scripts.",
    "mountDomPageAgent({",
    "  connect() {",
    "    const port = chrome.runtime.connect({ name: PORT_NAME })",
    "    port.onDisconnect.addListener(() => {",
    "      try {",
    "        void chrome.runtime.lastError",
    "      } catch {",
    "        /* Extension context was reloaded. */",
    "      }",
    "    })",
    "    return port",
    "  },",
    "  autoConnectOrigins: webOrigins,",
    "  editorIdentity,",
    "  editorCommit,",
    "  // Registered editors require explicit editor.* grants rather than general page reads, screenshots, snapshots, or waits.",
    "  isProtectedTarget: (element) => element instanceof Element && isRegisteredEditorTarget(element),",
    "})",
    "",
  ].join("\n")

  const currentBg = await readFile(join(repoRoot, "templates/extension/src/bridge-background.ts"), "utf8")
  const preB04Bg = currentBg
    .replace(
      [
        'import { createBroker } from "@browser-client/extension-sdk/broker"',
        'import { createChromeEditorRuntime } from "@browser-client/extension-sdk/editor"',
        'import { BridgeError, PORT_NAME } from "@browser-client/extension-sdk/protocol"',
        'import { extensionAgentPolicy } from "./lib/agent-policy"',
        'import { readWorkspaceName, validateWorkspaceName } from "./lib/settings"',
        'import { createDynamicOriginStore } from "./lib/site-authorization"',
        'import { createViewportCapture } from "./lib/viewport-capture"',
      ].join("\n"),
      [
        'import { createBroker } from "@browser-client/extension-sdk/broker"',
        'import { BridgeError, PORT_NAME } from "@browser-client/extension-sdk/protocol"',
        'import { webMatches, webOrigins } from "./bridge-policy"',
        'import { readWorkspaceName, validateWorkspaceName } from "./lib/settings"',
        'import { createDynamicOriginStore } from "./lib/site-authorization"',
        'import { createViewportCapture } from "./lib/viewport-capture"',
        'import { createChromeEditorRuntime } from "@browser-client/extension-sdk/editor"',
        'import { editorAdapters } from "./lib/editor-adapters.ts"',
      ].join("\n"),
    )
    .replace("staticMatches: extensionAgentPolicy.staticMatches,", "staticMatches: webMatches,")
    .replace(
      "editor: createChromeEditorRuntime(extensionAgentPolicy.editorAdapters, chrome.scripting),",
      "editor: createChromeEditorRuntime(editorAdapters, chrome.scripting),",
    )
    .replace(
      [
        "  policy: {",
        "    extensionId: chrome.runtime.id,",
        "    origins: extensionAgentPolicy.staticOrigins,",
        "    incognito: chrome.extension.inIncognitoContext,",
        "  },",
      ].join("\n"),
      "  policy: { extensionId: chrome.runtime.id, origins: webOrigins, incognito: chrome.extension.inIncognitoContext },",
    )

  const scenarios = [
    {
      name: "web",
      id: "web",
      type: "web" as const,
      port: 3000,
      legacy: true,
      files: {
        "package.json": JSON.stringify({ name: "@browser-client/web", devDependencies: {} }, null, 2) + "\n",
        "next.config.ts":
          'import { withVerificationResources } from "../../scripts/lib/verification-resources.mts"\nexport default withVerificationResources({})\n',
        "browser-tests.config.mts":
          'import { verifyWebTemplate } from "../../scripts/lib/web-verification.mts"\nexport default { path: "/", verify: verifyWebTemplate }\n',
      },
      expectedConfig: { file: "next.config.ts", contains: "@browser-client/build-config/next" },
      expectedBrowserContains: "../../scripts/fixtures/starters/web.mts",
    },
    {
      name: "admin",
      id: "admin",
      type: "admin" as const,
      port: 5173,
      legacy: true,
      files: {
        "package.json": JSON.stringify({ name: "@browser-client/admin", devDependencies: {} }, null, 2) + "\n",
        "vite.config.ts":
          'import { applicationSettings, identityPlugin } from "../../scripts/lib/app-runtime.mts"\nexport { applicationSettings, identityPlugin }\n',
        "browser-tests.config.mts":
          'import { verifyClientPage } from "../../scripts/lib/client-page-verification.mts"\nimport { verifyAdminTemplates } from "../../scripts/lib/admin-verification.mts"\nexport { verifyClientPage, verifyAdminTemplates }\n',
      },
      expectedConfig: { file: "vite.config.ts", contains: "@browser-client/build-config/vite" },
      expectedBrowserContains: "../../scripts/fixtures/starters/admin.mts",
    },
    {
      name: "extension-legacy-unmodified",
      id: "extension",
      type: "extension" as const,
      port: 5174,
      legacy: true,
      starterSync: ["extension", "web"],
      files: {
        "package.json": JSON.stringify({ name: "@browser-client/extension", devDependencies: {} }, null, 2) + "\n",
        "vite.config.ts":
          'import { applicationSettings, crxWorkerUrlPlugin, identityPlugin } from "../../scripts/lib/app-runtime.mts"\nexport { applicationSettings, crxWorkerUrlPlugin, identityPlugin }\n',
        "browser-tests.config.mts": [
          'import { verifyEditorBridge } from "../../scripts/lib/editor-verification.mts"',
          'import { verifyExtensionBridge } from "../../scripts/lib/extension-bridge-verification.mts"',
          'import { verifyExtensionPage } from "../../scripts/lib/extension-verification.mts"',
          "export { verifyEditorBridge, verifyExtensionBridge, verifyExtensionPage }",
          "",
        ].join("\n"),
        "manifest.config.ts": await readFile(join(repoRoot, "templates/extension/manifest.config.ts"), "utf8"),
        "src/pages/connections.tsx": await readFile(join(repoRoot, "templates/extension/src/pages/connections.tsx"), "utf8"),
        "src/lib/editor-adapters.ts": "// Custom downstream editor adapter registration\nexport const editorAdapters = []\n",
        "src/content.ts": preB04Content,
        "src/bridge-background.ts": preB04Bg,
      },
      expectedConfig: { file: "vite.config.ts", contains: "@browser-client/build-config/vite" },
      expectedBrowserContains: [
        "../../scripts/fixtures/starters/editor.mts",
        "../../scripts/fixtures/starters/extension-bridge.mts",
        "../../scripts/fixtures/starters/extension.mts",
      ],
      expectPolicyMigrated: true,
      expectTemplateSyncPass: true,
      expectedSyncedPairs: 5,
    },
    {
      name: "extension-downstream-customized",
      id: "extension",
      type: "extension" as const,
      port: 5174,
      legacy: true,
      // Downstream repos omit package.json#browserClient.starterSync so customizing
      // extension policy/content never triggers upstream template-sync failures.
      files: {
        "package.json": JSON.stringify({ name: "@browser-client/extension", devDependencies: {} }, null, 2) + "\n",
        "vite.config.ts":
          'import { applicationSettings, crxWorkerUrlPlugin, identityPlugin } from "../../scripts/lib/app-runtime.mts"\nexport { applicationSettings, crxWorkerUrlPlugin, identityPlugin }\n',
        "browser-tests.config.mts":
          'import { verifyExtensionPage } from "../../scripts/lib/extension-verification.mts"\nexport { verifyExtensionPage }\n',
        "manifest.config.ts": await readFile(join(repoRoot, "templates/extension/manifest.config.ts"), "utf8"),
        "src/pages/connections.tsx": await readFile(join(repoRoot, "templates/extension/src/pages/connections.tsx"), "utf8"),
        "src/content.ts": `// Custom downstream content logic\n${preB04Content}`,
        "src/bridge-background.ts": preB04Bg,
      },
      expectedConfig: { file: "vite.config.ts", contains: "@browser-client/build-config/vite" },
      expectedBrowserContains: ["../../scripts/fixtures/starters/extension.mts"],
      expectPolicyMigrated: false,
      expectTemplateSyncPass: true,
      expectedSyncedPairs: 0,
    },
    {
      name: "extension-custom-instance",
      id: "addon",
      type: "extension" as const,
      port: 5214,
      legacy: false,
      starterSync: ["extension", "web"],
      files: {
        "package.json": JSON.stringify({ name: "@browser-client/addon", devDependencies: {} }, null, 2) + "\n",
        "vite.config.ts":
          'import { applicationSettings, crxWorkerUrlPlugin, identityPlugin } from "../../scripts/lib/app-runtime.mts"\nexport { applicationSettings, crxWorkerUrlPlugin, identityPlugin }\n',
        "browser-tests.config.mts":
          'import { verifyExtensionPage } from "../../scripts/lib/extension-verification.mts"\nexport { verifyExtensionPage }\n',
        "src/content.ts": `// Custom non-legacy extension content logic\n${preB04Content}`,
        "src/bridge-background.ts": preB04Bg,
      },
      expectedConfig: { file: "vite.config.ts", contains: "@browser-client/build-config/vite" },
      expectedBrowserContains: ["../../scripts/fixtures/starters/extension.mts"],
      expectPolicyMigrated: false,
      expectTemplateSyncPass: true,
      expectedSyncedPairs: 0,
    },
    {
      name: "extension-legacy-customized-guard",
      id: "extension",
      type: "extension" as const,
      port: 5174,
      legacy: true,
      starterSync: ["extension", "web"],
      files: {
        "package.json": JSON.stringify({ name: "@browser-client/extension", devDependencies: {} }, null, 2) + "\n",
        "vite.config.ts":
          'import { applicationSettings, crxWorkerUrlPlugin, identityPlugin } from "../../scripts/lib/app-runtime.mts"\nexport { applicationSettings, crxWorkerUrlPlugin, identityPlugin }\n',
        "browser-tests.config.mts":
          'import { verifyExtensionPage } from "../../scripts/lib/extension-verification.mts"\nexport { verifyExtensionPage }\n',
        "manifest.config.ts": await readFile(join(repoRoot, "templates/extension/manifest.config.ts"), "utf8"),
        "src/pages/connections.tsx": await readFile(join(repoRoot, "templates/extension/src/pages/connections.tsx"), "utf8"),
        "src/content.ts": `// Custom downstream content logic\n${preB04Content}`,
        "src/bridge-background.ts": preB04Bg,
      },
      expectedConfig: { file: "vite.config.ts", contains: "@browser-client/build-config/vite" },
      expectedBrowserContains: ["../../scripts/fixtures/starters/extension.mts"],
      expectPolicyMigrated: false,
      expectTemplateSyncPass: false,
    },
  ]

  for (const scenario of scenarios) {
    const root = await fixture(t, {})
    if (scenario.starterSync) {
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "fixture-root", browserClient: { starterSync: scenario.starterSync } }, null, 2) + "\n",
      )
    }
    await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n")
    await cp(join(repoRoot, ".prettierrc.json"), join(root, ".prettierrc.json"))
    await cp(join(repoRoot, "templates"), join(root, "templates"), { recursive: true })

    const archiveId = `legacy-${scenario.name}`
    const archiveDir = join(root, ".reinit/archives", archiveId)
    const archiveAppDir = join(archiveDir, "app")
    await mkdir(archiveAppDir, { recursive: true })
    const identity = {
      instanceId: `starter-${scenario.id}`,
      type: scenario.type,
      legacy: scenario.legacy,
      integrationVersion: 1,
    }
    await writeFile(join(archiveAppDir, "app-identity.json"), JSON.stringify(identity, null, 2) + "\n")
    for (const [relPath, contents] of Object.entries(scenario.files)) {
      const fullPath = join(archiveAppDir, relPath)
      await mkdir(join(fullPath, ".."), { recursive: true })
      await writeFile(fullPath, contents)
    }
    const archiveAppFingerprint = await fingerprint(archiveAppDir)
    await writeFile(
      join(archiveDir, "archive.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          archiveId,
          id: scenario.id,
          definition: { type: scenario.type, port: scenario.port },
          record: identity,
          fingerprint: archiveAppFingerprint,
          importer: { devDependencies: {} },
        },
        null,
        2,
      ) + "\n",
    )

    let inspectedStage = false
    await assert.rejects(
      runMaintenance(root, { kind: "restore", archive: archiveId }, true, {
        boundary: async (name) => {
          if (name !== "candidate-configured") return
          const [stageId] = await readdir(join(root, ".reinit/staging"))
          const stagedRoot = join(root, ".reinit/staging", stageId)
          const stagedApp = join(stagedRoot, "apps", scenario.id)
          const cfgSource = await readFile(join(stagedApp, scenario.expectedConfig.file), "utf8")
          assert(cfgSource.includes(scenario.expectedConfig.contains), `${scenario.name}: missing migrated build adapter`)
          assert.equal(cfgSource.includes("scripts/lib/"), false, `${scenario.name}: old scripts/lib import remained`)

          const manifest = JSON.parse(await readFile(join(stagedApp, "package.json"), "utf8")) as {
            devDependencies?: Record<string, string>
          }
          assert.equal(manifest.devDependencies?.["@browser-client/build-config"], "workspace:*")

          const btSource = await readFile(join(stagedApp, "browser-tests.config.mts"), "utf8")
          const expectedBrowserSpecifiers = Array.isArray(scenario.expectedBrowserContains)
            ? scenario.expectedBrowserContains
            : [scenario.expectedBrowserContains]
          for (const expectedSpecifier of expectedBrowserSpecifiers) {
            assert(
              btSource.includes(expectedSpecifier),
              `${scenario.name}: missing migrated starter fixture ${expectedSpecifier}`,
            )
          }
          assert.equal(
            btSource.includes("-verification.mts"),
            false,
            `${scenario.name}: old starter verification import remained`,
          )

          if (scenario.expectPolicyMigrated === true) {
            for (const rel of ["src/lib/agent-policy.ts", "src/content.ts", "src/bridge-background.ts"]) {
              const stagedBytes = await readFile(join(stagedApp, rel))
              const templateBytes = await readFile(join(repoRoot, "templates/extension", rel))
              assert.equal(
                stagedBytes.equals(templateBytes),
                true,
                `Unmodified legacy extension restore must migrate ${rel} to match templates/extension`,
              )
            }
            const customAdapters = await readFile(join(stagedApp, "src/lib/editor-adapters.ts"), "utf8")
            assert(
              customAdapters.includes("Custom downstream editor adapter registration"),
              "Legacy extension policy migration must preserve customized editor-adapters.ts",
            )
          } else if (scenario.expectPolicyMigrated === false) {
            assert.equal(await exists(join(stagedApp, "src/lib/agent-policy.ts")), false)
            const stagedContent = await readFile(join(stagedApp, "src/content.ts"), "utf8")
            assert(
              stagedContent.startsWith("// Custom "),
              "Customized extension src/content.ts must be preserved untouched during restore",
            )
          }

          // Run the actual template-sync check against the restored candidate stage.
          if (scenario.expectTemplateSyncPass === false) {
            await assert.rejects(verifyTemplateSync(stagedRoot), /Template drift detected|ENOENT/)
          } else {
            const syncResult = await verifyTemplateSync(stagedRoot)
            if (scenario.expectedSyncedPairs !== undefined) {
              assert.equal(syncResult.checkedPairs, scenario.expectedSyncedPairs)
            }
          }

          inspectedStage = true
          throw new Error("stop after verifying restored candidate migration")
        },
      }),
      /stop after verifying restored candidate migration/,
    )
    assert(inspectedStage, `${scenario.name}: restore never reached candidate-configured boundary`)
    assert.equal(
      await fingerprint(archiveAppDir),
      archiveAppFingerprint,
      `${scenario.name}: stored archive in .reinit/archives must remain immutable`,
    )
  }
})

function createCachedTypechecker(repoRoot: string) {
  const sourceFileCache = new Map<string, ts.SourceFile | undefined>()
  const textCache = new Map<string, string | undefined>()
  return function typecheckStagedApp(
    appDir: string,
    targetFiles: readonly string[],
    extraRootFiles: readonly string[] = [],
  ): ts.Diagnostic[] {
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      typeRoots: [join(repoRoot, "node_modules/@types"), join(repoRoot, "packages/ui/node_modules/@types")],
      types: ["chrome"],
      paths: {
        "@/*": [join(appDir, "src/*")],
        "@browser-client/ui/*": [join(repoRoot, "packages/ui/src/*")],
      },
    }
    const baseHost = ts.createCompilerHost(options)
    const isCacheableShared = (fileName: string) => fileName.includes("/node_modules/") || fileName.includes("\\node_modules\\")
    const host: ts.CompilerHost = {
      ...baseHost,
      readFile(fileName) {
        if (isCacheableShared(fileName)) {
          if (textCache.has(fileName)) return textCache.get(fileName)
          const value = baseHost.readFile(fileName)
          textCache.set(fileName, value)
          return value
        }
        return baseHost.readFile(fileName)
      },
      getSourceFile(fileName, languageVersion, onError, shouldCreate) {
        if (isCacheableShared(fileName)) {
          const key = `${languageVersion}:${fileName}`
          if (sourceFileCache.has(key)) return sourceFileCache.get(key)
          const sf = baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreate)
          sourceFileCache.set(key, sf)
          return sf
        }
        return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreate)
      },
    }
    const resolvedTargets = targetFiles.map((filePath) => resolve(appDir, filePath))
    const rootNames = [...new Set([...resolvedTargets, ...extraRootFiles.map((filePath) => resolve(appDir, filePath))])]
    const program = ts.createProgram({ rootNames, options, host })
    const diagnostics: ts.Diagnostic[] = []
    for (const target of resolvedTargets) {
      const sf = program.getSourceFile(target)
      assert(sf, `Expected SourceFile in TypeScript program: ${target}`)
      diagnostics.push(...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf))
    }
    return diagnostics
  }
}

function collectRuntimeImportsFrom(filePath: string, source: string, specifier: string): Set<string> {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const bindings = new Set<string>()
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (statement.moduleSpecifier.text !== specifier) continue
    const clause = statement.importClause
    if (!clause || clause.isTypeOnly) continue
    const named = clause.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const element of named.elements) {
      if (element.isTypeOnly) continue
      bindings.add(element.propertyName?.text ?? element.name.text)
    }
  }
  return bindings
}

test("restoring pre-476005d (f7551fd) starter archives migrates removed UI exports, extension vite.config.ts, and theme-init.js cleanly without depending on default apps/", async (t) => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
  const sha256 = (value: string) => createHash("sha256").update(value.replaceAll("\r\n", "\n")).digest("hex")

  // Reconstruct exact f7551fd starter files and assert their SHA-256 digests match the real historical commit.
  const f7551fdExtViteConfig = [
    'import { crx } from "@crxjs/vite-plugin"',
    'import manifest from "./manifest.config.ts"',
    'import tailwindcss from "@tailwindcss/vite"',
    'import { fileURLToPath, URL } from "node:url"',
    'import react from "@vitejs/plugin-react"',
    'import { defineConfig } from "vite"',
    'import { applicationSettings, identityPlugin } from "../../scripts/lib/app-runtime.mts"',
    "",
    "// https://vite.dev/config/",
    "const application = applicationSettings(import.meta.url)",
    "const port = application.port",
    "",
    "export default defineConfig(({ command, mode }) => ({",
    '  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },',
    '  server: { host: "127.0.0.1", port, strictPort: true, ws: { clientPort: port } },',
    '  build: { outDir: command === "serve" ? "dist-dev" : "dist" },',
    "  plugins: [",
    "    identityPlugin(application),",
    "    {",
    '      name: "browser-client:theme-bootstrap",',
    '      apply: "serve",',
    '      enforce: "pre",',
    "      resolveId(id) {",
    '        if (id === "/theme-init.js") {',
    '          return fileURLToPath(new URL("../../packages/ui/src/lib/theme-init.js", import.meta.url))',
    "        }",
    "      },",
    "    },",
    "    {",
    '      name: "browser-client:crx-worker-url",',
    '      apply: "serve",',
    "      transform(code, id) {",
    '        if (id.split("?")[0] !== "/@crx/client-worker") return',
    "        // Chromium 160+ enforces the WHATWG URL rule that mutating url.protocol",
    "        // from chrome-extension: to http:/https: is a no-op.",
    "        const rewritten = code.replace(",
    '          /const url = new URL\\(req\\.url\\);\\s*const requestHeaders = new Headers\\(req\\.headers\\);\\s*url\\.protocol = ("https?"|\'https?\') \\+ ":";\\s*url\\.host = "localhost";\\s*url\\.port = ("[^"]+"|\'[^\']+\');/,',
    '          "const parsedUrl = new URL(req.url);\\n  const url = new URL(`${parsedUrl.pathname}${parsedUrl.search}`, `${$1}://localhost:${$2}`);\\n  const requestHeaders = new Headers(req.headers);",',
    "        )",
    "        return rewritten === code ? undefined : { code: rewritten, map: null }",
    "      },",
    "    },",
    "    react(),",
    "    tailwindcss(),",
    '    ...(mode === "preview-ui" ? [] : [crx({ manifest })]),',
    "  ],",
    "}))",
    "",
  ].join("\n")
  assert.equal(sha256(f7551fdExtViteConfig), "bba921f8e10ca3b814eeed2a2fe40f02b1524b75b11ee90da395025f1ff336e5")

  const f7551fdThemeInit = [
    "// browser-client theme bootstrap. Source for the generated public/theme-init.js.",
    "// This classic external script also runs under the extension's strict MV3 CSP.",
    ";(() => {",
    '  let theme = "system"',
    "  const root = document.documentElement",
    "  const namespace = root.dataset?.appNamespace",
    '  const key = namespace ? `browser-client-theme:${namespace}` : "browser-client-theme"',
    "  try {",
    "    let saved = window.localStorage.getItem(key)",
    '    if (saved === null && namespace && root.dataset.appLegacy === "true") {',
    '      const legacy = window.localStorage.getItem("browser-client-theme")',
    '      if (["light", "dark", "system"].includes(legacy)) {',
    "        saved = legacy",
    "        try {",
    "          window.localStorage.setItem(key, legacy)",
    '          window.localStorage.removeItem("browser-client-theme")',
    "        } catch {",
    "          /* Retain the existing preference when storage is full. */",
    "        }",
    "      }",
    "    }",
    '    if (saved === "light" || saved === "dark") theme = saved',
    "  } catch {",
    "    // A blocked localStorage must not prevent the page from rendering.",
    "  }",
    '  const dark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches',
    '  root.classList.remove("light", "dark")',
    '  root.classList.add(theme === "system" ? (dark ? "dark" : "light") : theme)',
    "})()",
    "",
  ].join("\n")
  assert.equal(sha256(f7551fdThemeInit), "05e8b9ec0f7a04ee19f2382a04a9305ea7e889b4d0b1e644638d73cb39a1b24a")

  const f7551fdAdminHome = [
    'import { Link } from "react-router"',
    'import { buttonVariants } from "@browser-client/ui/components/button"',
    'import { ClientPage } from "@browser-client/ui/components/client-page"',
    "",
    "export default function HomePage() {",
    "  return (",
    "    <>",
    '      <ClientPage title="Overview" />',
    '      <nav aria-label="Admin templates" className="fixed inset-x-0 bottom-6 flex justify-center gap-3">',
    '        <Link to="/login" className={buttonVariants({ variant: "outline", size: "sm" })}>',
    "          Login template",
    "        </Link>",
    '        <Link to="/dashboard" className={buttonVariants({ variant: "outline", size: "sm" })}>',
    "          Dashboard template",
    "        </Link>",
    "      </nav>",
    "    </>",
    "  )",
    "}",
    "",
  ].join("\n")
  assert.equal(sha256(f7551fdAdminHome), "21100a5186fcfc58589ed6b776413c3339bd74faeb81259b52872b05570772f8")

  const f7551fdWebSiteHeader = (await readFile(join(repoRoot, "templates/web/src/components/site-header.tsx"), "utf8"))
    .replace('import { PROJECT_REPOSITORY_TITLE, PROJECT_REPOSITORY_URL } from "@/lib/project"\n', "")
    .replace("<RepositoryLink href={PROJECT_REPOSITORY_URL} title={PROJECT_REPOSITORY_TITLE} />", "<RepositoryLink />")
  assert.equal(sha256(f7551fdWebSiteHeader), "181cc5f8b93bef346152c9c801c7cf93d22cbe7b7d77c611c1a1ec634d7d4426")

  const f7551fdWebTemplatePage = (await readFile(join(repoRoot, "templates/web/src/app/page.tsx"), "utf8"))
    .replace(
      'import { SiteHeader } from "@/components/site-header"\nimport { PROJECT_REPOSITORY_URL } from "@/lib/project"',
      'import { repositoryUrl } from "@browser-client/ui/components/repository-link"\nimport { SiteHeader } from "@/components/site-header"',
    )
    .replace("href={`${PROJECT_REPOSITORY_URL}#readme`}", "href={`${repositoryUrl}#readme`}")
    .replace(
      [
        "          <ButtonLink",
        "            href={`${PROJECT_REPOSITORY_URL}#readme`}",
        '            target="_blank"',
        '            rel="noopener noreferrer"',
        '            variant="outline"',
        '            size="lg"',
        "          >",
      ].join("\n"),
      '          <ButtonLink href={`${repositoryUrl}#readme`} target="_blank" rel="noopener noreferrer" variant="outline" size="lg">',
    )
  assert.equal(sha256(f7551fdWebTemplatePage), "1b8419788a3eb628542ea9f15f0d437164f911a86ab60f90dfda56ab7476a8c4")

  const f7551fdWebPage = f7551fdWebTemplatePage
    .replace(
      '    description: "Shared components bring consistent styling and interactions to every page.",',
      '    description: "Shared components keep the web, admin, and extension experiences connected.",',
    )
    .replace(
      '          <span className="font-medium text-foreground">Browser Client</span>\n        </div>',
      '          <span className="font-medium text-foreground">Browser Client</span>\n          <span>Web, admin, and extension. One shared foundation.</span>\n        </div>',
    )
  assert.equal(sha256(f7551fdWebPage), "6980952bb0c05948722a68cb4f53d41d4e32ce3f19dfbfe3ced2ed3494e5f42b")

  const f7551fdExtOptions = (await readFile(join(repoRoot, "templates/extension/src/pages/options.tsx"), "utf8"))
    .replace('import { PROJECT_REPOSITORY_TITLE, PROJECT_REPOSITORY_URL } from "../lib/project"\n', "")
    .replace("<RepositoryLink href={PROJECT_REPOSITORY_URL} title={PROJECT_REPOSITORY_TITLE} />", "<RepositoryLink />")
  assert.equal(sha256(f7551fdExtOptions), "7d8311f1576e4d937adccb975806af66e9d5c8fa2b11f9c3b844835b76c562bd")

  const f7551fdExtPopup = (await readFile(join(repoRoot, "templates/extension/src/pages/popup.tsx"), "utf8"))
    .replace('import { PROJECT_REPOSITORY_TITLE, PROJECT_REPOSITORY_URL } from "../lib/project"\n', "")
    .replace("<RepositoryLink href={PROJECT_REPOSITORY_URL} title={PROJECT_REPOSITORY_TITLE} />", "<RepositoryLink />")
  assert.equal(sha256(f7551fdExtPopup), "858867bc169db1b21d4483071d32de32708876093a0be0dd6aa15d5de80d63e3")

  // Stage self-contained historical app trees seeded from templates/* + live packages/ui (zero dependency on apps/*).
  const stage = await realpath(await mkdtemp(join(tmpdir(), "browser-client-f7551fd-stage-")))
  t.after(() => rm(stage, { recursive: true, force: true }))
  await cp(join(repoRoot, ".prettierrc.json"), join(stage, ".prettierrc.json"))
  await cp(join(repoRoot, "templates"), join(stage, "templates"), { recursive: true })
  await mkdir(join(stage, "packages/ui/src/lib"), { recursive: true })
  await cp(join(repoRoot, "packages/ui/src/lib/theme-init.js"), join(stage, "packages/ui/src/lib/theme-init.js"))
  await symlink(
    join(repoRoot, "packages/ui/node_modules"),
    join(stage, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  )

  await cp(join(repoRoot, "templates/admin/src"), join(stage, "apps/admin/src"), { recursive: true })
  await cp(join(repoRoot, "templates/web/src"), join(stage, "apps/web/src"), { recursive: true })
  await cp(join(repoRoot, "templates/web/src"), join(stage, "apps/portal/src"), { recursive: true })
  await cp(join(repoRoot, "templates/extension/src"), join(stage, "apps/extension/src"), { recursive: true })
  // Remove src/lib/project.ts from staged historical apps so migration must recreate it.
  for (const appRel of ["apps/admin", "apps/web", "apps/portal", "apps/extension"]) {
    await rm(join(stage, appRel, "src/lib/project.ts"), { force: true })
  }

  const writeStaged = async (relPath: string, content: string) => {
    const full = join(stage, relPath)
    await mkdir(join(full, ".."), { recursive: true })
    await writeFile(full, content)
  }

  // Minimal ambient declarations for app-specific framework routers so this test passes in empty/extension-only compositions too.
  await writeStaged(
    "apps/admin/react-router-fixture.d.ts",
    'declare module "react-router" { export function Link(props: { to: string; className?: string; children?: unknown }): null }\n',
  )
  const nextLinkStub =
    'declare module "next/link" { export default function Link(props: { href: string; className?: string; children?: unknown }): null }\n'
  await writeStaged("apps/web/next-link-fixture.d.ts", nextLinkStub)
  await writeStaged("apps/portal/next-link-fixture.d.ts", nextLinkStub)
  await writeStaged("apps/admin/public/theme-init.js", f7551fdThemeInit)
  await writeStaged("apps/admin/src/pages/home.tsx", f7551fdAdminHome)
  await writeStaged("apps/web/src/components/site-header.tsx", f7551fdWebSiteHeader)
  await writeStaged("apps/web/src/app/page.tsx", f7551fdWebPage)
  await writeStaged("apps/portal/src/components/site-header.tsx", f7551fdWebSiteHeader)
  await writeStaged("apps/portal/src/app/page.tsx", f7551fdWebTemplatePage)
  await writeStaged(
    "apps/extension/package.json",
    JSON.stringify({ name: "@browser-client/extension", devDependencies: {} }) + "\n",
  )
  await writeStaged("apps/extension/vite.config.ts", f7551fdExtViteConfig)
  await writeStaged("apps/extension/public/theme-init.js", f7551fdThemeInit)
  await writeStaged("apps/extension/src/pages/options.tsx", f7551fdExtOptions)
  await writeStaged("apps/extension/src/pages/popup.tsx", f7551fdExtPopup)

  const typecheckStagedApp = createCachedTypechecker(repoRoot)

  // 1. Prove raw f7551fd files genuinely fail TypeScript compilation against live packages/ui.
  assert(
    typecheckStagedApp(join(stage, "apps/admin"), ["src/pages/home.tsx"], ["react-router-fixture.d.ts"]).some(
      (d) => d.code === 2307,
    ),
    "Raw f7551fd admin home.tsx should fail TS2307 on removed client-page module",
  )
  assert(
    typecheckStagedApp(
      join(stage, "apps/web"),
      ["src/components/site-header.tsx", "src/app/page.tsx"],
      ["next-link-fixture.d.ts"],
    ).some((d) => d.code === 2305 || d.code === 2741),
    "Raw f7551fd web files should fail TypeScript on removed repositoryUrl / required RepositoryLink href",
  )
  assert(
    typecheckStagedApp(join(stage, "apps/extension"), ["src/pages/options.tsx", "src/pages/popup.tsx"]).some(
      (d) => d.code === 2741,
    ),
    "Raw f7551fd extension options/popup should fail TS2741 on required RepositoryLink href",
  )

  // 2. Run migrateRestoredApplication on all staged f7551fd apps.
  const adminResult = await migrateRestoredApplication(stage, {
    id: "admin",
    type: "admin",
    port: 5173,
    path: "apps/admin",
    packageName: "@browser-client/admin",
    instanceId: "starter-admin",
    legacy: false,
    integrationVersion: 1,
  })
  const webResult = await migrateRestoredApplication(stage, {
    id: "web",
    type: "web",
    port: 3000,
    path: "apps/web",
    packageName: "@browser-client/web",
    instanceId: "starter-web",
    legacy: false,
    integrationVersion: 1,
  })
  const portalResult = await migrateRestoredApplication(stage, {
    id: "portal",
    type: "web",
    port: 3001,
    path: "apps/portal",
    packageName: "@browser-client/portal",
    instanceId: "starter-portal",
    legacy: false,
    integrationVersion: 1,
  })
  const extResult = await migrateRestoredApplication(stage, {
    id: "extension",
    type: "extension",
    port: 5174,
    path: "apps/extension",
    packageName: "@browser-client/extension",
    instanceId: "starter-extension",
    legacy: false,
    integrationVersion: 1,
  })

  assert.deepEqual(adminResult.warnings, [])
  assert.deepEqual(webResult.warnings, [])
  assert.deepEqual(portalResult.warnings, [])
  assert(portalResult.migratedFiles.includes("apps/portal/src/app/page.tsx"))
  assert(portalResult.migratedFiles.includes("apps/portal/src/lib/project.ts"))
  assert.deepEqual(extResult.warnings, [])

  // Verify migrated f7551fd extension vite.config.ts satisfies the full build-adapter import contract (R2-P1-03).
  const migratedExtVitePath = join(stage, "apps/extension/vite.config.ts")
  const migratedExtViteSource = await readFile(migratedExtVitePath, "utf8")
  assert.equal(migratedExtViteSource.includes("scripts/lib/"), false)
  assert.equal(migratedExtViteSource.includes("browser-client:crx-worker-url"), false)
  assert(migratedExtViteSource.includes("crxWorkerUrlPlugin()"))
  const runtimeBindings = collectRuntimeImportsFrom(
    migratedExtVitePath,
    migratedExtViteSource,
    "@browser-client/build-config/vite",
  )
  for (const required of ["applicationSettings", "identityPlugin", "crxWorkerUrlPlugin"]) {
    assert(runtimeBindings.has(required), `Migrated f7551fd extension vite.config.ts missing runtime import ${required}`)
  }
  const migratedExtManifest = JSON.parse(await readFile(join(stage, "apps/extension/package.json"), "utf8")) as {
    devDependencies?: Record<string, string>
  }
  assert.equal(migratedExtManifest.devDependencies?.["@browser-client/build-config"], "workspace:*")

  const canonicalThemeInit = await readFile(join(repoRoot, "packages/ui/src/lib/theme-init.js"))
  assert.equal((await readFile(join(stage, "apps/admin/public/theme-init.js"))).equals(canonicalThemeInit), true)
  assert.equal((await readFile(join(stage, "apps/extension/public/theme-init.js"))).equals(canonicalThemeInit), true)

  // 3. Prove ALL migrated f7551fd files compile cleanly (0 diagnostics) against live packages/ui!
  assert.deepEqual(
    typecheckStagedApp(join(stage, "apps/admin"), ["src/pages/home.tsx", "src/lib/project.ts"], ["react-router-fixture.d.ts"]),
    [],
  )
  assert.deepEqual(
    typecheckStagedApp(
      join(stage, "apps/web"),
      ["src/components/site-header.tsx", "src/app/page.tsx", "src/lib/project.ts"],
      ["next-link-fixture.d.ts"],
    ),
    [],
  )
  assert.deepEqual(
    typecheckStagedApp(
      join(stage, "apps/portal"),
      ["src/components/site-header.tsx", "src/app/page.tsx", "src/lib/project.ts"],
      ["next-link-fixture.d.ts"],
    ),
    [],
  )
  assert.deepEqual(
    typecheckStagedApp(join(stage, "apps/extension"), ["src/pages/options.tsx", "src/pages/popup.tsx", "src/lib/project.ts"]),
    [],
  )

  // 4. Prove customized pre-476005d callers are preserved untouched AND AST warnings are binding-aware (no false positives or misses).
  const customAdminHome = `// Custom downstream overview\n${f7551fdAdminHome}`
  const customWebPage = `// Custom downstream landing\n${f7551fdWebPage}`
  const customExtOptions = `// Custom downstream options\n${f7551fdExtOptions}`
  const customExtVite = `// Custom downstream vite config\n${f7551fdExtViteConfig}`
  await writeStaged("apps/custom-admin/src/pages/home.tsx", customAdminHome)
  await writeStaged(
    "apps/custom-admin/src/pages/local-link.tsx",
    "const RepositoryLink = () => null\nexport function LocalOnly() { return <RepositoryLink /> }\n",
  )
  await writeStaged(
    "apps/custom-admin/src/pages/for-of-shadow.tsx",
    [
      'import { RepositoryLink as Repo } from "@browser-client/ui/components/repository-link"',
      "export function render(list: Array<() => null>) {",
      "  for (const Repo of list) { void <Repo /> }",
      "}",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/pages/for-of-var-shadow.tsx",
    [
      'import { RepositoryLink as Repo } from "@browser-client/ui/components/repository-link"',
      "export function render() {",
      "  for (var Repo of [() => null]) {}",
      "  return <Repo />",
      "}",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/pages/switch-shadow.tsx",
    [
      'import { RepositoryLink as Repo } from "@browser-client/ui/components/repository-link"',
      "export function render(x: number) {",
      "  switch (x) {",
      "    case 1:",
      "      const Repo = () => null",
      "      void Repo",
      "      break",
      "    case 2:",
      "      return <Repo />",
      "  }",
      "}",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/pages/dynamic-link.tsx",
    [
      "export async function load() {",
      '  const { repositoryUrl, RepositoryLink: Repo } = await import("@browser-client/ui/components/repository-link")',
      "  return { repositoryUrl, el: <Repo /> }",
      "}",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/pages/dynamic-member.tsx",
    [
      "export async function load() {",
      '  const Repo = (await import("@browser-client/ui/components/repository-link")).RepositoryLink',
      "  return <Repo />",
      "}",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/pages/bracket-url.tsx",
    ['import * as M from "@browser-client/ui/components/repository-link"', 'export const u = M["repositoryUrl"]', ""].join(
      "\n",
    ),
  )
  await writeStaged(
    "apps/custom-admin/src/pages/hoisted-import.tsx",
    [
      "const { repositoryUrl, RepositoryLink: Repo } = M",
      "export const el = <Repo />",
      "export const u = repositoryUrl",
      'import * as M from "@browser-client/ui/components/repository-link"',
      "",
    ].join("\n"),
  )
  await writeStaged("apps/custom-admin/src/lib/barrel.ts", 'export * from "@browser-client/ui/components/repository-link"\n')
  await writeStaged(
    "apps/custom-admin/src/lib/barrel-consumer.ts",
    'import { repositoryUrl as url } from "./barrel"\nexport const project = url\n',
  )
  await writeStaged(
    "apps/custom-admin/src/lib/annotated-destruct.ts",
    [
      'import * as M from "@browser-client/ui/components/repository-link"',
      "const { repositoryUrl }: { repositoryUrl: string } = M",
      "export { repositoryUrl }",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/lib/url-config.ts",
    'import { repositoryUrl } from "@browser-client/ui/components/repository-link"\nexport const config = { url: repositoryUrl }\n',
  )
  await writeStaged(
    "apps/custom-admin/src/lib/url-display.ts",
    'import { config } from "./url-config"\nexport const display = config.url\n',
  )
  await writeStaged(
    "apps/custom-admin/src/lib/annotated-then.ts",
    'export const p = import("@browser-client/ui/components/repository-link").then(({ repositoryUrl }: { repositoryUrl: string }) => repositoryUrl)\n',
  )
  await writeStaged(
    "apps/custom-admin/src/lib/const-key-url.ts",
    [
      'import * as M from "@browser-client/ui/components/repository-link"',
      'const key = "repositoryUrl" as const',
      "export const url = M[key]",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/lib/for-of-destruct-url.ts",
    [
      'import * as M from "@browser-client/ui/components/repository-link"',
      "export const urls: string[] = []",
      "for (const { repositoryUrl } of [M]) urls.push(repositoryUrl)",
      "",
    ].join("\n"),
  )
  await writeStaged(
    "apps/custom-admin/src/pages/aliased-link.tsx",
    'import { RepositoryLink as Repo } from "@browser-client/ui/components/repository-link"\nexport function Aliased() { return <Repo /> }\n',
  )
  await writeStaged(
    "apps/custom-admin/src/pages/ns-link.tsx",
    'import * as RepoMod from "@browser-client/ui/components/repository-link"\nexport function Namespaced() { return <RepoMod.RepositoryLink /> }\n',
  )
  await writeStaged(
    "apps/custom-admin/src/lib/reexport.ts",
    'export { repositoryUrl } from "@browser-client/ui/components/repository-link"\nexport * from "@browser-client/ui/components/client-page"\n',
  )
  await writeStaged("apps/custom-web/src/app/page.tsx", customWebPage)
  await writeStaged("apps/custom-ext/vite.config.ts", customExtVite)
  await writeStaged("apps/custom-ext/src/pages/options.tsx", customExtOptions)

  const customAdminRes = await migrateRestoredApplication(stage, {
    id: "custom-admin",
    type: "admin",
    port: 5273,
    path: "apps/custom-admin",
    packageName: "@browser-client/custom-admin",
    instanceId: "custom-admin",
    legacy: false,
    integrationVersion: 1,
  })
  const customWebRes = await migrateRestoredApplication(stage, {
    id: "custom-web",
    type: "web",
    port: 3200,
    path: "apps/custom-web",
    packageName: "@browser-client/custom-web",
    instanceId: "custom-web",
    legacy: false,
    integrationVersion: 1,
  })
  const customExtRes = await migrateRestoredApplication(stage, {
    id: "custom-ext",
    type: "extension",
    port: 5274,
    path: "apps/custom-ext",
    packageName: "@browser-client/custom-ext",
    instanceId: "custom-ext",
    legacy: false,
    integrationVersion: 1,
  })

  assert.equal(await readFile(join(stage, "apps/custom-admin/src/pages/home.tsx"), "utf8"), customAdminHome)
  assert.equal(await readFile(join(stage, "apps/custom-web/src/app/page.tsx"), "utf8"), customWebPage)
  assert.equal(await readFile(join(stage, "apps/custom-ext/src/pages/options.tsx"), "utf8"), customExtOptions)
  assert(
    !customAdminRes.warnings.some((warning) => warning.includes("local-link.tsx")),
    `Unrelated local RepositoryLink component must not trigger a false-positive warning: ${JSON.stringify(customAdminRes.warnings)}`,
  )
  assert(
    !customAdminRes.warnings.some((warning) => warning.includes("for-of-shadow.tsx")),
    `for..of loop shadowing imported alias must not trigger a false-positive warning: ${JSON.stringify(customAdminRes.warnings)}`,
  )
  assert(
    !customAdminRes.warnings.some((warning) => warning.includes("for-of-var-shadow.tsx")),
    `function-scoped var shadowing imported alias must not trigger a false-positive warning: ${JSON.stringify(customAdminRes.warnings)}`,
  )
  assert(
    !customAdminRes.warnings.some((warning) => warning.includes("switch-shadow.tsx")),
    `switch block-scoped const shadowing imported alias must not trigger a false-positive warning: ${JSON.stringify(customAdminRes.warnings)}`,
  )
  assert(customAdminRes.warnings.some((warning) => warning.includes("dynamic-link.tsx") && warning.includes("repositoryUrl")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("dynamic-link.tsx") && warning.includes("href")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("dynamic-member.tsx") && warning.includes("href")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("bracket-url.tsx") && warning.includes("repositoryUrl")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("hoisted-import.tsx") && warning.includes("repositoryUrl")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("hoisted-import.tsx") && warning.includes("href")))
  assert(
    !customAdminRes.warnings.some((warning) => warning.includes("barrel.ts")),
    `Wildcard barrel re-export alone should not warn: ${JSON.stringify(customAdminRes.warnings)}`,
  )
  assert(customAdminRes.warnings.some((warning) => warning.includes("barrel-consumer.ts") && warning.includes("repositoryUrl")))
  assert(
    customAdminRes.warnings.some((warning) => warning.includes("annotated-destruct.ts") && warning.includes("repositoryUrl")),
  )
  assert(customAdminRes.warnings.some((warning) => warning.includes("url-config.ts") && warning.includes("repositoryUrl")))
  assert(
    !customAdminRes.warnings.some((warning) => warning.includes("url-display.ts")),
    `Downstream object property read must not inherit removed-export warning: ${JSON.stringify(customAdminRes.warnings)}`,
  )
  assert(customAdminRes.warnings.some((warning) => warning.includes("annotated-then.ts") && warning.includes("repositoryUrl")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("const-key-url.ts") && warning.includes("repositoryUrl")))
  assert(
    customAdminRes.warnings.some((warning) => warning.includes("for-of-destruct-url.ts") && warning.includes("repositoryUrl")),
  )
  assert(customAdminRes.warnings.some((warning) => warning.includes("home.tsx") && warning.includes("client-page")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("aliased-link.tsx") && warning.includes("href")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("ns-link.tsx") && warning.includes("href")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("reexport.ts") && warning.includes("repositoryUrl")))
  assert(customAdminRes.warnings.some((warning) => warning.includes("reexport.ts") && warning.includes("client-page")))
  assert(customWebRes.warnings.some((warning) => warning.includes("repositoryUrl")))
  assert(customExtRes.warnings.some((warning) => warning.includes("vite.config.ts") && warning.includes("crxWorkerUrlPlugin")))
  assert(customExtRes.warnings.some((warning) => warning.includes("options.tsx") && warning.includes("<RepositoryLink />")))
})
