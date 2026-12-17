import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { editorLimits } from "../../packages/browser-agent/src/index.mts"
import { createMemoryBridgeHarness, verifyEditorAdapterCompliance } from "../../packages/extension-sdk/src/testing.mts"
import { createCommandRunner } from "../lib/commands.mts"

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

test("SDK packages build standalone ESM + declaration outputs and run inside an isolated consumer", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "browser-client-sdk-consumer-"))
  t.after(() => rm(workDir, { recursive: true, force: true }))
  const runner = createCommandRunner({ cwd: repoRoot, timeoutMs: 60_000 })
  t.after(() => runner.close())

  // Build both packages into dist/*.mjs + dist/*.d.mts.
  await runner.run(process.execPath, [
    join(repoRoot, "node_modules/typescript/bin/tsc"),
    "-p",
    join(repoRoot, "packages/browser-agent/tsconfig.build.json"),
  ])
  await runner.run(process.execPath, [
    join(repoRoot, "node_modules/typescript/bin/tsc"),
    "-p",
    join(repoRoot, "packages/extension-sdk/tsconfig.build.json"),
  ])

  // Verify generated dist files and publishConfig.exports wiring.
  const agentPkg = JSON.parse(await readFile(join(repoRoot, "packages/browser-agent/package.json"), "utf8")) as {
    version: string
    publishConfig: { exports: Record<string, { types: string; default: string }> }
  }
  const sdkPkg = JSON.parse(await readFile(join(repoRoot, "packages/extension-sdk/package.json"), "utf8")) as {
    version: string
    publishConfig: { exports: Record<string, { types: string; default: string }> }
  }
  for (const [pkgDir, pkg] of [
    ["packages/browser-agent", agentPkg],
    ["packages/extension-sdk", sdkPkg],
  ] as const) {
    for (const target of Object.values(pkg.publishConfig.exports)) {
      assert((await readFile(join(repoRoot, pkgDir, target.default), "utf8")).length > 0)
      assert((await readFile(join(repoRoot, pkgDir, target.types), "utf8")).length > 0)
    }
  }

  // Pack both tarballs with pnpm pack and unpack into an isolated consumer node_modules.
  const packDir = join(workDir, "packs")
  await mkdir(packDir, { recursive: true })
  await runner.run("pnpm", ["--dir", join(repoRoot, "packages/browser-agent"), "pack", "--pack-destination", packDir])
  await runner.run("pnpm", ["--dir", join(repoRoot, "packages/extension-sdk"), "pack", "--pack-destination", packDir])

  const consumerDir = join(workDir, "consumer")
  const agentInstallDir = join(consumerDir, "node_modules/@browser-client/browser-agent")
  const sdkInstallDir = join(consumerDir, "node_modules/@browser-client/extension-sdk")
  await mkdir(agentInstallDir, { recursive: true })
  await mkdir(sdkInstallDir, { recursive: true })
  await runner.run("tar", [
    "-xzf",
    join(packDir, `browser-client-browser-agent-${agentPkg.version}.tgz`),
    "--strip-components=1",
    "-C",
    agentInstallDir,
  ])
  await runner.run("tar", [
    "-xzf",
    join(packDir, `browser-client-extension-sdk-${sdkPkg.version}.tgz`),
    "--strip-components=1",
    "-C",
    sdkInstallDir,
  ])

  const packedSdkManifest = JSON.parse(await readFile(join(sdkInstallDir, "package.json"), "utf8")) as {
    dependencies: Record<string, string>
    exports: Record<string, { types: string; default: string }>
  }
  assert.equal(packedSdkManifest.dependencies["@browser-client/browser-agent"], agentPkg.version)
  assert.equal(packedSdkManifest.exports["."].default, "./dist/client.mjs")

  // Execute plain Node.js ESM consumer against the unpacked dist packages (no TS, no workspace).
  await writeFile(join(consumerDir, "package.json"), JSON.stringify({ name: "isolated-consumer", type: "module" }))
  await writeFile(
    join(consumerDir, "smoke.mjs"),
    `import assert from "node:assert/strict"
import { browserAgentDescriptor, createMcpBrowserAgentTools } from "@browser-client/browser-agent"
import { createBrowserAgentClient, classifyBridgeError } from "@browser-client/extension-sdk/high-level"
import { createPagePrivacyPolicy } from "@browser-client/extension-sdk/page-policy"
import { createMemoryBridgeHarness } from "@browser-client/extension-sdk/testing"

assert.equal(browserAgentDescriptor.apiVersion, 1)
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
  const consumerRunner = createCommandRunner({ cwd: consumerDir, timeoutMs: 20_000 })
  t.after(() => consumerRunner.close())
  await consumerRunner.run(process.execPath, ["smoke.mjs"])

  // Also run strict TypeScript typechecking across all 12 public subpaths in the isolated consumer.
  await writeFile(
    join(consumerDir, "tsconfig.json"),
    JSON.stringify({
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
    }),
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
})
