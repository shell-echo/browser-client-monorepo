#!/usr/bin/env node
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { packSdkRelease } from "./lib/sdk-distribution.mts"

const help = `Usage:
  pnpm sdk:pack [--out DIR] [--tag sdk-vX.Y.Z] [--git-sha SHA40] [--skip-consumer]

Builds, packs, checksums and verifies @browser-client/browser-agent and
@browser-client/extension-sdk using an isolated offline pnpm consumer install.
`

async function main() {
  const args = process.argv.slice(2)
  if (args.includes("--help") || args.includes("-h")) {
    console.log(help)
    return
  }
  let outDir: string | undefined
  let tag: string | undefined
  let gitSha: string | undefined
  let verifyConsumer = true
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--out") {
      outDir = args[++index]
      assert(outDir && !outDir.startsWith("--"), "Missing value for --out")
    } else if (arg === "--tag") {
      tag = args[++index]
      assert(tag && !tag.startsWith("--"), "Missing value for --tag")
    } else if (arg === "--git-sha") {
      gitSha = args[++index]
      assert(gitSha && !gitSha.startsWith("--"), "Missing value for --git-sha")
    } else if (arg === "--skip-consumer") {
      verifyConsumer = false
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  const repoRoot = fileURLToPath(new URL("../", import.meta.url))
  const result = await packSdkRelease(repoRoot, { outDir, tag, gitSha, verifyConsumer })
  console.log(JSON.stringify({ outDir: result.outDir, manifest: result.manifest }, null, 2))
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
