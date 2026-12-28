import type { PackageManifest, VersionMap, Target } from "./contracts.mts"
import type { ToolConfig } from "./tooling.mts"
import { readFile, writeFile, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import ts from "typescript"
import { integrateTooling, readConfig } from "./tooling.mts"
import { applyCatalogs, readCatalogs } from "./catalogs.mts"
import { integrateGitignore } from "./gitignore.mts"
import { appTypes, type Application } from "./apps.mts"
import { copySource, preserveApp } from "./workspace.mts"

export const targets: Target[] = ["web", "admin", "extension"]
export const readJson = async <T = PackageManifest,>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8"))
export const writeJson = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2) + "\n")

export async function applicationSeed(root: string, type: Target, apps: readonly Pick<Application, "type">[]) {
  const base = join(root, "templates", type)
  const extensionDemo = type === "web" && apps.some((app) => app.type === "extension")
  const demo = join(root, "templates/web-extension-demo")
  const manifest = await readJson(join(base, "package.json"))
  if (extensionDemo) {
    const { dependencies } = await readJson(join(demo, "package.json"))
    manifest.dependencies = { ...manifest.dependencies, ...dependencies }
  }
  return {
    manifest,
    async copyTo(target: string) {
      await preserveApp(base, target)
      if (extensionDemo) {
        await copySource(join(demo, "src"), join(target, "src"))
        await copySource(join(demo, "browser-tests.config.mts"), join(target, "browser-tests.config.mts"))
      }
    },
  }
}

// Official template dependencies win; app-only dependencies/scripts are retained.
export function mergeManifest(
  template: PackageManifest,
  previous: PackageManifest = {},
  target: string,
  type = templateType(target),
) {
  const merged: PackageManifest & { dependencies: VersionMap; devDependencies: VersionMap; scripts: VersionMap } = {
    dependencies: {},
    devDependencies: {},
    scripts: {},
    ...previous,
    ...template,
    version: previous?.version ?? template.version,
    name: `@browser-client/${target}`,
    private: true,
  }
  for (const field of ["dependencies", "devDependencies", "scripts"] as const) {
    merged[field] = { ...previous?.[field], ...template[field] }
  }
  for (const field of ["dependencies", "devDependencies"] as const) {
    const other = field === "dependencies" ? "devDependencies" : "dependencies"
    for (const name of Object.keys(template[field] ?? {})) delete merged[other][name]
  }
  delete merged.packageManager
  merged.dependencies["@browser-client/ui"] = "workspace:*"
  if (type === "extension") {
    merged.dependencies["@browser-client/browser-agent"] = "workspace:*"
    merged.dependencies["@browser-client/extension-sdk"] = "workspace:*"
  }
  merged.devDependencies["@browser-client/build-config"] = "workspace:*"
  merged.devDependencies["@browser-client/typescript-config"] = "workspace:*"
  merged.devDependencies[type === "web" ? "@browser-client/eslint-config" : "@browser-client/oxlint-config"] = "workspace:*"
  if (type === "web") {
    merged.scripts.dev = "node ../../scripts/run-app.mts dev"
    merged.scripts.start = "node ../../scripts/run-app.mts start"
    merged.scripts.typecheck = "next typegen && tsc --noEmit"
  } else {
    merged.devDependencies["@tailwindcss/vite"] = "^4.1.0"
    merged.devDependencies.tailwindcss = "^4.1.0"
    merged.scripts.typecheck = "tsc -b"
    if (type === "extension") {
      merged.devDependencies["@types/chrome"] = "^0.3.5"
      merged.devDependencies["@crxjs/vite-plugin"] = previous.devDependencies?.["@crxjs/vite-plugin"] ?? "3.0.0"
      merged.scripts.dev = "vite"
      merged.scripts["preview:ui"] = "vite --mode preview-ui"
    }
  }
  return merged
}

export function templateType(value: string): Target {
  if (!appTypes.some((type) => type === value)) throw new Error(`Explicit template type is required for ${value}`)
  return value as Target
}

function replaceRequired(text: string, from: string, to: string, filename: string) {
  const first = text.indexOf(from)
  if (first === -1 || text.indexOf(from, first + from.length) !== -1)
    throw new Error(
      `Official template structure changed; cannot integrate ${filename}. Update scripts/lib/integrate.mts; the original app has not been replaced.`,
    )
  return text.replace(from, () => to)
}

function staticPropertyName(name: ts.PropertyName | undefined): string | null {
  if (!name) return null
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name)) {
    if (ts.isStringLiteralLike(name.expression) || ts.isNumericLiteral(name.expression)) return name.expression.text
  }
  return null
}

function collectBindingNames(name: ts.BindingName, out: Set<string>) {
  if (ts.isIdentifier(name)) {
    out.add(name.text)
    return
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) collectBindingNames(element.name, out)
  }
}

function collectHoistedVars(node: ts.Node, record: (name: string) => void) {
  if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)) return
  if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
    const names = new Set<string>()
    for (const decl of node.declarations) collectBindingNames(decl.name, names)
    for (const name of names) record(name)
  }
  ts.forEachChild(node, (child) => collectHoistedVars(child, record))
}

function containsIdentifier(node: ts.Node, target: string): boolean {
  let found = false
  const visit = (current: ts.Node) => {
    if (found) return
    if (ts.isIdentifier(current) && current.text === target) {
      found = true
      return
    }
    ts.forEachChild(current, visit)
  }
  visit(node)
  return found
}

function patchNextConfig(config: string, transpilePackages: readonly string[], filename: string): string {
  const fail: () => never = () => {
    throw new Error(
      `Official template structure changed; cannot integrate ${filename}. Update scripts/lib/integrate.mts; the original app has not been replaced.`,
    )
  }
  const inputCheck = ts.transpileModule(config, {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  })
  if (inputCheck.diagnostics?.length) fail()

  const sourceFile = ts.createSourceFile(filename, config, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let nextConfigObject: ts.ObjectLiteralExpression | null = null
  let nextConfigStatement: ts.VariableStatement | null = null
  let exportNextConfig: ts.Expression | null = null
  let exportStatement: ts.ExportAssignment | null = null
  const bindingCounts = new Map<string, number>()
  const recordBinding = (name: string) => {
    bindingCounts.set(name, (bindingCounts.get(name) ?? 0) + 1)
  }

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause) {
      const { name, namedBindings } = statement.importClause
      if (name) recordBinding(name.text)
      if (namedBindings && ts.isNamespaceImport(namedBindings)) {
        recordBinding(namedBindings.name.text)
      } else if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const el of namedBindings.elements) recordBinding(el.name.text)
      }
    } else if (ts.isImportEqualsDeclaration(statement)) {
      recordBinding(statement.name.text)
    } else if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const
      for (const decl of statement.declarationList.declarations) {
        const names = new Set<string>()
        collectBindingNames(decl.name, names)
        for (const name of names) recordBinding(name)
        if (ts.isIdentifier(decl.name) && decl.name.text === "nextConfig") {
          if (
            !isConst ||
            statement.declarationList.declarations.length !== 1 ||
            nextConfigObject !== null ||
            !decl.initializer ||
            !ts.isObjectLiteralExpression(decl.initializer)
          )
            fail()
          nextConfigObject = decl.initializer
          nextConfigStatement = statement
        }
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name &&
      ts.isIdentifier(statement.name)
    ) {
      recordBinding(statement.name.text)
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      if (exportNextConfig !== null) fail()
      if (!ts.isIdentifier(statement.expression) || statement.expression.text !== "nextConfig") fail()
      exportNextConfig = statement.expression
      exportStatement = statement
    } else {
      collectHoistedVars(statement, recordBinding)
    }
  }

  if ((bindingCounts.get("resolve") ?? 0) > 0 || (bindingCounts.get("withVerificationResources") ?? 0) > 0) fail()
  if (
    !nextConfigObject ||
    !nextConfigStatement ||
    !exportNextConfig ||
    !exportStatement ||
    bindingCounts.get("nextConfig") !== 1
  )
    fail()
  for (const statement of sourceFile.statements) {
    if (statement === nextConfigStatement || statement === exportStatement) continue
    if (containsIdentifier(statement, "nextConfig")) fail()
  }

  let turbopackObj: ts.ObjectLiteralExpression | null = null
  for (const prop of nextConfigObject.properties) {
    if (ts.isSpreadAssignment(prop)) fail()
    const key = staticPropertyName(prop.name)
    if (key === null || key === "transpilePackages") fail()
    if (key === "turbopack") {
      if (turbopackObj !== null || !ts.isPropertyAssignment(prop) || !ts.isObjectLiteralExpression(prop.initializer)) fail()
      turbopackObj = prop.initializer
    }
  }

  const edits: Array<{ start: number; end: number; text: string }> = []
  const transpileLine = `\n  transpilePackages: [${transpilePackages.map((name) => JSON.stringify(name)).join(", ")}],`
  const nextConfigInsertAt = nextConfigObject.getStart(sourceFile) + 1

  if (turbopackObj) {
    for (const prop of turbopackObj.properties) {
      if (ts.isSpreadAssignment(prop)) fail()
      const key = staticPropertyName(prop.name)
      if (key === null || key === "root") fail()
    }
    const turbopackInsertAt = turbopackObj.getStart(sourceFile) + 1
    edits.push({ start: turbopackInsertAt, end: turbopackInsertAt, text: '\n    root: resolve(process.cwd(), "../.."),' })
    edits.push({ start: nextConfigInsertAt, end: nextConfigInsertAt, text: transpileLine })
  } else {
    edits.push({
      start: nextConfigInsertAt,
      end: nextConfigInsertAt,
      text: `${transpileLine}\n  turbopack: { root: resolve(process.cwd(), "../..") },`,
    })
  }

  edits.push({
    start: exportNextConfig.getStart(sourceFile),
    end: exportNextConfig.getEnd(),
    text: "withVerificationResources(nextConfig)",
  })

  edits.sort((a, b) => b.start - a.start)
  let updated = config
  for (const edit of edits) {
    updated = updated.slice(0, edit.start) + edit.text + updated.slice(edit.end)
  }

  const result =
    'import { withVerificationResources } from "@browser-client/build-config/next";\nimport { resolve } from "node:path";\n' +
    updated
  const outputCheck = ts.transpileModule(result, {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  })
  if (outputCheck.diagnostics?.length) fail()
  return result
}

async function patchJsonc(path: string, edit: (value: ToolConfig) => void) {
  const value = await readConfig(path)
  edit(value)
  await writeJson(path, value)
}

export async function integrate(
  root: string,
  target: string,
  previous: PackageManifest = {},
  prepared?: PackageManifest,
  definition?: Application,
) {
  const type = definition?.type ?? templateType(target)
  const app = join(root, "apps", target)
  await integrateGitignore(app)
  // create-next-app may emit a standalone pnpm workspace. Keep one root only,
  // otherwise adding a dependency from apps/web cannot resolve workspace:*.
  await rm(join(app, "pnpm-workspace.yaml"), { force: true })
  const template = await readJson(join(app, "package.json"))
  const manifest = applyCatalogs(prepared ?? mergeManifest(template, previous, target, type), await readCatalogs(root), type)
  await writeJson(join(app, "package.json"), manifest)
  const ui = await readJson<{ tailwind?: Record<string, unknown> }>(join(root, "packages/ui/components.json"))
  await writeJson(join(app, "components.json"), {
    ...ui,
    rsc: type === "web",
    tailwind: { ...ui.tailwind, css: "../../packages/ui/src/styles/globals.css" },
    aliases: {
      components: "@/components",
      hooks: "@/hooks",
      lib: "@/lib",
      utils: "@browser-client/ui/lib/utils",
      ui: "@browser-client/ui/components",
    },
  })
  if (type === "web") {
    const dependencies = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    }
    const sdk = "@browser-client/extension-sdk"
    const agent = "@browser-client/browser-agent"
    const transpilePackages = ["@browser-client/ui"]
    if (dependencies[agent] || dependencies[sdk]) transpilePackages.push(agent)
    if (dependencies[sdk]) transpilePackages.push(sdk)
    const file = join(app, "next.config.ts")
    const config = patchNextConfig(await readFile(file, "utf8"), transpilePackages, file)
    await writeFile(file, config)
  } else {
    const file = join(app, "vite.config.ts")
    let config = await readFile(file, "utf8")
    config = 'import tailwindcss from "@tailwindcss/vite"\nimport { fileURLToPath, URL } from "node:url"\n' + config
    const extension = type === "extension"
    if (definition)
      config =
        `import { applicationSettings, ${extension ? "crxWorkerUrlPlugin, " : ""}identityPlugin } from "@browser-client/build-config/vite"\nconst application = applicationSettings(import.meta.url)\n` +
        config
    else if (extension) config = 'import { crxWorkerUrlPlugin } from "@browser-client/build-config/vite"\n' + config
    config = replaceRequired(
      config,
      "plugins: [react()]",
      extension
        ? `plugins: [
  {
    name: "browser-client:theme-bootstrap",
    apply: "serve",
    enforce: "pre",
    resolveId(id) {
      if (id === "/theme-init.js") {
        return fileURLToPath(new URL("../../packages/ui/src/lib/theme-init.js", import.meta.url))
      }
    },
  },
  crxWorkerUrlPlugin(),
  react(), tailwindcss(), ...(mode === "preview-ui" ? [] : [crx({ manifest })])
]`
        : "plugins: [react(), tailwindcss()]",
      file,
    )
    if (extension) {
      config = 'import { crx } from "@crxjs/vite-plugin"\nimport manifest from "./manifest.config.ts"\n' + config
      config = replaceRequired(config, "\n})", "\n}))", file)
      config = replaceRequired(
        config,
        "export default defineConfig",
        `${definition ? "const port = application.port" : "const port = Number(process.env.EXTENSION_DEV_PORT ?? 5174)"}\n\nexport default defineConfig`,
        file,
      )
    }
    config = replaceRequired(
      config,
      "defineConfig({",
      `${extension ? "defineConfig(({ command, mode }) => ({" : "defineConfig({"}
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { host: "127.0.0.1", ${extension ? "port, strictPort: true, ws: { clientPort: port }" : `port: ${definition ? "application.port" : "5173"}, strictPort: true`} },${extension ? '\n  build: { outDir: command === "serve" ? "dist-dev" : "dist" },' : ""}`,
      file,
    )
    if (definition) config = replaceRequired(config, "plugins: [", "plugins: [identityPlugin(application), ", file)
    await writeFile(file, config)
    for (const filename of ["tsconfig.json", "tsconfig.app.json"]) {
      await patchJsonc(join(app, filename), (ts) => {
        ts.compilerOptions ??= {}
        ts.compilerOptions.paths = { ...ts.compilerOptions.paths, "@/*": ["./src/*"] }
        if (filename === "tsconfig.app.json") {
          ts.compilerOptions.strict = true
          if (type === "extension") ts.compilerOptions.types = [...new Set([...(ts.compilerOptions.types ?? []), "chrome"])]
        }
      })
    }
  }
  await integrateTooling(root, target, type)
  await mkdir(join(app, "src/components"), { recursive: true })
}
