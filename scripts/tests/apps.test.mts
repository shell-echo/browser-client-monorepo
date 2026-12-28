import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath, readdir, cp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseAppsConfig, readApplications, selectApplications, type AppsConfig } from "../lib/apps.mts"
import { verifyBrowserCoverage } from "../lib/browser-suite.mts"
import { assertRemovable, runMaintenance } from "../lib/maintenance.mts"
import { planCleanup } from "../clean-reinit.mts"
import { createCommandRunner } from "../lib/commands.mts"
import { exists, fingerprint } from "../lib/workspace.mts"
import { parsePnpmLockfile, updatePnpmLockfile } from "../lib/lockfile.mts"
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
      files: {
        "package.json": JSON.stringify({ name: "@browser-client/extension", devDependencies: {} }, null, 2) + "\n",
        "vite.config.ts":
          'import { applicationSettings, crxWorkerUrlPlugin, identityPlugin } from "../../scripts/lib/app-runtime.mts"\nexport { applicationSettings, crxWorkerUrlPlugin, identityPlugin }\n',
        "browser-tests.config.mts":
          'import { verifyExtensionPage } from "../../scripts/lib/extension-verification.mts"\nexport { verifyExtensionPage }\n',
        "manifest.config.ts": await readFile(join(repoRoot, "templates/extension/manifest.config.ts"), "utf8"),
        "src/pages/connections.tsx": await readFile(join(repoRoot, "templates/extension/src/pages/connections.tsx"), "utf8"),
        "src/lib/editor-adapters.ts": "// Custom downstream editor adapter registration\nexport const editorAdapters = []\n",
        "src/content.ts": preB04Content,
        "src/bridge-background.ts": preB04Bg,
      },
      expectedConfig: { file: "vite.config.ts", contains: "@browser-client/build-config/vite" },
      expectedBrowserContains: "../../scripts/fixtures/starters/extension.mts",
      expectPolicyMigrated: true,
      expectTemplateSyncPass: true,
      expectedSyncedPairs: 5,
    },
    {
      name: "extension-custom-instance",
      id: "addon",
      type: "extension" as const,
      port: 5214,
      legacy: false,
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
      expectedBrowserContains: "../../scripts/fixtures/starters/extension.mts",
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
      expectedBrowserContains: "../../scripts/fixtures/starters/extension.mts",
      expectPolicyMigrated: false,
      expectTemplateSyncPass: false,
    },
  ]

  for (const scenario of scenarios) {
    const root = await fixture(t, {})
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
          assert(btSource.includes(scenario.expectedBrowserContains), `${scenario.name}: missing migrated starter fixture`)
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
