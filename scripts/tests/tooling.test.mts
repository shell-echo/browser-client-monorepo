import assert from "node:assert/strict"
import { readApplications } from "../lib/apps.mts"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { copySource } from "../lib/workspace.mts"
import { readConfig, shareTypeScript, integrateTooling } from "../lib/tooling.mts"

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
