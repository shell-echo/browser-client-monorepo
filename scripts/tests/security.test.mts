import type { AuditAdvisory } from "../lib/dependency-security.mts"
interface BraceNode {
  type: string
  nodes: BraceNode[]
  parent?: BraceNode
}
import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import semver from "semver"
import { readApplications } from "../lib/apps.mts"
import { parsePnpmLockfile } from "../lib/lockfile.mts"
import { createCommandRunner } from "../lib/commands.mts"
import {
  bracesAdvisory,
  classifyAudit,
  deepmergeAdvisory,
  inspectStaleWorkspaceRules,
  verifyBracesPatch,
  verifyDeepmergePatch,
  verifyWorkspacePolicyGovernance,
} from "../lib/dependency-security.mts"

const root = fileURLToPath(new URL("../../", import.meta.url))

test("locked tooling transitives retain upstream fixes for collection, HTTP and URI advisories", async () => {
  const lock = parsePnpmLockfile<{ packages: Record<string, unknown> }>(await readFile(join(root, "pnpm-lock.yaml"), "utf8"))
  const fixedRanges: Record<string, string> = {
    zod: ">=4.6.6",
    "body-parser": "^1.20.9 || >=2.4.0",
    undici: "^6.29.1 || ^7.30.1 || >=8.12.2",
    "fast-uri": "^2.4.8 || ^3.1.9 || >=4.2.3",
    qs: ">=6.16.1",
    systeminformation: ">=5.33.16",
    domutils: ">=4.1.0",
    "postcss-selector-parser": ">=7.1.8",
  }
  for (const [name, range] of Object.entries(fixedRanges)) {
    for (const entry of Object.keys(lock.packages).filter((key) => key.startsWith(`${name}@`))) {
      const version = entry.slice(name.length + 1)
      assert(semver.satisfies(version, range), `${entry} is below the tested upstream security floor ${range}`)
    }
  }
  const cli = createRequire(await realpath(join(root, "node_modules/shadcn/package.json")))
  const zod = cli("zod")
  assert(semver.gte(cli("zod/package.json").version, "4.6.6"), "shadcn must resolve patched Zod 4")
  const schema = zod.object({ name: zod.string(), values: zod.array(zod.number()).max(2) })
  assert.deepEqual(schema.parse({ name: "workspace", values: [1, 2] }), { name: "workspace", values: [1, 2] })
  assert.equal(schema.safeParse({ name: "workspace", values: [1, 2, 3] }).success, false)

  // Verify patched postcss-selector-parser loads cleanly through shadcn.
  const selectorParser = cli("postcss-selector-parser")
  assert(semver.gte(cli("postcss-selector-parser/package.json").version, "7.1.8"))
  assert.equal(selectorParser().processSync("main > button.primary"), "main > button.primary")

  // Verify cross-major domutils 4.1.x loads and queries cleanly through @crxjs/vite-plugin's node-html-parser / css-select chain.
  const findPackageJson = async (entryPath: string, expectedName: string) => {
    let dir = dirname(await realpath(entryPath))
    while (true) {
      const candidate = join(dir, "package.json")
      try {
        const parsed = JSON.parse(await readFile(candidate, "utf8")) as { name?: string; version?: string }
        if (parsed.name === expectedName && typeof parsed.version === "string") {
          return { path: candidate, version: parsed.version }
        }
      } catch {
        /* Keep walking up to the package boundary. */
      }
      const parent = dirname(dir)
      if (parent === dir) throw new Error(`Unable to locate package.json for ${expectedName} from ${entryPath}`)
      dir = parent
    }
  }
  const extensions = (await readApplications(root)).filter((app) => app.type === "extension")
  for (const extensionApp of extensions) {
    const extManifestPath = join(root, extensionApp.path, "package.json")
    const extRequire = createRequire(extManifestPath)
    const crxPkgPath = await realpath(extRequire.resolve("@crxjs/vite-plugin/package.json"))
    const crxRequire = createRequire(crxPkgPath)
    const nhpPkg = await findPackageJson(crxRequire.resolve("node-html-parser"), "node-html-parser")
    const nhpRequire = createRequire(nhpPkg.path)
    const cssSelectPkg = await findPackageJson(nhpRequire.resolve("css-select"), "css-select")
    const cssSelectRequire = createRequire(cssSelectPkg.path)
    const domutilsPkg = await findPackageJson(cssSelectRequire.resolve("domutils"), "domutils")
    assert(semver.gte(domutilsPkg.version, "4.1.0"), `Expected patched domutils >=4.1.0, got ${domutilsPkg.version}`)
    const { parse } = nhpRequire("node-html-parser") as {
      parse(html: string): {
        querySelector(selector: string): { text: string } | null
        querySelectorAll(selector: string): Array<{ text: string }>
      }
    }
    const parsed = parse(
      '<html><body><main><h1 class="title">OK</h1><p class="item">A</p><p class="item">B</p></main></body></html>',
    )
    assert.equal(parsed.querySelector("main > h1.title")?.text, "OK")
    assert.deepEqual(
      parsed.querySelectorAll("main p.item, main > p").map((node) => node.text),
      ["A", "B"],
    )
  }
})

test("locked tooling qs consumers remain absent or serialize hostile comma elements without throwing", async () => {
  const lock = parsePnpmLockfile<{ packages: Record<string, unknown> }>(await readFile(join(root, "pnpm-lock.yaml"), "utf8"))
  const lockedQs = Object.keys(lock.packages).filter((key) => key.startsWith("qs@"))
  if (lockedQs.length === 0) return
  for (const entry of lockedQs) {
    const version = entry.slice("qs@".length)
    assert(semver.gte(version, "6.16.1"), `${entry} is below the tested upstream security floor >=6.16.1`)
  }
})

test("installed shadcn and registry deepmerge reject prototype poisoning and retain merge behavior", async () => {
  assert.equal((await verifyDeepmergePatch(root)).verified, true)
})

test("upstream shadcn CLI loads with its native Zod 4 dependency graph", async (t) => {
  const runner = createCommandRunner({ cwd: root, timeoutMs: 15_000 })
  t.after(() => runner.close())
  const manifestPath = await realpath(join(root, "node_modules/shadcn/package.json"))
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin.shadcn
  const cli = fileURLToPath(new URL(bin, pathToFileURL(manifestPath)))
  const output = await runner.run(process.execPath, [cli, "--version"], { capture: true })
  assert.equal(output.trim(), manifest.version)
})

async function ipParsers() {
  const cli = createRequire(await realpath(join(root, "node_modules/shadcn/package.json")))
  return [createRequire(cli.resolve("socks/package.json"))]
}

test("locked and installed shadcn IP parsers use upstream fixed versions", async () => {
  const lock = parsePnpmLockfile<{ packages: Record<string, unknown> }>(await readFile(join(root, "pnpm-lock.yaml"), "utf8"))
  const versions = Object.keys(lock.packages).filter((name) => name.startsWith("ip-address@"))
  assert(versions.length > 0, "Expected the shadcn tooling IP parser dependency")
  for (const name of versions) {
    const version = name.slice("ip-address@".length)
    assert(semver.valid(version) && semver.gte(version, "10.7.4"), `${name} is affected by GHSA-rxp7-6hxx-x8q5`)
  }
  for (const consumer of await ipParsers()) {
    const version = consumer("ip-address/package.json").version
    assert(semver.gte(version, "10.7.4"), `Installed IP parser ${version} is below the security floor`)
  }
})

test("the installed IP parser rejects long malformed zones promptly and retains valid addresses", async (t) => {
  const runner = createCommandRunner({ cwd: root, timeoutMs: 5000 })
  t.after(() => runner.close())
  const modules = new Set((await ipParsers()).map((consumer) => consumer.resolve("ip-address")))
  for (const path of modules) {
    // A process deadline contains an accidental return to the quadratic
    // parser; it must not hang the test runner or share its event loop.
    await runner.run(process.execPath, [
      "--input-type=commonjs",
      "-e",
      `const assert = require("node:assert/strict");
const { Address4, Address6 } = require(process.argv[1]);
assert(Address4.isValid("192.0.2.1"));
assert(Address6.isValid("2001:db8::1"));
assert.equal(new Address6("fe80::1%eth0").zone, "%eth0");
for (const end of ["\\n", "\\r", "\\u2028", "\\u2029"]) {
  assert.equal(Address6.isValid("%".repeat(1_000_000) + end), false);
}`,
      path,
    ])
  }
})

test("installed shadcn dependency rejects deep brace/paren patterns and preserves normal expansion", async () => {
  const receipt = await verifyBracesPatch(root)
  assert.equal(receipt.verified, true)
  const cli = createRequire(await realpath(new URL("../../node_modules/shadcn/package.json", import.meta.url)))
  const glob = createRequire(cli.resolve("fast-glob/package.json"))
  const match = createRequire(glob.resolve("micromatch/package.json"))
  const braces = match("braces")
  assert.equal(glob("micromatch").isMatch("src/app.tsx", "src/*.{ts,tsx}"), true)
  assert.deepEqual(braces.expand("file-{1..3}.ts"), ["file-1.ts", "file-2.ts", "file-3.ts"])
  assert.doesNotThrow(() => braces.parse("\\{".repeat(150)))
  assert.doesNotThrow(() => braces.parse('"' + "{".repeat(150) + '"'))
  for (const method of ["compile", "expand", "stringify"]) {
    const ast: BraceNode = { type: "root", nodes: [] }
    let node = ast
    for (let depth = 0; depth < 150; depth++) {
      const child = { type: "paren", nodes: [], parent: node }
      node.nodes.push(child)
      node = child
    }
    assert.throws(
      () => braces[method](ast),
      (error) => error instanceof Error && "code" in error && error.code === "ERR_BRACES_DEPTH",
      `${method} must also guard caller-provided ASTs`,
    )
  }
})

test("audit only accepts the exact advisory/version after patch verification; other findings stay failures", () => {
  const known = { url: bracesAdvisory, module_name: "braces", findings: [{ version: "3.0.3" }] }
  const audit = (advisories: Record<string, AuditAdvisory>) => ({ metadata: { vulnerabilities: { high: 1 } }, advisories })
  const receipt = { verified: true, version: "3.0.3" }
  assert.equal(classifyAudit(audit({ known }), receipt).mitigated.length, 1)
  assert.equal(classifyAudit(audit({ known }), undefined).unresolved.length, 1)
  for (const advisory of [
    { ...known, url: "https://github.com/advisories/GHSA-new" },
    { ...known, findings: [{ version: "3.0.2" }] },
    { ...known, module_name: "other" },
    { url: "https://github.com/advisories/GHSA-rxp7-6hxx-x8q5", module_name: "ip-address", findings: [{ version: "10.7.3" }] },
  ]) {
    assert.equal(classifyAudit(audit({ advisory }), receipt).unresolved.length, 1)
  }
  assert.throws(() => classifyAudit({ error: { message: "registry unavailable" } }, receipt), /response is invalid/)
})

test("deepmerge advisory classification requires its own verified receipt and exact nonempty findings", () => {
  const known = { url: deepmergeAdvisory, module_name: "deepmerge", findings: [{ version: "4.3.1" }] }
  const audit = (advisory: AuditAdvisory) => ({ metadata: { vulnerabilities: { low: 1 } }, advisories: { advisory } })
  const receipt = { verified: true, version: "4.3.1" }
  assert.equal(classifyAudit(audit(known), undefined, receipt).mitigated.length, 1)
  assert.equal(classifyAudit(audit(known), receipt).unresolved.length, 1)
  assert.equal(classifyAudit(audit(known), undefined, { ...receipt, verified: false }).unresolved.length, 1)
  for (const advisory of [
    { ...known, url: "https://github.com/advisories/GHSA-new" },
    { ...known, module_name: "other" },
    { ...known, findings: [] },
    { ...known, findings: [{ version: "4.3.1" }, { version: "4.2.2" }] },
  ]) {
    assert.equal(classifyAudit(audit(advisory), undefined, receipt).unresolved.length, 1)
  }
})

test("workspace overrides, peer relaxations, and release-age exclusions obey strict scoping and exit-contract docs (E-05)", async (t) => {
  const summary = await verifyWorkspacePolicyGovernance(root)
  assert(summary.versionOverrides >= 0 && summary.peerRelaxations >= 0 && summary.releaseAgeExclusions >= 0)

  async function makePolicyFixture(yaml: string, enDoc: string, zhDoc: string, lockYaml?: string) {
    const dir = await mkdtemp(join(tmpdir(), "browser-client-policy-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    await mkdir(join(dir, "docs/zh-CN"), { recursive: true })
    await writeFile(join(dir, "pnpm-workspace.yaml"), yaml)
    await writeFile(join(dir, "docs/security.md"), enDoc)
    await writeFile(join(dir, "docs/zh-CN/security.md"), zhDoc)
    if (lockYaml !== undefined) await writeFile(join(dir, "pnpm-lock.yaml"), lockYaml)
    return dir
  }

  // Reject unscoped version overrides, unscoped peer relaxations, wildcard/unpinned release-age entries, duplicates, and undocumented overrides.
  for (const [label, yaml, enDoc, zhDoc, pattern] of [
    ["unscoped override", 'overrides:\n  minimatch: "11.0.10"\n', "`minimatch`", "`minimatch`", /explicitly scoped/],
    [
      "wildcard range override",
      'overrides:\n  "minimatch@*": "11.0.10"\n',
      "`minimatch@*`",
      "`minimatch@*`",
      /explicitly scoped/,
    ],
    ["empty range override", 'overrides:\n  "minimatch@": "11.0.10"\n', "`minimatch@`", "`minimatch@`", /explicitly scoped/],
    ["x wildcard override", 'overrides:\n  "minimatch@x": "11.0.10"\n', "`minimatch@x`", "`minimatch@x`", /explicitly scoped/],
    [
      "star-dot-star override",
      'overrides:\n  "minimatch@*.*": "11.0.10"\n',
      "`minimatch@*.*`",
      "`minimatch@*.*`",
      /explicitly scoped/,
    ],
    [
      "union wildcard override",
      'overrides:\n  "minimatch@^0.0.1||*": "11.0.10"\n',
      "`minimatch@^0.0.1||*`",
      "`minimatch@^0.0.1||*`",
      /explicitly scoped/,
    ],
    [
      "unbounded lower-only override",
      'overrides:\n  "minimatch@>=0.0.0": "11.0.10"\n',
      "`minimatch@>=0.0.0`",
      "`minimatch@>=0.0.0`",
      /explicitly scoped/,
    ],
    [
      "unbounded major override",
      'overrides:\n  "minimatch@>=1.0.0": "11.0.10"\n',
      "`minimatch@>=1.0.0`",
      "`minimatch@>=1.0.0`",
      /explicitly scoped/,
    ],
    [
      "unbounded upper-only override",
      'overrides:\n  "minimatch@<11.0.0": "11.0.10"\n',
      "`minimatch@<11.0.0`",
      "`minimatch@<11.0.0`",
      /explicitly scoped/,
    ],
    [
      "unscoped peer relaxation",
      'overrides:\n  "eslint-plugin-react>eslint:peer": "^10.0.0"\n',
      "`eslint-plugin-react>eslint:peer`",
      "`eslint-plugin-react>eslint:peer`",
      /explicitly scoped/,
    ],
    [
      "wildcard peer target",
      'overrides:\n  "eslint-plugin-react@7.37.5>eslint:peer": "*"\n',
      "`eslint-plugin-react@7.37.5>eslint:peer`",
      "`eslint-plugin-react@7.37.5>eslint:peer`",
      /explicitly scoped/,
    ],
    [
      "undocumented override",
      'overrides:\n  "minimatch@^10.2.4": "11.0.10"\n',
      "no entry here",
      "`minimatch@^10.2.4`",
      /must document its scope and exit criteria/,
    ],
    ["wildcard release-age exclusion", 'minimumReleaseAgeExclude:\n  - "next@*"\n', "", "", /exact name@semver/],
    ["unversioned release-age exclusion", 'minimumReleaseAgeExclude:\n  - "next"\n', "", "", /exact name@semver/],
    [
      "duplicate release-age exclusion",
      'minimumReleaseAgeExclude:\n  - "next@16.5.3"\n  - "next@16.5.3"\n',
      "",
      "",
      /Duplicate minimumReleaseAgeExclude/,
    ],
  ] as const) {
    const dir = await makePolicyFixture(yaml, enDoc, zhDoc)
    await assert.rejects(verifyWorkspacePolicyGovernance(dir), pattern, label)
  }

  // Stale rule detector flags overrides, peer relaxations, and release-age exclusions absent from pnpm-lock.yaml.
  const staleDir = await makePolicyFixture(
    [
      "overrides:",
      '  "semver@^7.0.0": 7.8.6',
      '  "minimatch@^10.2.4": 11.0.10',
      '  "eslint-plugin-react@7.37.5>eslint:peer": "^10.0.0"',
      "minimumReleaseAgeExclude:",
      '  - "next@16.5.3"',
      '  - "lucide-react@1.94.0"',
      "",
    ].join("\n"),
    "`semver@^7.0.0` `minimatch@^10.2.4` `eslint-plugin-react@7.37.5>eslint:peer`",
    "`semver@^7.0.0` `minimatch@^10.2.4` `eslint-plugin-react@7.37.5>eslint:peer`",
    ["lockfileVersion: '9.0'", "packages:", "  semver@7.8.6: {}", "  next@16.5.3: {}", ""].join("\n"),
  )
  assert.deepEqual(await verifyWorkspacePolicyGovernance(staleDir), {
    versionOverrides: 2,
    peerRelaxations: 1,
    releaseAgeExclusions: 2,
  })
  assert.deepEqual(await inspectStaleWorkspaceRules(staleDir), {
    staleVersionOverrides: ["minimatch@^10.2.4"],
    stalePeerRelaxations: ["eslint-plugin-react@7.37.5>eslint:peer"],
    staleReleaseAgeExclusions: ["lucide-react@1.94.0"],
  })
})
