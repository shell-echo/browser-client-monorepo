import assert from "node:assert/strict"
import semver from "semver"
import ts from "typescript"
import { readApplications } from "../lib/apps.mts"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { lstat, mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile, symlink } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseDocument } from "yaml"
import { parsePnpmLockfile } from "../lib/lockfile.mts"
import { copySource, exists } from "../lib/workspace.mts"
import { readConfig, shareTypeScript, integrateTooling } from "../lib/tooling.mts"
import {
  lowResourceVerification as scriptLowResourceVerification,
  withVerificationResources as scriptWithVerificationResources,
} from "../lib/verification-resources.mts"
import { lowResourceVerification, withVerificationResources } from "../../packages/build-config/src/next.mts"
import { applicationSettings, identityPlugin } from "../../packages/build-config/src/vite.mts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const lintTimeout = 60_000
const oxlint = (app: string) =>
  join(dirname(createRequire(join(root, app, "package.json")).resolve("oxlint/package.json")), "bin/oxlint")
const tsc = (app: string) =>
  join(dirname(createRequire(join(root, app, "package.json")).resolve("typescript/package.json")), "bin/tsc")

type ResolvedTsConfig = {
  compilerOptions?: {
    strict?: boolean
    noEmit?: boolean
    target?: string
    module?: string
    jsx?: string
    lib?: string[]
    types?: string[]
    paths?: Record<string, string[]>
    tsBuildInfoFile?: string
    plugins?: { name?: string }[]
  }
  files?: string[]
}

function showTsConfig(consumer: string, configPath: string): ResolvedTsConfig {
  const result = spawnSync(process.execPath, [tsc(consumer), "--project", configPath, "--showConfig"], {
    cwd: dirname(configPath),
    encoding: "utf8",
    timeout: lintTimeout,
  })
  assert.equal(result.status, 0, `${consumer} (${configPath}): ${result.error ?? result.stdout + result.stderr}`)
  return JSON.parse(result.stdout) as ResolvedTsConfig
}

async function fixture(t: import("node:test").TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "browser-client-tooling-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const name of ["typescript-config", "oxlint-config"])
    await copySource(join(root, "packages", name), join(dir, "packages", name))
  return dir
}

test("reinit preserves shared policy edits and new upstream TS options; integration is idempotent", async (t) => {
  const dir = await fixture(t)
  const app = join(dir, "apps/admin")
  await mkdir(app, { recursive: true })
  const file = join(app, "tsconfig.app.json")
  const options = {
    strict: true,
    module: "esnext",
    target: "esnext",
    noUncheckedIndexedAccess: true,
    types: ["vite/client", "custom-env"],
    paths: { "@/*": ["./src/*"] },
    tsBuildInfoFile: "./node_modules/.tmp/app.tsbuildinfo",
  }
  await writeFile(file, JSON.stringify({ compilerOptions: options, include: ["src", "custom"], exclude: ["fixtures"] }))
  await shareTypeScript(dir, app, "tsconfig.app.json", "vite")
  const actual = await readConfig(file)
  assert(actual.compilerOptions)
  assert.equal(actual.compilerOptions!.target, undefined)
  assert.equal(actual.compilerOptions!.noUncheckedIndexedAccess, true)
  assert.deepEqual(actual.compilerOptions!.types, options.types)
  assert.deepEqual(actual.compilerOptions!.paths, options.paths)
  assert.equal(actual.compilerOptions!.tsBuildInfoFile, options.tsBuildInfoFile)
  assert.deepEqual(actual.include, ["src", "custom"])
  assert.deepEqual(actual.exclude, ["fixtures"])
  assert.equal(actual.compilerOptions!.module, undefined)
  const first = await readFile(file, "utf8")
  await shareTypeScript(dir, app, "tsconfig.app.json", "vite")
  assert.equal(await readFile(file, "utf8"), first)

  // Changing a shared preset must survive rebuilding from the official defaults.
  const commonFile = join(dir, "packages/typescript-config/vite-common.json")
  const common = await readConfig(commonFile)
  common.compilerOptions!.target = "ES2022"
  await writeFile(commonFile, JSON.stringify(common))
  await writeFile(file, '{"compilerOptions":{"target":"ES2023"},"include":["src"]}')
  await mkdir(join(app, "src"))
  await writeFile(join(app, "src/index.ts"), "export const answer = 42")
  await mkdir(join(app, "node_modules/@browser-client"), { recursive: true })
  await symlink(join(dir, "packages/typescript-config"), join(app, "node_modules/@browser-client/typescript-config"), "dir")
  await shareTypeScript(dir, app, "tsconfig.app.json", "vite")
  const parsed = showTsConfig("packages/ui", file)
  assert.equal(parsed.compilerOptions?.target?.toLowerCase(), "es2022")

  // Preserve a new upstream parent, with explicit project policy taking priority.
  await writeFile(file, JSON.stringify({ extends: "./upstream.json", compilerOptions: { strict: true } }))
  await shareTypeScript(dir, app, "tsconfig.app.json", "vite")
  const inherited = await readConfig(file)
  assert.deepEqual(inherited.extends, ["./upstream.json", "@browser-client/typescript-config/vite.json"])
  assert.equal(inherited.compilerOptions, undefined)
})

test("reinit preserves upstream lint additions while shared rules override template defaults", async (t) => {
  const dir = await fixture(t)
  const app = join(dir, "packages/ui")
  await mkdir(app, { recursive: true })
  await writeFile(join(app, "tsconfig.json"), '{"compilerOptions":{},"include":["src"]}')
  const config = {
    plugins: ["react", "typescript", "oxc"],
    rules: { "react/rules-of-hooks": "warn", "no-alert": "error" },
    overrides: [{ files: ["tests/*"], rules: { "no-alert": "off" } }],
    ignorePatterns: ["generated/**"],
  }
  const file = join(app, ".oxlintrc.json")
  await writeFile(file, JSON.stringify(config))
  await integrateTooling(dir, "ui")
  const actual = await readConfig(file)
  assert.equal(actual.rules!["no-alert"], "error")
  assert.deepEqual(actual.overrides, config.overrides)
  assert.deepEqual(actual.ignorePatterns, config.ignorePatterns)
  assert.equal(actual.rules!["react/rules-of-hooks"], undefined)
  const first = await readFile(file, "utf8")
  await integrateTooling(dir, "ui")
  assert.equal(await readFile(file, "utf8"), first)
})

test("real TypeScript resolves shared presets while keeping consumer-relative paths and environments", async () => {
  const apps = await readApplications(root)
  const consumers = apps.flatMap((app) =>
    app.type === "web"
      ? [[app.path, "tsconfig.json"]]
      : [
          [app.path, "tsconfig.app.json"],
          [app.path, "tsconfig.node.json"],
        ],
  )
  consumers.push(["packages/ui", "tsconfig.json"])
  for (const [app, filename] of consumers) {
    const directory = join(root, app)
    const config = showTsConfig(app, join(directory, filename))
    const options = config.compilerOptions
    assert(options)
    assert.equal(options.strict, true)
    assert.equal(options.noEmit, true)
    assert((config.files?.length ?? 0) > 0)
    if (filename === "tsconfig.node.json") {
      assert.equal(options.module?.toLowerCase(), "nodenext")
      assert.deepEqual(options.types, ["node"])
      assert(!(options.lib ?? []).some((lib) => lib.toLowerCase().includes("dom")))
    } else {
      assert.equal(options.jsx, "react-jsx")
      const pathTargets = Object.values(options.paths ?? {}).flat()
      assert(pathTargets.length > 0)
      for (const target of pathTargets) {
        assert.equal(resolve(directory, target.replace(/\/\*$/, "")), join(directory, "src"))
      }
    }
    if (options.tsBuildInfoFile) assert(resolve(directory, options.tsBuildInfoFile).startsWith(join(directory, "node_modules")))
    if (apps.find((entry) => entry.path === app)?.type === "extension" && filename === "tsconfig.app.json")
      assert(options.types?.includes("chrome"))
    if (apps.find((entry) => entry.path === app)?.type === "web")
      assert(options.plugins?.some((plugin) => plugin.name === "next"))
  }
})

test("real Oxlint rejects invalid React Hooks in both applications and the shared UI", async (t) => {
  const dir = await fixture(t)
  const file = join(dir, "Broken.tsx")
  await writeFile(
    file,
    'import { useState } from "react";\nexport function Broken({ enabled }: { enabled: boolean }) { if (enabled) useState(0); return null; }\n',
  )
  const apps = await readApplications(root)
  const viteApps = apps.filter((app) => app.type !== "web").map((app) => app.path)
  for (const app of [...viteApps, "packages/ui"]) {
    const result = spawnSync(process.execPath, [oxlint(app), "--config", join(root, app, ".oxlintrc.json"), file], {
      cwd: join(root, app),
      encoding: "utf8",
      timeout: lintTimeout,
    })
    assert.equal(result.status, 1, `${app}: ${result.error ?? result.stdout + result.stderr}`)
    assert.match(result.stdout + result.stderr, /rules-of-hooks/)
  }
  // Options must survive JSON inheritance too, not just rule severity.
  await writeFile(file, "export const answer = 42;\nexport function Probe() { return <div />; }\n")
  for (const app of viteApps) {
    const result = spawnSync(
      process.execPath,
      [oxlint(app), "--config", join(root, app, ".oxlintrc.json"), "--deny-warnings", file],
      { cwd: join(root, app), encoding: "utf8", timeout: lintTimeout },
    )
    assert.equal(result.status, 0, result.error ?? result.stdout + result.stderr)
  }
})

interface WorkspaceTypeScriptCandidate {
  consumer: string
  version: string
  bin: string
  specifier: string
}

async function discoverWorkspaceTypeScripts(repoRoot: string): Promise<{
  lowest: WorkspaceTypeScriptCandidate
  candidates: WorkspaceTypeScriptCandidate[]
}> {
  const consumers: string[] = ["."]
  for (const parent of ["apps", "packages"] as const) {
    const base = join(repoRoot, parent)
    if (!(await exists(base))) continue
    for (const entry of (await readdir(base, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const candidatePath = `${parent}/${entry.name}`
      if (await exists(join(repoRoot, candidatePath, "package.json"))) consumers.push(candidatePath)
    }
  }

  let catalogs: { default?: Record<string, string>; named?: Record<string, Record<string, string>> } | undefined
  const workspaceYamlPath = join(repoRoot, "pnpm-workspace.yaml")
  if (await exists(workspaceYamlPath)) {
    const parsed = parseDocument(await readFile(workspaceYamlPath, "utf8")).toJS() as {
      catalog?: Record<string, string>
      catalogs?: Record<string, Record<string, string>>
    }
    catalogs = { default: parsed?.catalog, named: parsed?.catalogs }
  }

  let lockImporters:
    | Record<
        string,
        {
          dependencies?: Record<string, { specifier?: string; version?: string }>
          devDependencies?: Record<string, { specifier?: string; version?: string }>
        }
      >
    | undefined
  const lockPath = join(repoRoot, "pnpm-lock.yaml")
  if (await exists(lockPath)) {
    const parsedLock = parsePnpmLockfile<{ importers?: typeof lockImporters }>(await readFile(lockPath, "utf8"))
    lockImporters = parsedLock.importers
  }

  const candidates: WorkspaceTypeScriptCandidate[] = []
  for (const consumer of consumers) {
    const manifestPath = join(repoRoot, consumer, "package.json")
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const specifier = manifest.dependencies?.typescript ?? manifest.devDependencies?.typescript
    if (typeof specifier !== "string") continue

    // Resolve strictly from the consumer's own node_modules so missing local installs cannot fall back to root.
    const localTsPkgPath = join(repoRoot, consumer, "node_modules/typescript/package.json")
    assert(
      await exists(localTsPkgPath),
      `Workspace ${consumer} declares typescript (${specifier}) but lacks local node_modules/typescript/package.json`,
    )
    const tsPkg = JSON.parse(await readFile(localTsPkgPath, "utf8")) as {
      version?: string
      bin?: string | Record<string, string>
    }
    assert(typeof tsPkg.version === "string" && semver.valid(tsPkg.version), `Invalid TypeScript version in ${consumer}`)
    const tscRel = typeof tsPkg.bin === "string" ? tsPkg.bin : tsPkg.bin?.tsc
    assert(typeof tscRel === "string" && tscRel.length > 0, `Missing bin.tsc in ${localTsPkgPath}`)
    const bin = resolve(dirname(localTsPkgPath), tscRel)
    assert(await exists(bin), `Resolved bin.tsc does not exist for ${consumer}: ${bin}`)

    if (specifier.startsWith("catalog:") && catalogs) {
      const catalogName = specifier.slice("catalog:".length)
      const expectedRange = catalogName ? catalogs.named?.[catalogName]?.typescript : catalogs.default?.typescript
      assert(typeof expectedRange === "string", `Missing catalog entry ${specifier} for typescript in ${consumer}`)
      assert(
        semver.satisfies(tsPkg.version, expectedRange),
        `Installed typescript ${tsPkg.version} in ${consumer} does not satisfy ${specifier} (${expectedRange})`,
      )
    } else if (!specifier.startsWith("catalog:") && semver.validRange(specifier)) {
      assert(
        semver.satisfies(tsPkg.version, specifier),
        `Installed typescript ${tsPkg.version} in ${consumer} does not satisfy ${specifier}`,
      )
    }

    if (lockImporters) {
      const importer = lockImporters[consumer]
      assert(importer, `Workspace ${consumer} missing from pnpm-lock.yaml importers`)
      const locked = importer.dependencies?.typescript ?? importer.devDependencies?.typescript
      assert(locked?.version, `Missing locked typescript entry for ${consumer} in pnpm-lock.yaml`)
      const lockedVersion = locked.version.split("(")[0]
      assert.equal(
        tsPkg.version,
        lockedVersion,
        `Installed typescript ${tsPkg.version} in ${consumer} diverges from lockfile ${lockedVersion}`,
      )
    }

    candidates.push({ consumer, version: tsPkg.version, bin, specifier })
  }

  candidates.sort((a, b) => semver.compare(a.version, b.version) || a.consumer.localeCompare(b.consumer))
  assert(candidates.length > 0, `No workspace TypeScript compiler found under ${repoRoot}`)
  return { lowest: candidates[0], candidates }
}

async function collectTsFiles(dir: string): Promise<string[]> {
  const results: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) results.push(...(await collectTsFiles(full)))
    else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name)) results.push(await realpath(full))
  }
  return results.sort()
}

function collectModuleImports(
  filePath: string,
  source: string,
): {
  allSpecifiers: Set<string>
  runtimeBindingsBySpecifier: Map<string, Set<string>>
} {
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const allSpecifiers = new Set<string>()
  const runtimeBindingsBySpecifier = new Map<string, Set<string>>()
  const ensure = (specifier: string) => {
    allSpecifiers.add(specifier)
    let bindings = runtimeBindingsBySpecifier.get(specifier)
    if (!bindings) {
      bindings = new Set<string>()
      runtimeBindingsBySpecifier.set(specifier, bindings)
    }
    return bindings
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      allSpecifiers.add(specifier)
      const clause = node.importClause
      if (clause && !clause.isTypeOnly) {
        const bindings = ensure(specifier)
        if (clause.name) bindings.add(clause.name.text)
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) bindings.add(el.propertyName?.text ?? el.name.text)
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      allSpecifiers.add(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      allSpecifiers.add(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return { allSpecifiers, runtimeBindingsBySpecifier }
}

test("shared UI compiles cleanly under the repository's minimum TypeScript version and build configs use @browser-client/build-config (A-06)", async () => {
  // Self-verify AST runtime import aggregation: exclude whole-statement `import type` and inline `type` specifiers,
  // and merge split runtime declarations for the same module.
  const synthetic = collectModuleImports(
    "synthetic.ts",
    [
      'import type { TypeOnlyDeclarationBinding } from "@browser-client/build-config/vite"',
      'import { type crxWorkerUrlPlugin, identityPlugin } from "@browser-client/build-config/vite"',
      'import { applicationSettings as settings } from "@browser-client/build-config/vite"',
      "// ../../scripts/lib/app-runtime.mts in comment must be ignored",
    ].join("\n"),
  )
  assert.equal(
    [...synthetic.allSpecifiers].some((spec) => spec.includes("scripts/lib/")),
    false,
  )
  const syntheticBindings = synthetic.runtimeBindingsBySpecifier.get("@browser-client/build-config/vite")
  assert.equal(syntheticBindings?.has("TypeOnlyDeclarationBinding"), false)
  assert.equal(syntheticBindings?.has("crxWorkerUrlPlugin"), false)
  assert.deepEqual([...(syntheticBindings ?? [])].sort(), ["applicationSettings", "identityPlugin"])

  const apps = await readApplications(root)
  const { lowest, candidates } = await discoverWorkspaceTypeScripts(root)
  assert(
    candidates.some((item) => item.consumer === "packages/ui") &&
      candidates.some((item) => item.consumer === "packages/build-config"),
    `Expected shared packages with TypeScript to be enumerated, got: ${candidates.map((c) => c.consumer).join(", ")}`,
  )

  // Verify the entire packages/ui/src tree compiles under the lowest installed TypeScript version in the workspace.
  const uiConfig = join(root, "packages/ui/tsconfig.json")
  const result = spawnSync(process.execPath, [lowest.bin, "--project", uiConfig, "--noEmit", "--listFiles"], {
    cwd: join(root, "packages/ui"),
    encoding: "utf8",
    timeout: lintTimeout,
  })
  assert.equal(
    result.status,
    0,
    `packages/ui failed typecheck under lowest workspace TypeScript ${lowest.version} (${lowest.consumer}): ${result.error ?? result.stdout + result.stderr}`,
  )
  const compiledFiles = new Set<string>()
  for (const line of result.stdout
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean)) {
    if (await exists(line)) {
      const info = await lstat(line)
      if (info.isFile()) compiledFiles.add(await realpath(line))
    }
  }
  const uiSourceFiles = await collectTsFiles(join(root, "packages/ui/src"))
  assert(uiSourceFiles.length > 0, "Expected TS/TSX source files in packages/ui/src")
  for (const sourceFile of uiSourceFiles) {
    assert(
      compiledFiles.has(sourceFile),
      `packages/ui source file was not checked by lowest TypeScript ${lowest.version}: ${sourceFile}`,
    )
  }

  for (const app of apps) {
    const configFile = join(root, app.path, app.type === "web" ? "next.config.ts" : "vite.config.ts")
    const source = await readFile(configFile, "utf8")
    const { allSpecifiers, runtimeBindingsBySpecifier } = collectModuleImports(configFile, source)
    assert.equal(
      [...allSpecifiers].some((specifier) => specifier.includes("scripts/lib/")),
      false,
      `${configFile} must import @browser-client/build-config instead of relative scripts/lib/* paths`,
    )
    const expectedSpecifier = app.type === "web" ? "@browser-client/build-config/next" : "@browser-client/build-config/vite"
    const runtimeBindings = runtimeBindingsBySpecifier.get(expectedSpecifier)
    assert(runtimeBindings, `${configFile} must have a runtime import from ${expectedSpecifier}`)
    const requiredBindings =
      app.type === "web"
        ? ["withVerificationResources"]
        : app.type === "extension"
          ? ["applicationSettings", "identityPlugin", "crxWorkerUrlPlugin"]
          : ["applicationSettings", "identityPlugin"]
    for (const binding of requiredBindings) {
      assert(runtimeBindings.has(binding), `${configFile} must runtime-import ${binding} from ${expectedSpecifier}`)
    }
  }
})

test("workspace TypeScript discovery covers empty, Vite-only, lowest-package, and missing local install cases (A-06)", async (t) => {
  const installFakeTs = async (base: string, version: string) => {
    const tsDir = join(base, "node_modules/typescript")
    await mkdir(join(tsDir, "bin"), { recursive: true })
    await writeFile(join(tsDir, "package.json"), JSON.stringify({ name: "typescript", version, bin: { tsc: "bin/tsc" } }))
    await writeFile(join(tsDir, "bin/tsc"), "#!/usr/bin/env node\n")
  }

  // 1. Empty app composition still discovers root + packages/*.
  const emptyRepo = await fixture(t)
  await writeFile(join(emptyRepo, "package.json"), JSON.stringify({ devDependencies: { typescript: "6.0.3" } }))
  await installFakeTs(emptyRepo, "6.0.3")
  await mkdir(join(emptyRepo, "packages/ui"), { recursive: true })
  await writeFile(join(emptyRepo, "packages/ui/package.json"), JSON.stringify({ devDependencies: { typescript: "7.0.2" } }))
  await installFakeTs(join(emptyRepo, "packages/ui"), "7.0.2")
  const emptyFound = await discoverWorkspaceTypeScripts(emptyRepo)
  assert.equal(emptyFound.lowest.consumer, ".")
  assert.equal(emptyFound.lowest.version, "6.0.3")
  assert.equal(emptyFound.candidates.length, 2)

  // 2. Vite-only composition discovers root, apps/admin, and packages/*.
  const viteRepo = await fixture(t)
  await writeFile(join(viteRepo, "package.json"), JSON.stringify({ devDependencies: { typescript: "6.0.3" } }))
  await installFakeTs(viteRepo, "6.0.3")
  await mkdir(join(viteRepo, "apps/admin"), { recursive: true })
  await writeFile(join(viteRepo, "apps/admin/package.json"), JSON.stringify({ devDependencies: { typescript: "7.0.2" } }))
  await installFakeTs(join(viteRepo, "apps/admin"), "7.0.2")
  const viteFound = await discoverWorkspaceTypeScripts(viteRepo)
  assert.equal(viteFound.lowest.consumer, ".")
  assert.equal(
    viteFound.candidates
      .map((c) => c.consumer)
      .sort()
      .join(","),
    ".,apps/admin",
  )

  // 3. Shared package holding the lowest TypeScript version wins over root and apps.
  await mkdir(join(viteRepo, "packages/shared-legacy"), { recursive: true })
  await writeFile(
    join(viteRepo, "packages/shared-legacy/package.json"),
    JSON.stringify({ devDependencies: { typescript: "5.8.2" } }),
  )
  await installFakeTs(join(viteRepo, "packages/shared-legacy"), "5.8.2")
  const pkgLowest = await discoverWorkspaceTypeScripts(viteRepo)
  assert.equal(pkgLowest.lowest.consumer, "packages/shared-legacy")
  assert.equal(pkgLowest.lowest.version, "5.8.2")

  // 4. Missing consumer-local node_modules/typescript fails closed instead of walking up to root.
  await mkdir(join(viteRepo, "apps/broken"), { recursive: true })
  await writeFile(join(viteRepo, "apps/broken/package.json"), JSON.stringify({ devDependencies: { typescript: "5.9.3" } }))
  await assert.rejects(discoverWorkspaceTypeScripts(viteRepo), /lacks local node_modules\/typescript\/package\.json/)
})

test("@browser-client/build-config enforces resource bounds, parity with scripts, duplicate JSON keys, regular files and identity projection", async (t) => {
  // Parity check between @browser-client/build-config/next and scripts/lib/verification-resources.mts across shared inputs.
  for (const env of [{}, { BROWSER_CLIENT_LOW_RESOURCE: "1" }]) {
    assert.equal(lowResourceVerification(env), scriptLowResourceVerification(env))
  }
  for (const invalid of ["0", "2", "true", ""]) {
    assert.throws(() => lowResourceVerification({ BROWSER_CLIENT_LOW_RESOURCE: invalid }))
    assert.throws(() => scriptLowResourceVerification({ BROWSER_CLIENT_LOW_RESOURCE: invalid }))
  }
  const sharedConfigs = [
    Object.freeze({ reactStrictMode: true } as {
      reactStrictMode: boolean
      experimental?: { cpus?: number; memoryBasedWorkersCount?: boolean; typedRoutes?: boolean }
    }),
    Object.freeze({
      reactStrictMode: false,
      customOption: "preserved",
      experimental: Object.freeze({ typedRoutes: true, cpus: 4, memoryBasedWorkersCount: true }),
    }),
  ]
  for (const cfg of sharedConfigs) {
    assert.equal(withVerificationResources(cfg, {}), cfg)
    assert.equal(scriptWithVerificationResources(cfg, {}), cfg)
    assert.deepEqual(
      withVerificationResources(cfg, { BROWSER_CLIENT_LOW_RESOURCE: "1" }),
      scriptWithVerificationResources(cfg, { BROWSER_CLIENT_LOW_RESOURCE: "1" }),
    )
  }

  assert.throws(() => identityPlugin({ instanceId: 'bad"id', type: "admin", legacy: false, integrationVersion: 1 }))
  assert.throws(() =>
    identityPlugin({ instanceId: 123 as unknown as string, type: "admin", legacy: false, integrationVersion: 1 }),
  )
  const validPlugin = identityPlugin({ instanceId: "admin", type: "admin", legacy: true, integrationVersion: 1 })
  assert.equal(
    validPlugin.transformIndexHtml.handler("<html><head></head></html>"),
    '<html data-app-namespace="admin" data-app-legacy="true"><head></head></html>',
  )

  const dir = await fixture(t)
  await mkdir(join(dir, "packages"), { recursive: true })
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "fixture-root" }))
  await writeFile(join(dir, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n  - packages/*\n")
  const appDir = join(dir, "apps/admin")
  await mkdir(appDir, { recursive: true })
  await writeFile(join(appDir, "package.json"), JSON.stringify({ name: "@browser-client/admin" }))
  const configFileUrl = pathToFileURL(join(appDir, "vite.config.ts"))
  // Include extra generator metadata plus rogue id/port fields in template-versions.json;
  // buildApplication must project only public identity fields and match readApplications() exactly.
  await writeFile(
    join(dir, "template-versions.json"),
    JSON.stringify({
      schemaVersion: 2,
      applications: {
        admin: {
          instanceId: "admin",
          type: "admin",
          legacy: true,
          integrationVersion: 1,
          generator: "create-vite",
          version: "8.4.4",
          generatedAt: "2026-01-01T00:00:00.000Z",
          id: "spoofed",
          port: 9999,
        },
      },
    }),
  )
  await writeFile(
    join(appDir, "app-identity.json"),
    JSON.stringify({ instanceId: "admin", type: "admin", legacy: true, integrationVersion: 1 }),
  )
  // Duplicate key using Unicode escape must be rejected even though JSON.parse accepts it.
  await writeFile(
    join(dir, "apps.config.json"),
    '{"schemaVersion":1,"apps":{"admin":{"type":"admin","port":5173},"\\u0061dmin":{"type":"admin","port":5174}}}',
  )
  assert.throws(() => applicationSettings(configFileUrl), /Duplicate configuration key: admin/)

  // Valid config matches readApplications() field-for-field with no leaked generator metadata or overridden id/port.
  const validConfig = JSON.stringify({ schemaVersion: 1, apps: { admin: { type: "admin", port: 5173 } } })
  await writeFile(join(dir, "apps.config.json"), validConfig)
  const resolved = applicationSettings(configFileUrl)
  const [fromRegistry] = await readApplications(dir)
  assert.deepEqual(resolved, fromRegistry)
  assert.equal("generator" in resolved, false)
  assert.equal("version" in resolved, false)
  assert.equal("generatedAt" in resolved, false)
  assert.equal(resolved.id, "admin")
  assert.equal(resolved.port, 5173)

  // Non-string instanceId (e.g. number) is rejected by both applicationSettings and readApplications.
  await writeFile(
    join(dir, "template-versions.json"),
    JSON.stringify({
      schemaVersion: 2,
      applications: { admin: { instanceId: 123, type: "admin", legacy: true, integrationVersion: 1 } },
    }),
  )
  assert.throws(() => applicationSettings(configFileUrl), /Invalid instance identity/)
  await assert.rejects(readApplications(dir), /Invalid instance identity/)

  // Restore valid identity, then verify symlinked apps.config.json is rejected.
  await writeFile(
    join(dir, "template-versions.json"),
    JSON.stringify({
      schemaVersion: 2,
      applications: { admin: { instanceId: "admin", type: "admin", legacy: true, integrationVersion: 1 } },
    }),
  )
  const target = join(dir, "real-apps.config.json")
  await writeFile(target, validConfig)
  await rm(join(dir, "apps.config.json"))
  await symlink(target, join(dir, "apps.config.json"))
  assert.throws(() => applicationSettings(configFileUrl), /must be a regular file/)
})
