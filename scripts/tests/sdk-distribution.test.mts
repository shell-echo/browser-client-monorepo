import assert from "node:assert/strict"
import { test } from "node:test"
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path, { join } from "node:path"
import { fileURLToPath } from "node:url"
import { editorLimits } from "../../packages/browser-agent/src/index.mts"
import { createMemoryBridgeHarness, verifyEditorAdapterCompliance } from "../../packages/extension-sdk/src/testing.mts"
import {
  commitStagedFiles,
  listAncestorPaths,
  lstatOrNull,
  packSdkRelease,
  readSdkManifests,
  verifySha256Sums,
} from "../lib/sdk-distribution.mts"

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

test("commitStagedFiles preserves existing outputs on pre-check failure and rolls back on mid-commit rename failure", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "browser-client-sdk-commit-test-"))
  t.after(() => rm(workDir, { recursive: true, force: true }))

  const stageDir = join(workDir, "stage")
  const outDir = join(workDir, "out")
  const decoyPath = join(workDir, "decoy.txt")
  await mkdir(stageDir, { recursive: true })
  await mkdir(outDir, { recursive: true })
  await writeFile(decoyPath, "outside")

  const files = ["a.tgz", "b.tgz", "release-manifest.json", "SHA256SUMS.txt"] as const
  for (const file of files) {
    await writeFile(join(stageDir, file), `new:${file}`)
    if (file !== "SHA256SUMS.txt") {
      await writeFile(join(outDir, file), `old:${file}`)
    }
  }
  await symlink(decoyPath, join(outDir, "SHA256SUMS.txt"))

  // 1. Pre-check failure on the last file must leave all earlier files completely untouched.
  await assert.rejects(() => commitStagedFiles(stageDir, outDir, files), /cannot be a symbolic link/)
  for (const file of files.slice(0, 3)) {
    assert.equal(await readFile(join(outDir, file), "utf8"), `old:${file}`)
  }

  // 2. Replace symlink with a real file and inject a rename failure on the 3rd placed file;
  // all existing files must roll back cleanly to their original contents.
  await rm(join(outDir, "SHA256SUMS.txt"))
  await writeFile(join(outDir, "SHA256SUMS.txt"), "old:SHA256SUMS.txt")

  let placementRenames = 0
  await assert.rejects(
    () =>
      commitStagedFiles(stageDir, outDir, files, {
        lstat,
        mkdir,
        mkdtemp,
        copyFile,
        rm,
        rename: async (src, dest) => {
          if (String(src).includes(`${path.sep}stage${path.sep}`)) {
            placementRenames += 1
            if (placementRenames === 3) {
              throw Object.assign(new Error("Simulated rename failure"), { code: "EIO" })
            }
          }
          return rename(src, dest)
        },
      }),
    /Simulated rename failure/,
  )
  for (const file of files) {
    assert.equal(await readFile(join(outDir, file), "utf8"), `old:${file}`)
  }

  // 3. If rollback itself fails to restore a backed-up file, preserve the backup directory
  // and report the incomplete rollback explicitly so original files are never lost.
  let stageRenames = 0
  let preservedBackupDir = ""
  await assert.rejects(
    () =>
      commitStagedFiles(stageDir, outDir, files, {
        lstat,
        mkdir,
        mkdtemp,
        copyFile,
        rm,
        rename: async (src, dest) => {
          const srcStr = String(src)
          if (srcStr.includes(`${path.sep}stage${path.sep}`)) {
            stageRenames += 1
            if (stageRenames === 2) {
              throw Object.assign(new Error("Simulated commit failure"), { code: "EIO" })
            }
          }
          if (srcStr.includes(`${path.sep}backup${path.sep}`) && srcStr.endsWith(`${path.sep}a.tgz`)) {
            preservedBackupDir = path.dirname(srcStr)
            throw Object.assign(new Error("Simulated restore failure"), { code: "EACCES" })
          }
          return rename(src, dest)
        },
      }),
    /rollback was incomplete.*preserved backup at/,
  )
  assert(preservedBackupDir.length > 0)
  assert.equal(await readFile(join(preservedBackupDir, "a.tgz"), "utf8"), "old:a.tgz")
  await rm(path.dirname(preservedBackupDir), { recursive: true, force: true })

  // 4. If rollback rm fails AND finally cleanup also fails, backupDir is still preserved
  // and the original rollback error (with backup path) is not masked by finally.
  for (const file of files) {
    await writeFile(join(outDir, file), `old:${file}`)
  }
  let stageRenamesForRm = 0
  let preservedAfterRmError = ""
  await assert.rejects(
    () =>
      commitStagedFiles(stageDir, outDir, files, {
        lstat,
        mkdir,
        mkdtemp,
        copyFile,
        rename: async (src, dest) => {
          const srcStr = String(src)
          if (srcStr.includes(`${path.sep}stage${path.sep}`)) {
            stageRenamesForRm += 1
            if (stageRenamesForRm === 2) {
              throw Object.assign(new Error("Simulated commit failure"), { code: "EIO" })
            }
          }
          if (srcStr.includes(`${path.sep}backup${path.sep}`)) {
            preservedAfterRmError = path.dirname(srcStr)
          }
          return rename(src, dest)
        },
        rm: async (target, options) => {
          const targetStr = String(target)
          if (targetStr === join(outDir, "a.tgz")) {
            throw Object.assign(new Error("Simulated rm rollback failure"), { code: "EPERM" })
          }
          if (targetStr.endsWith(`${path.sep}stage`)) {
            throw Object.assign(new Error("Simulated finally cleanup failure"), { code: "EBUSY" })
          }
          return rm(target, options)
        },
      }),
    /remove a\.tgz: Simulated rm rollback failure.*preserved backup at/,
  )
  assert(preservedAfterRmError.length > 0)
  assert((await lstat(preservedAfterRmError)).isDirectory())
})

test("listAncestorPaths handles POSIX, Windows drive, and Windows UNC paths, and lstatOrNull rethrows non-ENOENT errors", async () => {
  assert.deepEqual(listAncestorPaths("/out/link/sdk", path.posix), ["/out", "/out/link", "/out/link/sdk"])
  assert.deepEqual(listAncestorPaths("C:\\out\\link\\sdk", path.win32), ["C:\\out", "C:\\out\\link", "C:\\out\\link\\sdk"])
  assert.deepEqual(listAncestorPaths("\\\\server\\share\\link\\sdk", path.win32), [
    "\\\\server\\share\\link",
    "\\\\server\\share\\link\\sdk",
  ])

  const enoentResult = await lstatOrNull("/nonexistent", (async () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" })
  }) as unknown as typeof lstat)
  assert.equal(enoentResult, null)

  await assert.rejects(
    () =>
      lstatOrNull("/forbidden", (async () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" })
      }) as unknown as typeof lstat),
    /permission denied/,
  )
})
