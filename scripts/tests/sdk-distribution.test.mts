import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { editorLimits } from "../../packages/browser-agent/src/index.mts"
import { createMemoryBridgeHarness, verifyEditorAdapterCompliance } from "../../packages/extension-sdk/src/testing.mts"
import { packSdkRelease, readSdkManifests, verifySha256Sums } from "../lib/sdk-distribution.mts"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))

test("reusable memory bridge harness and editor adapter compliance helper work without repo internals", async (t) => {
  const harness = createMemoryBridgeHarness({ workspaceName: "Reusable SDK" })
  t.after(() => harness.close())
  harness.attachAgent({
    read: () => ({ title: "Harness Page", url: `${harness.origin}/demo`, selection: "Selected" }),
  })
  const site = harness.client()
  await harness.approve(site, ["workspace.read", "page.read"])
  assert.deepEqual(await site.request("workspace.get", {}), { name: "Reusable SDK" })
  assert.deepEqual(await site.request("page.read", {}), {
    title: "Harness Page",
    url: `${harness.origin}/demo`,
    selection: "Selected",
  })

  const compliance = verifyEditorAdapterCompliance({
    descriptor: {
      id: "downstream-readonly",
      version: 1,
      origins: [harness.origin],
      capabilities: ["editor.state.read"],
      maxInputChars: editorLimits.inputChars,
      maxOutputChars: editorLimits.outputChars,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
      },
    ],
    identity: () => ({ id: "downstream-readonly", version: 1, instance: "inst-1" }),
    mainWorld: async () => ({}),
  })
  assert.equal(compliance.writable, false)
  assert.equal(compliance.descriptor.id, "downstream-readonly")
})

test("packSdkRelease builds clean tarballs, manifest, SHA256SUMS, and verifies an offline pnpm consumer", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "browser-client-sdk-release-test-"))
  t.after(() => rm(workDir, { recursive: true, force: true }))
  const outDir = join(workDir, "release")

  const { version: expectedVersion, all } = await readSdkManifests(repoRoot)
  assert.equal(all.length, 2)

  const expectedTag = `sdk-v${expectedVersion}`
  const expectedSha = "a".repeat(40)
  const result = await packSdkRelease(repoRoot, {
    outDir,
    tag: expectedTag,
    gitSha: expectedSha,
    verifyConsumer: true,
  })

  assert.equal(result.manifest.schemaVersion, 1)
  assert.equal(result.manifest.version, expectedVersion)
  assert.equal(result.manifest.tag, expectedTag)
  assert.equal(result.manifest.gitSha, expectedSha)
  assert.equal(result.manifest.protocolVersion, 1)
  assert.equal(result.manifest.apiVersion, 1)
  assert.equal(result.manifest.packages.length, 2)
  assert.deepEqual(
    result.manifest.packages.map((entry) => entry.name),
    ["@browser-client/browser-agent", "@browser-client/extension-sdk"],
  )

  const expectedFiles = [result.artifacts.agent.file, result.artifacts.sdk.file, "release-manifest.json"] as const
  await verifySha256Sums(outDir, expectedFiles)

  // Tampering with SHA256SUMS.txt must fail checksum verification.
  const sumsPath = join(outDir, "SHA256SUMS.txt")
  const originalSums = await readFile(sumsPath, "utf8")
  const tamperedSums = originalSums.replace(/^[0-9a-f]{64}/, "0".repeat(64))
  await writeFile(sumsPath, tamperedSums)
  await assert.rejects(() => verifySha256Sums(outDir, expectedFiles), /SHA-256 mismatch/)

  // Incomplete SHA256SUMS.txt (missing a tarball) must fail when expectedFiles is enforced.
  const manifestOnlyLine = originalSums
    .trim()
    .split("\n")
    .find((line) => line.endsWith("  release-manifest.json"))!
  await writeFile(sumsPath, `${manifestOnlyLine}\n`)
  await assert.rejects(() => verifySha256Sums(outDir, expectedFiles), /entry count mismatch/)

  // Duplicate entries in SHA256SUMS.txt must be rejected.
  await writeFile(sumsPath, `${manifestOnlyLine}\n${manifestOnlyLine}\n`)
  await assert.rejects(() => verifySha256Sums(outDir), /Duplicate filename/)

  // Path traversal in SHA256SUMS.txt must be rejected.
  await writeFile(sumsPath, `${"a".repeat(64)}  ../release-manifest.json\n`)
  await assert.rejects(() => verifySha256Sums(outDir), /Invalid SHA256SUMS\.txt entry/)

  // Symlinked output directory and symlinked ancestor paths must be rejected.
  const linkDir = join(workDir, "symlink-out")
  await symlink(outDir, linkDir)
  await assert.rejects(() => packSdkRelease(repoRoot, { outDir: linkDir, verifyConsumer: false }), /cannot be a symbolic link/)
  await assert.rejects(
    () => packSdkRelease(repoRoot, { outDir: join(linkDir, "nested", "release"), verifyConsumer: false }),
    /cannot be a symbolic link/,
  )
})

test("packSdkRelease rejects invalid tag format, version mismatch, and malformed gitSha", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "browser-client-sdk-invalid-"))
  t.after(() => rm(workDir, { recursive: true, force: true }))

  await assert.rejects(
    () =>
      packSdkRelease(repoRoot, {
        outDir: join(workDir, "bad-tag-format"),
        tag: "v0.1.0",
        verifyConsumer: false,
      }),
    /Invalid SDK release tag format/,
  )

  await assert.rejects(
    () =>
      packSdkRelease(repoRoot, {
        outDir: join(workDir, "bad-tag-version"),
        tag: "sdk-v99.99.99",
        verifyConsumer: false,
      }),
    /does not match lockstep SDK package version/,
  )

  await assert.rejects(
    () =>
      packSdkRelease(repoRoot, {
        outDir: join(workDir, "bad-sha"),
        gitSha: "not-a-valid-sha",
        verifyConsumer: false,
      }),
    /Invalid 40-character commit SHA/,
  )
})
