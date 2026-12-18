#!/usr/bin/env node
import assert from "node:assert/strict"
import { lstat, realpath, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ALLOWED_PACKAGES = new Set(["packages/browser-agent", "packages/extension-sdk"])

async function main() {
  const targetPkg = process.argv[2]
  assert(targetPkg && ALLOWED_PACKAGES.has(targetPkg), `Unsupported clean target: ${String(targetPkg)}`)
  const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)))
  const realRepoRoot = await realpath(repoRoot)
  const pkgDir = resolve(repoRoot, targetPkg)
  assert.equal(
    await realpath(pkgDir),
    join(realRepoRoot, targetPkg),
    `Package directory cannot traverse symlinks: ${targetPkg}`,
  )
  const distDir = join(pkgDir, "dist")
  let stat
  try {
    stat = await lstat(distDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  assert(!stat.isSymbolicLink() && stat.isDirectory(), `Refusing to clean non-directory or symlinked dist: ${distDir}`)
  await rm(distDir, { recursive: true })
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
