import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import semver from "semver"
import { parse as parseYaml } from "yaml"
import { browserAgentDescriptor } from "../../packages/browser-agent/src/capabilities.mts"
import { VERSION as PROTOCOL_VERSION } from "../../packages/extension-sdk/src/protocol.mts"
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

const STRICT_TAG_PATTERN = /^sdk-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/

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

async function isMacOsSystemRootSymlink(path: string) {
  if (process.platform !== "darwin") return false
  if (path !== "/var" && path !== "/tmp") return false
  const target = await readlink(path).catch(() => "")
  return target === `private${path}`
}

async function assertSafeOutputDirectory(outDir: string, repoRoot: string) {
  const resolvedOut = resolve(repoRoot, outDir)
  const segments = resolvedOut.split("/").filter(Boolean)
  let current = "/"
  for (const segment of segments) {
    current = join(current, segment)
    const stats = await lstat(current).catch(() => null)
    if (!stats) break
    if (stats.isSymbolicLink()) {
      if (await isMacOsSystemRootSymlink(current)) continue
      assert.fail(`Output path segment cannot be a symbolic link: ${current}`)
    }
    assert(stats.isDirectory(), `Output path segment must be a directory: ${current}`)
  }
}

async function commitStagedFiles(stagingDir: string, outDir: string, files: readonly string[]) {
  const parentDir = dirname(outDir)
  await mkdir(parentDir, { recursive: true })
  const outStats = await lstat(outDir).catch(() => null)
  const sameFsStage = await mkdtemp(join(parentDir, ".browser-client-sdk-commit-"))
  try {
    for (const file of files) {
      await copyFile(join(stagingDir, file), join(sameFsStage, file))
    }
    if (!outStats) {
      // Atomic single-directory commit when outDir does not yet exist.
      await rename(sameFsStage, outDir)
      return
    }
    assert(!outStats.isSymbolicLink() && outStats.isDirectory(), `Output directory must be a real directory: ${outDir}`)
    for (const file of files) {
      const dest = join(outDir, file)
      const existing = await lstat(dest).catch(() => null)
      if (existing) {
        assert(!existing.isSymbolicLink(), `Output file cannot be a symbolic link: ${dest}`)
        assert(existing.isFile(), `Output destination must be a regular file: ${dest}`)
      }
      await rename(join(sameFsStage, file), dest)
    }
  } finally {
    await rm(sameFsStage, { recursive: true, force: true })
  }
}

export async function readSdkManifests(repoRoot: string) {
  const manifests = await Promise.all(
    SDK_PACKAGES.map(async (pkg) => {
      const fullDir = join(repoRoot, pkg.dir)
      const manifest = JSON.parse(await readFile(join(fullDir, "package.json"), "utf8")) as SdkPackageManifest
      assert.equal(manifest.name, pkg.name, `Unexpected package name in ${pkg.dir}`)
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
      /^package\/(?:package\.json|README\.md|LICENSE|dist\/[a-z0-9-]+\.(?:d\.)?mts|dist\/[a-z0-9-]+\.mjs)$/.test(entry),
      `Unexpected file in SDK tarball ${basename(tarballPath)}: ${entry}`,
    )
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
  const runner = createCommandRunner({ cwd: workDir, timeoutMs: 60_000 })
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
      await consumerRunner.run("pnpm", ["install", "--offline", "--ignore-scripts", "--store-dir", storeDir])

      // Parse lockfile structurally to verify both direct and transitive SDK resolutions
      // bind strictly to the local tarballs with zero external registry references.
      const lockfileRaw = await readFile(join(consumerDir, "pnpm-lock.yaml"), "utf8")
      const lockfile = parseYaml(lockfileRaw) as {
        overrides?: Record<string, string>
        importers?: Record<string, { dependencies?: Record<string, { specifier: string; version: string }> }>
        packages?: Record<string, { resolution?: { tarball?: string } }>
        snapshots?: Record<string, { dependencies?: Record<string, string> }>
      }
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
      await consumerRunner.run("pnpm", [
        "install",
        "--frozen-lockfile",
        "--offline",
        "--ignore-scripts",
        "--store-dir",
        storeDir,
      ])

      // 3. Plain Node.js ESM runtime smoke test (no TS loader, no workspace aliases).
      await writeFile(
        join(consumerDir, "smoke.mjs"),
        `import assert from "node:assert/strict"
import { browserAgentDescriptor, createMcpBrowserAgentTools } from "@browser-client/browser-agent"
import { createBrowserAgentClient, classifyBridgeError } from "@browser-client/extension-sdk/high-level"
import { createPagePrivacyPolicy } from "@browser-client/extension-sdk/page-policy"
import { createMemoryBridgeHarness } from "@browser-client/extension-sdk/testing"

assert.equal(browserAgentDescriptor.apiVersion, ${browserAgentDescriptor.apiVersion})
assert.equal(createMcpBrowserAgentTools().length, 14)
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

      // 4. Strict TypeScript check with skipLibCheck: false across all 12 public subpaths.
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
        join(consumerDir, "types-check.ts"),
        `import * as agentRoot from "@browser-client/browser-agent"
import * as agentCaps from "@browser-client/browser-agent/capabilities"
import * as agentEditor from "@browser-client/browser-agent/editor"
import * as agentTools from "@browser-client/browser-agent/tools"
import * as sdkRoot from "@browser-client/extension-sdk"
import * as sdkProtocol from "@browser-client/extension-sdk/protocol"
import * as sdkBroker from "@browser-client/extension-sdk/broker"
import * as sdkAgent from "@browser-client/extension-sdk/agent"
import * as sdkEditor from "@browser-client/extension-sdk/editor"
import * as sdkPolicy from "@browser-client/extension-sdk/page-policy"
import * as sdkHighLevel from "@browser-client/extension-sdk/high-level"
import * as sdkTesting from "@browser-client/extension-sdk/testing"

export const verified = [
  agentRoot.browserAgentDescriptor.apiVersion,
  agentCaps.browserAgentCapabilities.length,
  agentEditor.editorLimits.inputChars,
  agentTools.createMcpBrowserAgentTools().length,
  typeof sdkRoot.createClient,
  sdkProtocol.VERSION,
  typeof sdkBroker.createBroker,
  typeof sdkAgent.createPageAgent,
  typeof sdkEditor.createEditorRuntime,
  typeof sdkPolicy.createPagePrivacyPolicy,
  typeof sdkHighLevel.createBrowserAgentClient,
  typeof sdkTesting.createMemoryBridgeHarness,
]
`,
      )
      await consumerRunner.run(process.execPath, [
        join(repoRoot, "node_modules/typescript/bin/tsc"),
        "-p",
        join(consumerDir, "tsconfig.json"),
      ])
    } finally {
      await consumerRunner.close()
    }
  } finally {
    await runner.close()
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

  const outDir = options.outDir
    ? resolve(repoRoot, options.outDir)
    : await realpath(await mkdtemp(join(tmpdir(), "browser-client-sdk-pack-")))
  await assertSafeOutputDirectory(outDir, repoRoot)

  // Pack and verify everything in an exclusive staging directory before committing to outDir.
  const stagingDir = await realpath(await mkdtemp(join(tmpdir(), "browser-client-sdk-stage-")))
  const runner = createCommandRunner({ cwd: repoRoot, timeoutMs: 90_000 })
  try {
    // Pack in topological order; each package's prepack cleans its own dist/ and compiles cleanly.
    const packed: PackedSdkArtifact[] = []
    for (const pkg of [agent, sdk]) {
      await runner.run("pnpm", ["--dir", pkg.fullDir, "pack", "--pack-destination", stagingDir])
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
  }
}
