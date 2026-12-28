import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path, { basename, dirname, join, resolve } from "node:path"
import semver from "semver"
import {
  browserAgentCapabilities,
  browserAgentDescriptor,
  browserAgentErrorCodes,
} from "../../packages/browser-agent/src/capabilities.mts"
import { browserAgentToolDefinitions } from "../../packages/browser-agent/src/tools.mts"
import { VERSION as PROTOCOL_VERSION } from "../../packages/extension-sdk/src/protocol.mts"
import { parsePnpmLockfile } from "./lockfile.mts"
import { createCommandRunner } from "./commands.mts"

export interface SdkPackageManifest {
  name: string
  version: string
  license?: string
  private?: boolean
  files?: string[]
  dependencies?: Record<string, string>
  exports?: Record<string, unknown>
  publishConfig?: {
    exports?: Record<string, { types: string; default: string }>
  }
}

export interface PackedSdkArtifact {
  name: string
  version: string
  file: string
  path: string
  sha256: string
  bytes: number
}

export interface SdkReleaseManifest {
  schemaVersion: 1
  version: string
  tag: string | null
  gitSha: string | null
  protocolVersion: number
  apiVersion: number
  toolchain: {
    node: string
    pnpm: string
    typescript: string
  }
  packages: Array<{
    name: string
    version: string
    file: string
    sha256: string
    bytes: number
  }>
}

export interface PackSdkOptions {
  outDir?: string
  tag?: string
  gitSha?: string
  verifyConsumer?: boolean
}

const SDK_PACKAGES = [
  { dir: "packages/browser-agent", name: "@browser-client/browser-agent", tarballPrefix: "browser-client-browser-agent" },
  { dir: "packages/extension-sdk", name: "@browser-client/extension-sdk", tarballPrefix: "browser-client-extension-sdk" },
] as const

const STRICT_TAG_PATTERN = /^sdk-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/

function pnpmInvocation(args: string[]): { command: string; args: string[] } {
  const execPath = process.env.npm_execpath
  if (execPath) {
    if (/\.[cm]?js$/i.test(execPath)) return { command: process.execPath, args: [execPath, ...args] }
    return { command: execPath, args }
  }
  return { command: process.platform === "win32" ? "pnpm.cmd" : "pnpm", args }
}

async function sha256File(filePath: string) {
  const bytes = await readFile(filePath)
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.byteLength,
  }
}

export async function verifySha256Sums(dir: string, expectedFiles?: readonly string[]) {
  const sumsPath = join(dir, "SHA256SUMS.txt")
  assert(!(await lstat(sumsPath)).isSymbolicLink(), `SHA256SUMS.txt cannot be a symbolic link: ${sumsPath}`)
  const content = await readFile(sumsPath, "utf8")
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  assert(lines.length > 0, "SHA256SUMS.txt is empty")
  const seen = new Set<string>()
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) {2}([^\s/\\]+)$/.exec(line)
    assert(match, `Invalid SHA256SUMS.txt entry: ${line}`)
    const [, expected, filename] = match
    assert(filename !== "." && filename !== ".." && !filename.includes(".."), `Unsafe filename in SHA256SUMS.txt: ${filename}`)
    assert(!seen.has(filename), `Duplicate filename in SHA256SUMS.txt: ${filename}`)
    seen.add(filename)
    const filePath = join(dir, filename)
    const stats = await lstat(filePath)
    assert(!stats.isSymbolicLink() && stats.isFile(), `Expected regular file for checksum entry: ${filename}`)
    const actual = (await sha256File(filePath)).sha256
    assert.equal(actual, expected, `SHA-256 mismatch for ${filename}`)
  }
  if (expectedFiles) {
    const expectedSet = new Set(expectedFiles)
    assert.equal(
      seen.size,
      expectedSet.size,
      `SHA256SUMS.txt entry count mismatch: expected ${expectedSet.size}, got ${seen.size}`,
    )
    for (const file of expectedSet) {
      assert(seen.has(file), `SHA256SUMS.txt is missing required entry: ${file}`)
    }
  }
}

function isEnoent(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT")
}

export async function lstatOrNull(target: string, lstatFn: typeof lstat = lstat) {
  try {
    return await lstatFn(target)
  } catch (error) {
    if (isEnoent(error)) return null
    throw error
  }
}

export function listAncestorPaths(resolvedPath: string, pathApi: Pick<typeof path, "parse" | "join" | "sep"> = path): string[] {
  const { root } = pathApi.parse(resolvedPath)
  const rest = resolvedPath.slice(root.length)
  const segments = rest.split(pathApi.sep).filter(Boolean)
  const ancestors: string[] = []
  let current = root
  for (const segment of segments) {
    current = pathApi.join(current, segment)
    ancestors.push(current)
  }
  return ancestors
}

async function isMacOsSystemRootSymlink(target: string) {
  if (process.platform !== "darwin") return false
  if (target !== "/var" && target !== "/tmp") return false
  const linkTarget = await readlink(target).catch(() => "")
  return linkTarget === `private${target}`
}

async function assertSafeOutputDirectory(outDir: string, repoRoot: string) {
  const resolvedOut = resolve(repoRoot, outDir)
  const ancestors = listAncestorPaths(resolvedOut)
  assert(ancestors.length > 0, `Output directory cannot be a filesystem root: ${resolvedOut}`)
  for (const current of ancestors) {
    const stats = await lstatOrNull(current)
    if (!stats) break
    if (stats.isSymbolicLink()) {
      if (await isMacOsSystemRootSymlink(current)) continue
      assert.fail(`Output path segment cannot be a symbolic link: ${current}`)
    }
    assert(stats.isDirectory(), `Output path segment must be a directory: ${current}`)
  }
}

export interface CommitFsOps {
  lstat: typeof lstat
  mkdir: typeof mkdir
  mkdtemp: typeof mkdtemp
  copyFile: typeof copyFile
  rename: typeof rename
  rm: typeof rm
}

const DEFAULT_COMMIT_OPS: CommitFsOps = { lstat, mkdir, mkdtemp, copyFile, rename, rm }

export async function commitStagedFiles(
  stagingDir: string,
  outDir: string,
  files: readonly string[],
  ops: CommitFsOps = DEFAULT_COMMIT_OPS,
) {
  const parentDir = dirname(outDir)
  await ops.mkdir(parentDir, { recursive: true })
  const outStats = await lstatOrNull(outDir, ops.lstat)
  if (!outStats) {
    const sameFsStage = await ops.mkdtemp(join(parentDir, ".browser-client-sdk-commit-"))
    try {
      for (const file of files) {
        await ops.copyFile(join(stagingDir, file), join(sameFsStage, file))
      }
      // Atomic single-directory commit when outDir does not yet exist.
      await ops.rename(sameFsStage, outDir)
      return
    } catch (error) {
      await ops.rm(sameFsStage, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  assert(!outStats.isSymbolicLink() && outStats.isDirectory(), `Output directory must be a real directory: ${outDir}`)

  // Pre-validate every destination file before touching anything in outDir.
  const preExisting = new Set<string>()
  for (const file of files) {
    const dest = join(outDir, file)
    const existing = await lstatOrNull(dest, ops.lstat)
    if (existing) {
      assert(!existing.isSymbolicLink(), `Output file cannot be a symbolic link: ${dest}`)
      assert(existing.isFile(), `Output destination must be a regular file: ${dest}`)
      preExisting.add(file)
    }
  }

  // Stage and back up inside outDir so renames stay on the exact same filesystem even for mount points.
  const workDir = await ops.mkdtemp(join(outDir, ".browser-client-sdk-commit-"))
  const sameFsStage = join(workDir, "stage")
  const backupDir = join(workDir, "backup")

  const backedUp: string[] = []
  const placed: string[] = []
  let keepBackup = false
  let failed = false
  try {
    await ops.mkdir(sameFsStage)
    await ops.mkdir(backupDir)
    for (const file of files) {
      await ops.copyFile(join(stagingDir, file), join(sameFsStage, file))
    }
    for (const file of files) {
      if (preExisting.has(file)) {
        await ops.rename(join(outDir, file), join(backupDir, file))
        backedUp.push(file)
      }
    }
    for (const file of files) {
      await ops.rename(join(sameFsStage, file), join(outDir, file))
      placed.push(file)
    }
  } catch (error) {
    failed = true
    const rollbackErrors: string[] = []
    const failedRemovals = new Set<string>()
    for (const file of placed.reverse()) {
      try {
        await ops.rm(join(outDir, file), { force: true })
      } catch (rmError) {
        failedRemovals.add(file)
        rollbackErrors.push(`remove ${file}: ${rmError instanceof Error ? rmError.message : String(rmError)}`)
      }
    }
    for (const file of backedUp.reverse()) {
      if (failedRemovals.has(file)) {
        keepBackup = true
        continue
      }
      try {
        await ops.rename(join(backupDir, file), join(outDir, file))
      } catch (restoreError) {
        keepBackup = true
        rollbackErrors.push(`restore ${file}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`)
      }
    }
    if (rollbackErrors.length > 0) {
      const causeMessage = error instanceof Error ? error.message : String(error)
      const suffix = keepBackup ? `; preserved backup at ${backupDir}` : ""
      throw new Error(
        `SDK commit failed (${causeMessage}) and rollback was incomplete (${rollbackErrors.join("; ")})${suffix}`,
        {
          cause: error,
        },
      )
    }
    throw error
  } finally {
    const cleanupTarget = keepBackup ? sameFsStage : workDir
    if (failed) {
      await ops.rm(cleanupTarget, { recursive: true, force: true }).catch(() => undefined)
    } else {
      await ops.rm(cleanupTarget, { recursive: true, force: true })
    }
  }
}

export async function readSdkManifests(repoRoot: string) {
  const manifests = await Promise.all(
    SDK_PACKAGES.map(async (pkg) => {
      const fullDir = join(repoRoot, pkg.dir)
      const manifest = JSON.parse(await readFile(join(fullDir, "package.json"), "utf8")) as SdkPackageManifest
      assert.equal(manifest.name, pkg.name, `Unexpected package name in ${pkg.dir}`)
      assert(!manifest.private, `Distributable SDK package must not be marked private: ${pkg.dir}`)
      assert(semver.valid(manifest.version), `Invalid semver version in ${pkg.dir}: ${manifest.version}`)
      assert(manifest.publishConfig?.exports, `Missing publishConfig.exports in ${pkg.dir}`)
      return { ...pkg, fullDir, manifest }
    }),
  )
  const [agent, sdk] = manifests
  assert.equal(
    agent.manifest.version,
    sdk.manifest.version,
    `SDK package versions must stay in lockstep: ${agent.manifest.version} !== ${sdk.manifest.version}`,
  )
  return { version: agent.manifest.version, agent, sdk, all: manifests }
}

async function verifyTarballContents(
  runner: ReturnType<typeof createCommandRunner>,
  tarballPath: string,
  expectedExports: Record<string, { types: string; default: string }>,
) {
  const listing = await runner.run("tar", ["-tzf", tarballPath], { capture: true })
  const entries = listing
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  assert(entries.includes("package/package.json"), `Missing package.json in ${basename(tarballPath)}`)
  assert(entries.includes("package/README.md"), `Missing README.md in ${basename(tarballPath)}`)
  assert(entries.includes("package/LICENSE"), `Missing LICENSE in ${basename(tarballPath)}`)
  for (const entry of entries) {
    assert(
      /^package\/(?:package\.json|README\.md|LICENSE|dist\/[a-z0-9-]+\.(?:d\.mts|mjs))$/.test(entry),
      `Unexpected file in SDK tarball ${basename(tarballPath)}: ${entry}`,
    )
  }
  const packedManifestRaw = await runner.run("tar", ["-xOf", tarballPath, "package/package.json"], { capture: true })
  const packedManifest = JSON.parse(packedManifestRaw) as SdkPackageManifest
  assert(!packedManifest.private, `Packed manifest must not set private: true in ${basename(tarballPath)}`)
  assert.deepEqual(
    packedManifest.exports,
    expectedExports,
    `Packed exports mismatch publishConfig.exports in ${basename(tarballPath)}`,
  )
  for (const [dep, spec] of Object.entries(packedManifest.dependencies ?? {})) {
    assert(!spec.startsWith("workspace:"), `Unresolved workspace protocol for ${dep} in ${basename(tarballPath)}: ${spec}`)
  }
  for (const target of Object.values(expectedExports)) {
    const jsEntry = `package/${target.default.replace(/^\.\//, "")}`
    const dtsEntry = `package/${target.types.replace(/^\.\//, "")}`
    assert(entries.includes(jsEntry), `Missing exported JS file ${jsEntry} in ${basename(tarballPath)}`)
    assert(entries.includes(dtsEntry), `Missing exported declaration file ${dtsEntry} in ${basename(tarballPath)}`)
  }
}

export async function verifyIsolatedPnpmConsumer(
  repoRoot: string,
  artifacts: { agent: PackedSdkArtifact; sdk: PackedSdkArtifact },
) {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "browser-client-sdk-install-")))
  try {
    const vendorDir = join(workDir, "vendor")
    const storeDir = join(workDir, ".pnpm-store")
    const consumerDir = join(workDir, "consumer")
    await mkdir(vendorDir, { recursive: true })
    await mkdir(storeDir, { recursive: true })
    await mkdir(consumerDir, { recursive: true })

    const agentVendor = join(vendorDir, artifacts.agent.file)
    const sdkVendor = join(vendorDir, artifacts.sdk.file)
    await writeFile(agentVendor, await readFile(artifacts.agent.path))
    await writeFile(sdkVendor, await readFile(artifacts.sdk.path))

    const agentSpec = `file:../vendor/${artifacts.agent.file}`
    const sdkSpec = `file:../vendor/${artifacts.sdk.file}`

    await writeFile(
      join(consumerDir, "package.json"),
      JSON.stringify(
        {
          name: "isolated-sdk-consumer",
          private: true,
          type: "module",
          dependencies: {
            "@browser-client/browser-agent": agentSpec,
            "@browser-client/extension-sdk": sdkSpec,
          },
        },
        null,
        2,
      ),
    )
    // Bind transitive @browser-client/browser-agent resolution to the exact verified tarball
    // so pnpm never falls back to any external registry.
    await writeFile(join(consumerDir, "pnpm-workspace.yaml"), `overrides:\n  "@browser-client/browser-agent": "${agentSpec}"\n`)
    await writeFile(join(consumerDir, ".npmrc"), "ignore-scripts=true\n")

    const consumerRunner = createCommandRunner({ cwd: consumerDir, timeoutMs: 60_000 })
    try {
      // 1. Real offline pnpm install (no network, no lifecycle scripts).
      const installCmd = pnpmInvocation(["install", "--offline", "--ignore-scripts", "--store-dir", storeDir])
      await consumerRunner.run(installCmd.command, installCmd.args)

      // Parse lockfile structurally to verify both direct and transitive SDK resolutions
      // bind strictly to the local tarballs with zero external registry references.
      const lockfileRaw = await readFile(join(consumerDir, "pnpm-lock.yaml"), "utf8")
      const lockfile = parsePnpmLockfile<{
        overrides?: Record<string, string>
        importers?: Record<string, { dependencies?: Record<string, { specifier: string; version: string }> }>
        packages?: Record<string, { resolution?: { tarball?: string } }>
        snapshots?: Record<string, { dependencies?: Record<string, string> }>
      }>(lockfileRaw)
      assert.equal(lockfile.overrides?.["@browser-client/browser-agent"], agentSpec)
      const rootDeps = lockfile.importers?.["."]?.dependencies
      assert.equal(rootDeps?.["@browser-client/browser-agent"]?.specifier, agentSpec)
      assert.equal(rootDeps?.["@browser-client/extension-sdk"]?.specifier, sdkSpec)
      assert.equal(rootDeps?.["@browser-client/browser-agent"]?.version, agentSpec)
      assert.equal(rootDeps?.["@browser-client/extension-sdk"]?.version, sdkSpec)

      const packageEntries = Object.entries(lockfile.packages ?? {})
      assert.equal(packageEntries.length, 2, `Expected exactly 2 locked packages, got ${packageEntries.length}`)
      for (const [pkgKey, meta] of packageEntries) {
        const tarball = meta?.resolution?.tarball ?? ""
        assert(tarball.startsWith("file:../vendor/"), `Unexpected non-local tarball resolution for ${pkgKey}: ${tarball}`)
        assert(!/^https?:\/\//i.test(tarball), `External registry URL not allowed in lockfile: ${tarball}`)
      }

      const snapshotEntries = Object.entries(lockfile.snapshots ?? {})
      assert.equal(snapshotEntries.length, 2, `Expected exactly 2 locked snapshots, got ${snapshotEntries.length}`)
      const sdkSnapshot = snapshotEntries.find(([key]) => key.startsWith("@browser-client/extension-sdk@"))
      assert(sdkSnapshot, "Lockfile snapshots missing @browser-client/extension-sdk")
      assert.equal(sdkSnapshot[1]?.dependencies?.["@browser-client/browser-agent"], agentSpec)

      // Verify packed extension-sdk manifest resolved workspace:* to the exact version and dist exports.
      const installedSdkManifest = JSON.parse(
        await readFile(join(consumerDir, "node_modules/@browser-client/extension-sdk/package.json"), "utf8"),
      ) as {
        dependencies: Record<string, string>
        exports: Record<string, { types: string; default: string }>
      }
      assert.equal(installedSdkManifest.dependencies["@browser-client/browser-agent"], artifacts.agent.version)
      assert.equal(installedSdkManifest.exports["."].default, "./dist/client.mjs")

      // 2. Delete node_modules and prove deterministic frozen-lockfile offline reinstall works.
      await rm(join(consumerDir, "node_modules"), { recursive: true, force: true })
      const frozenCmd = pnpmInvocation([
        "install",
        "--frozen-lockfile",
        "--offline",
        "--ignore-scripts",
        "--store-dir",
        storeDir,
      ])
      await consumerRunner.run(frozenCmd.command, frozenCmd.args)

      // 3. Plain Node.js ESM runtime smoke test across all 13 public subpaths (no TS loader, no workspace aliases).
      // Independent public contract baseline catches accidental deletions in source exports before packing.
      const requiredPublicCapabilities = [
        "workspace.read",
        "page.read",
        "page.observe",
        "page.click",
        "page.scroll",
        "page.type",
        "page.keypress",
        "page.navigate",
        "page.wait",
        "tabs.read",
        "tabs.control",
        "editor.state.read",
        "editor.selection.read",
        "editor.content.read",
        "editor.content.insert",
        "editor.content.replace",
      ] as const
      const requiredPublicToolNames = [
        "browser_bridge_info",
        "browser_workspace_get",
        "browser_page_read",
        "browser_page_observe",
        "browser_page_click",
        "browser_page_scroll",
        "browser_page_type",
        "browser_page_keypress",
        "browser_page_navigate",
        "browser_page_wait",
        "browser_tabs_list",
        "browser_tabs_focus",
        "browser_tabs_open",
        "browser_editor_state_read",
        "browser_editor_selection_read",
        "browser_editor_content_read",
        "browser_editor_content_insert",
        "browser_editor_content_replace",
      ] as const
      const requiredPublicErrorCodes = [
        "ACTION_FAILED",
        "ADAPTER_NOT_FOUND",
        "ADAPTER_VERSION_UNSUPPORTED",
        "BUSY",
        "CANCELLED",
        "CLOSED",
        "CONFIGURATION",
        "CONFIRMATION_REQUIRED",
        "DISCONNECTED",
        "DOCUMENT_CHANGED",
        "DUPLICATE",
        "EDITOR_NOT_READY",
        "EDITOR_RESULT_UNKNOWN",
        "EDITOR_WRITE_DECLINED",
        "ELEMENT_STALE",
        "EXPIRED",
        "FORBIDDEN",
        "INTERNAL",
        "INVALID_INPUT",
        "NOT_AUTHORIZED",
        "NOT_EDITABLE",
        "NO_TEXT_TARGET",
        "PAGE_CHANGED",
        "PAGE_UNAVAILABLE",
        "PAUSED",
        "PAYLOAD_TOO_LARGE",
        "PROTOCOL",
        "RATE_LIMITED",
        "REVISION_CONFLICT",
        "SELECTION_CONFLICT",
        "SENSITIVE_FIELD",
        "TAB_CHANGED",
        "TAB_NOT_ACTIVE",
        "TARGET_NOT_FOUND",
        "TIMEOUT",
        "UNAVAILABLE",
        "UNKNOWN_TOOL",
        "UNSUPPORTED",
      ] as const
      const expectedCapabilities = [...browserAgentCapabilities]
      const expectedToolNames = browserAgentToolDefinitions.map((tool) => tool.name)
      const expectedErrorCodes = [...browserAgentErrorCodes]
      assert.equal(new Set(expectedCapabilities).size, expectedCapabilities.length, "Duplicate capability in source contract")
      assert.equal(new Set(expectedToolNames).size, expectedToolNames.length, "Duplicate tool name in source contract")
      assert.equal(new Set(expectedErrorCodes).size, expectedErrorCodes.length, "Duplicate error code in source contract")
      assert.deepEqual(
        [...expectedCapabilities].sort(),
        [...requiredPublicCapabilities].sort(),
        "Source capabilities drifted from independent public contract baseline",
      )
      assert.deepEqual(
        [...expectedToolNames].sort(),
        [...requiredPublicToolNames].sort(),
        "Source tool catalog drifted from independent public contract baseline",
      )
      assert.deepEqual(
        [...expectedErrorCodes].sort(),
        [...requiredPublicErrorCodes].sort(),
        "Source error codes drifted from independent public contract baseline",
      )
      await writeFile(
        join(consumerDir, "smoke.mjs"),
        `import assert from "node:assert/strict"
import {
  browserAgentDescriptor,
  browserAgentErrorCodes,
  createLangChainBrowserAgentTools,
  createMcpBrowserAgentTools,
  formatSafeErrorSummary,
} from "@browser-client/browser-agent"
import { browserAgentCapabilities } from "@browser-client/browser-agent/capabilities"
import { editorLimits } from "@browser-client/browser-agent/editor"
import { createOpenAiBrowserAgentTools } from "@browser-client/browser-agent/tools"
import { bridgeErrorCodes, createClient, isBridgeErrorCode } from "@browser-client/extension-sdk"
import { VERSION } from "@browser-client/extension-sdk/protocol"
import { createBroker } from "@browser-client/extension-sdk/broker"
import { createPageAgent } from "@browser-client/extension-sdk/agent"
import { createDomPageHandlers, mountDomPageAgent } from "@browser-client/extension-sdk/dom-agent"
import { createEditorRuntime } from "@browser-client/extension-sdk/editor"
import { createBrowserAgentClient, classifyBridgeError } from "@browser-client/extension-sdk/high-level"
import { createPagePrivacyPolicy } from "@browser-client/extension-sdk/page-policy"
import { createMemoryBridgeHarness } from "@browser-client/extension-sdk/testing"

assert.equal(browserAgentDescriptor.apiVersion, ${browserAgentDescriptor.apiVersion})
assert.equal(browserAgentDescriptor.authorization, "document-scoped")
assert.deepEqual(browserAgentDescriptor.authorizationModels, {
  web: "document-scoped",
  native: "host-capability-scoped",
  ui: "extension-management",
})
const expectedCapabilities = ${JSON.stringify(expectedCapabilities)}
const requiredCapabilities = ${JSON.stringify(requiredPublicCapabilities)}
const expectedErrorCodes = ${JSON.stringify(expectedErrorCodes)}
const requiredErrorCodes = ${JSON.stringify(requiredPublicErrorCodes)}
assert.deepEqual([...browserAgentDescriptor.capabilities], expectedCapabilities)
assert.deepEqual([...browserAgentCapabilities], expectedCapabilities)
assert.equal(new Set(browserAgentCapabilities).size, browserAgentCapabilities.length)
assert.deepEqual([...browserAgentCapabilities].sort(), [...requiredCapabilities].sort())
assert.deepEqual([...browserAgentErrorCodes], expectedErrorCodes)
assert.deepEqual([...bridgeErrorCodes], expectedErrorCodes)
assert.equal(new Set(browserAgentErrorCodes).size, browserAgentErrorCodes.length)
assert.deepEqual([...browserAgentErrorCodes].sort(), [...requiredErrorCodes].sort())
assert.equal(isBridgeErrorCode("PAUSED"), true)
assert.equal(isBridgeErrorCode("CUSTOM_UNLISTED"), false)
assert.deepEqual(formatSafeErrorSummary(new Error("raw internal secret")), {
  code: "UNKNOWN",
  message: "Browser Agent tool failed",
})
assert.deepEqual(formatSafeErrorSummary({ code: "INTERNAL", message: "forged" }), {
  code: "UNKNOWN",
  message: "Browser Agent tool failed",
})
assert.deepEqual(
  formatSafeErrorSummary(
    Object.assign(new Error("forged-symbol"), {
      code: "PAUSED",
      [Symbol.for("browser-client.structured-error")]: true,
    }),
  ),
  {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  },
)
assert.equal(editorLimits.inputChars, 4096)
const expectedToolNames = ${JSON.stringify(expectedToolNames)}
const requiredToolNames = ${JSON.stringify(requiredPublicToolNames)}
const mcpTools = createMcpBrowserAgentTools()
const openAiTools = createOpenAiBrowserAgentTools()
const langChainTools = createLangChainBrowserAgentTools(async () => ({}))
assert.equal(new Set(mcpTools.map((tool) => tool.name)).size, mcpTools.length)
assert.deepEqual(mcpTools.map((tool) => tool.name).sort(), [...requiredToolNames].sort())
assert.deepEqual(mcpTools.map((tool) => tool.name), expectedToolNames)
assert.deepEqual(openAiTools.map((tool) => tool.function.name), expectedToolNames)
assert.deepEqual(langChainTools.map((tool) => tool.name), expectedToolNames)
assert.equal(typeof createClient, "function")
assert.equal(VERSION, ${PROTOCOL_VERSION})
assert.equal(typeof createBroker, "function")
assert.equal(typeof createPageAgent, "function")
assert.equal(typeof createDomPageHandlers, "function")
assert.equal(typeof mountDomPageAgent, "function")
assert.equal(typeof createEditorRuntime, "function")
const policy = createPagePrivacyPolicy()
assert.equal(policy.requiresConfirmation(null), false)
assert.equal(classifyBridgeError(new Error("x")).category, "unknown")
const harness = createMemoryBridgeHarness({ workspaceName: "Packed SDK" })
try {
  const client = createBrowserAgentClient(harness.client())
  await harness.approve(client.raw, ["workspace.read"])
  assert.deepEqual(await client.workspace.get(), { name: "Packed SDK" })
  assert(client.diagnostics().completedRequests >= 2)
} finally {
  harness.close()
}
`,
      )
      await consumerRunner.run(process.execPath, ["smoke.mjs"])

      // 4. Strict TypeScript check with skipLibCheck: false across all 13 public subpaths:
      //    - NodeNext with DOM (standard web/extension consumer)
      //    - Bundler with DOM (Vite/Next consumer)
      //    - Pure NodeNext without DOM Element (minimal AbortSignal ambient)
      //    - Real @types/node NodeNext without DOM (standard Node.js host/MCP consumer)
      await writeFile(
        join(consumerDir, "node-signal.d.ts"),
        `interface AbortSignal {
  readonly aborted: boolean
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: "abort", listener: () => void): void
}
`,
      )
      await writeFile(
        join(consumerDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              target: "ES2023",
              lib: ["ES2023", "DOM", "DOM.Iterable"],
              module: "NodeNext",
              moduleResolution: "NodeNext",
              skipLibCheck: false,
              noEmit: true,
            },
            include: ["types-check.ts"],
          },
          null,
          2,
        ),
      )
      await writeFile(
        join(consumerDir, "tsconfig.node-only.json"),
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              target: "ES2023",
              lib: ["ES2023"],
              module: "NodeNext",
              moduleResolution: "NodeNext",
              skipLibCheck: false,
              noEmit: true,
            },
            include: ["node-signal.d.ts", "types-check.ts"],
          },
          null,
          2,
        ),
      )
      await writeFile(
        join(consumerDir, "tsconfig.node-types.json"),
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              target: "ES2023",
              lib: ["ES2023"],
              module: "NodeNext",
              moduleResolution: "NodeNext",
              typeRoots: [join(repoRoot, "node_modules/@types")],
              types: ["node"],
              skipLibCheck: false,
              noEmit: true,
            },
            include: ["types-check.ts"],
          },
          null,
          2,
        ),
      )
      await writeFile(
        join(consumerDir, "tsconfig.bundler.json"),
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              target: "ES2023",
              lib: ["ES2023", "DOM", "DOM.Iterable"],
              module: "ESNext",
              moduleResolution: "Bundler",
              skipLibCheck: false,
              noEmit: true,
            },
            include: ["types-check.ts"],
          },
          null,
          2,
        ),
      )
      await writeFile(
        join(consumerDir, "types-check.ts"),
        `import * as agentRoot from "@browser-client/browser-agent"
import * as agentCaps from "@browser-client/browser-agent/capabilities"
import * as agentEditor from "@browser-client/browser-agent/editor"
import * as agentTools from "@browser-client/browser-agent/tools"
import * as sdkRoot from "@browser-client/extension-sdk"
import * as sdkProtocol from "@browser-client/extension-sdk/protocol"
import * as sdkBroker from "@browser-client/extension-sdk/broker"
import * as sdkAgent from "@browser-client/extension-sdk/agent"
import * as sdkDomAgent from "@browser-client/extension-sdk/dom-agent"
import * as sdkEditor from "@browser-client/extension-sdk/editor"
import * as sdkPolicy from "@browser-client/extension-sdk/page-policy"
import * as sdkHighLevel from "@browser-client/extension-sdk/high-level"
import * as sdkTesting from "@browser-client/extension-sdk/testing"

const legacyDescriptor: agentRoot.BrowserAgentDescriptor = {
  apiVersion: 1,
  capabilities: [],
  transports: ["chrome-port"],
  authorization: "document-scoped",
}
const authModels: agentRoot.BrowserAgentAuthorizationModels = agentRoot.browserAgentDescriptor.authorizationModels
const errorCode: agentRoot.BrowserAgentErrorCode = agentRoot.browserAgentErrorCodes[0]
const bridgeCode: sdkRoot.BridgeErrorCode = sdkProtocol.bridgeErrorCodes[0]
const safeSummary: agentRoot.SafeBrowserAgentErrorSummary = agentRoot.formatSafeErrorSummary(new Error("hidden"))

export const verified = [
  legacyDescriptor.apiVersion,
  agentRoot.browserAgentDescriptor.apiVersion,
  authModels.native,
  errorCode,
  bridgeCode,
  safeSummary.code,
  agentCaps.browserAgentCapabilities.length,
  agentEditor.editorLimits.inputChars,
  agentTools.createMcpBrowserAgentTools().length,
  typeof sdkRoot.createClient,
  typeof sdkRoot.isBridgeErrorCode,
  sdkProtocol.VERSION,
  typeof sdkBroker.createBroker,
  typeof sdkAgent.createPageAgent,
  typeof sdkDomAgent.createDomPageHandlers,
  typeof sdkDomAgent.mountDomPageAgent,
  typeof sdkEditor.createEditorRuntime,
  typeof sdkPolicy.createPagePrivacyPolicy,
  typeof sdkHighLevel.createBrowserAgentClient,
  typeof sdkTesting.createMemoryBridgeHarness,
]
`,
      )
      const tscBin = join(repoRoot, "node_modules/typescript/bin/tsc")
      await consumerRunner.run(process.execPath, [tscBin, "-p", join(consumerDir, "tsconfig.json")])
      await consumerRunner.run(process.execPath, [tscBin, "-p", join(consumerDir, "tsconfig.node-only.json")])
      await consumerRunner.run(process.execPath, [tscBin, "-p", join(consumerDir, "tsconfig.node-types.json")])
      await consumerRunner.run(process.execPath, [tscBin, "-p", join(consumerDir, "tsconfig.bundler.json")])
    } finally {
      await consumerRunner.close()
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

export async function packSdkRelease(repoRoot: string, options: PackSdkOptions = {}) {
  const { version, agent, sdk } = await readSdkManifests(repoRoot)
  if (options.tag !== undefined) {
    const match = STRICT_TAG_PATTERN.exec(options.tag)
    assert(match, `Invalid SDK release tag format (expected sdk-vX.Y.Z): ${options.tag}`)
    assert.equal(match[1], version, `Release tag ${options.tag} does not match lockstep SDK package version ${version}`)
  }
  if (options.gitSha !== undefined) {
    assert(GIT_SHA_PATTERN.test(options.gitSha), `Invalid 40-character commit SHA: ${options.gitSha}`)
  }

  const createdDefaultOutDir = !options.outDir
  const outDir = options.outDir
    ? resolve(repoRoot, options.outDir)
    : await realpath(await mkdtemp(join(tmpdir(), "browser-client-sdk-pack-")))
  await assertSafeOutputDirectory(outDir, repoRoot)

  // Pack and verify everything in an exclusive staging directory before committing to outDir.
  const stagingDir = await realpath(await mkdtemp(join(tmpdir(), "browser-client-sdk-stage-")))
  const runner = createCommandRunner({ cwd: repoRoot, timeoutMs: 90_000 })
  const tscBin = join(repoRoot, "node_modules/typescript/bin/tsc")
  const cleanScript = join(repoRoot, "scripts/clean-package-dist.mts")
  let committed = false
  try {
    // Clean, compile, and pack explicitly in topological order so external ignore-scripts=true cannot pack stale dist/.
    const packed: PackedSdkArtifact[] = []
    for (const pkg of [agent, sdk]) {
      await runner.run(process.execPath, [cleanScript, pkg.dir])
      await runner.run(process.execPath, [tscBin, "-p", join(pkg.fullDir, "tsconfig.build.json")])
      const packCmd = pnpmInvocation(["--dir", pkg.fullDir, "pack", "--pack-destination", stagingDir])
      await runner.run(packCmd.command, packCmd.args, { env: { npm_config_ignore_scripts: "true" } })
      const file = `${pkg.tarballPrefix}-${version}.tgz`
      const tarballPath = join(stagingDir, file)
      await verifyTarballContents(runner, tarballPath, pkg.manifest.publishConfig!.exports!)
      const digest = await sha256File(tarballPath)
      packed.push({
        name: pkg.name,
        version,
        file,
        path: tarballPath,
        sha256: digest.sha256,
        bytes: digest.bytes,
      })
    }

    const [agentArtifact, sdkArtifact] = packed
    const rootPkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { packageManager?: string }
    const tsPkg = JSON.parse(await readFile(join(repoRoot, "node_modules/typescript/package.json"), "utf8")) as {
      version: string
    }

    const manifest: SdkReleaseManifest = {
      schemaVersion: 1,
      version,
      tag: options.tag ?? null,
      gitSha: options.gitSha ?? null,
      protocolVersion: PROTOCOL_VERSION,
      apiVersion: browserAgentDescriptor.apiVersion,
      toolchain: {
        node: process.versions.node,
        pnpm: rootPkg.packageManager?.replace(/^pnpm@/, "") ?? "unknown",
        typescript: tsPkg.version,
      },
      packages: packed.map(({ name, version: pkgVersion, file, sha256, bytes }) => ({
        name,
        version: pkgVersion,
        file,
        sha256,
        bytes,
      })),
    }

    const expectedChecksumFiles = [agentArtifact.file, sdkArtifact.file, "release-manifest.json"] as const
    const stagedManifestPath = join(stagingDir, "release-manifest.json")
    await writeFile(stagedManifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    const manifestDigest = await sha256File(stagedManifestPath)
    const checksumLines = [
      ...packed.map((item) => `${item.sha256}  ${item.file}`),
      `${manifestDigest.sha256}  release-manifest.json`,
    ]
    await writeFile(join(stagingDir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`)
    await verifySha256Sums(stagingDir, expectedChecksumFiles)

    if (options.verifyConsumer !== false) {
      await verifyIsolatedPnpmConsumer(repoRoot, { agent: agentArtifact, sdk: sdkArtifact })
    }

    await assertSafeOutputDirectory(outDir, repoRoot)
    await commitStagedFiles(stagingDir, outDir, [...expectedChecksumFiles, "SHA256SUMS.txt"])
    committed = true
    await verifySha256Sums(outDir, expectedChecksumFiles)

    return {
      outDir,
      manifest,
      artifacts: {
        agent: { ...agentArtifact, path: join(outDir, agentArtifact.file) },
        sdk: { ...sdkArtifact, path: join(outDir, sdkArtifact.file) },
      },
    }
  } finally {
    await runner.close()
    await rm(stagingDir, { recursive: true, force: true })
    if (createdDefaultOutDir && !committed) {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
