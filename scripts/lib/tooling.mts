export interface ToolConfig {
  extends?: string | string[]
  compilerOptions?: Record<string, unknown> & { types?: string[]; paths?: Record<string, string[]>; strict?: boolean }
  plugins?: string[]
  rules?: Record<string, unknown>
  [key: string]: unknown
}
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { parse } from "jsonc-parser"

export async function readConfig(file: string): Promise<ToolConfig> {
  const errors: import("jsonc-parser").ParseError[] = []
  const config: ToolConfig = parse(await readFile(file, "utf8"), errors, { allowTrailingComma: true })
  if (errors.length || !config || typeof config !== "object" || Array.isArray(config))
    throw new Error(`Cannot parse configuration: ${file}`)
  return config
}

const writeConfig = (file: string, config: ToolConfig) => writeFile(file, JSON.stringify(config, null, 2) + "\n")
const list = (value?: string | string[]) => (value === undefined ? [] : Array.isArray(value) ? value : [value])

// Read our presets before installing the staged workspace's dependencies.
async function inherited(
  file: string,
  field: "compilerOptions" | "rules",
  seen = new Set<string>(),
): Promise<Record<string, unknown>> {
  file = resolve(file)
  if (seen.has(file)) throw new Error(`Shared configuration has circular inheritance: ${file}`)
  const config = await readConfig(file)
  const result = {}
  for (const parent of list(config.extends)) {
    if (!parent.startsWith("./")) throw new Error(`Shared presets must use relative inheritance within the package: ${parent}`)
    Object.assign(result, await inherited(resolve(dirname(file), parent), field, new Set([...seen, file])))
  }
  return { ...result, ...config[field] }
}

function sameCompilerOption(key: string, a: unknown, b: unknown) {
  // TypeScript's enum values and lib names are case insensitive.
  const normalize = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(normalize) : typeof value === "string" ? value.toLowerCase() : value
  const values = [a, b].map((value) =>
    ["target", "module", "moduleResolution", "jsx", "lib"].includes(key) ? normalize(value) : value,
  )
  return isDeepStrictEqual(values[0], values[1])
}

export async function shareTypeScript(root: string, app: string, filename: string, preset: string) {
  const file = join(app, filename)
  const config = await readConfig(file)
  const shared = `@browser-client/typescript-config/${preset}.json`
  const parents = list(config.extends).filter((parent) => !parent.startsWith("@browser-client/typescript-config/"))
  const defaults = await inherited(join(root, "packages/typescript-config", `${preset}.json`), "compilerOptions")
  // These options belong to the project preset. Reinit must not reinstate an
  // official default over a deliberate edit to that shared preset.
  for (const [key, value] of Object.entries(config.compilerOptions ?? {})) {
    if (!Object.hasOwn(defaults, key)) continue
    if (!sameCompilerOption(key, value, defaults[key]))
      console.log(`${filename}: ${key} uses the shared preset; the official template differs. Review as needed.`)
    delete config.compilerOptions?.[key]
  }
  config.extends = parents.length ? [...parents, shared] : shared
  if (config.compilerOptions && !Object.keys(config.compilerOptions).length) delete config.compilerOptions
  await writeConfig(file, config)
}

async function shareOxlint(root: string, app: string, preset: string) {
  const file = join(app, ".oxlintrc.json")
  const config = await readConfig(file)
  const shared = `./node_modules/@browser-client/oxlint-config/${preset}.json`
  const parents = list(config.extends).filter((parent) => !parent.startsWith("./node_modules/@browser-client/oxlint-config/"))
  const presetFile = join(root, "packages/oxlint-config", `${preset}.json`)
  const rules = await inherited(presetFile, "rules")
  // Find the nearest explicit plugin list in our shared preset chain.
  async function plugins(file: string): Promise<string[] | undefined> {
    const value = await readConfig(file)
    if (value.plugins) return value.plugins
    const parent = list(value.extends).at(-1)
    return parent ? plugins(resolve(dirname(file), parent)) : undefined
  }
  if (!parents.length && isDeepStrictEqual(config.plugins, await plugins(presetFile))) delete config.plugins
  for (const [key, value] of Object.entries(config.rules ?? {})) {
    if (!Object.hasOwn(rules, key)) continue
    if (!isDeepStrictEqual(value, rules[key]))
      console.log(`.oxlintrc.json: ${key} uses shared rules; the official template differs. Review as needed.`)
    delete config.rules?.[key]
  }
  if (config.rules && !Object.keys(config.rules).length) delete config.rules
  config.extends = [...parents, shared]
  await writeConfig(file, config)
}

export async function integrateTooling(root: string, target: string, type = target) {
  const app = join(root, target === "ui" ? "packages/ui" : `apps/${target}`)
  if (type === "web") {
    await shareTypeScript(root, app, "tsconfig.json", "nextjs")
    const tsconfig = await readConfig(join(app, "tsconfig.json"))
    const excluded = tsconfig.exclude ?? []
    if (!Array.isArray(excluded) || !excluded.every((value: unknown) => typeof value === "string"))
      throw new Error("Invalid Next TypeScript exclude list")
    // These native Node modules are checked by the tooling compiler, rather
    // than pulling the entire engineering toolchain into Next's TS program.
    tsconfig.exclude = [...new Set([...excluded, "tests", "browser-tests.config.mts"])]
    await writeConfig(join(app, "tsconfig.json"), tsconfig)
    const file = join(app, "eslint.config.mjs")
    let config = await readFile(file, "utf8")
    if (!config.includes('"@browser-client/eslint-config/base"')) {
      const marker = "defineConfig(["
      const first = config.indexOf(marker)
      if (first === -1 || config.indexOf(marker, first + marker.length) !== -1)
        throw new Error(`Official template structure changed; cannot integrate shared ESLint configuration into ${file}.`)
      config =
        'import sharedConfig from "@browser-client/eslint-config/base";\n' +
        config.replace(marker, () => "defineConfig([\n  ...sharedConfig,")
      await writeFile(file, config)
    }
  } else {
    if (target === "ui") await shareTypeScript(root, app, "tsconfig.json", "react")
    else {
      await shareTypeScript(root, app, "tsconfig.app.json", "vite")
      await shareTypeScript(root, app, "tsconfig.node.json", "vite-node")
    }
    await shareOxlint(root, app, target === "ui" ? "react" : "react-app")
  }
}
