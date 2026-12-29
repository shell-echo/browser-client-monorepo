import { createHash } from "node:crypto"
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { format, resolveConfig } from "prettier"
import ts from "typescript"
import type { Application, PackageManifest } from "./contracts.mts"
import { readJson, writeJson } from "./integrate.mts"
import { exists } from "./workspace.mts"

const BUILD_ADAPTER_SPECIFIERS: Record<Application["type"], ReadonlyMap<string, string>> = {
  web: new Map([["../../scripts/lib/verification-resources.mts", "@browser-client/build-config/next"]]),
  admin: new Map([["../../scripts/lib/app-runtime.mts", "@browser-client/build-config/vite"]]),
  extension: new Map([["../../scripts/lib/app-runtime.mts", "@browser-client/build-config/vite"]]),
}

const STARTER_FIXTURE_SPECIFIERS: ReadonlyMap<string, string> = new Map([
  ["../../scripts/lib/client-page-verification.mts", "../../scripts/fixtures/starters/client-page.mts"],
  ["../../scripts/lib/web-verification.mts", "../../scripts/fixtures/starters/web.mts"],
  ["../../scripts/lib/admin-verification.mts", "../../scripts/fixtures/starters/admin.mts"],
  ["../../scripts/lib/extension-verification.mts", "../../scripts/fixtures/starters/extension.mts"],
  ["../../scripts/lib/extension-bridge-verification.mts", "../../scripts/fixtures/starters/extension-bridge.mts"],
  ["../../scripts/lib/editor-verification.mts", "../../scripts/fixtures/starters/editor.mts"],
])

// Exact LF-normalized SHA-256 digests of known unmodified historical starter files (`f7551fd` and `476005d`).
// Matching exact digests guarantees customized business code is never overwritten during restore.
const LEGACY_STARTER_HASHES = {
  extensionViteConfigPre476005d: new Set(["bba921f8e10ca3b814eeed2a2fe40f02b1524b75b11ee90da395025f1ff336e5"]),
  themeInitPre77164b9: new Set(["05e8b9ec0f7a04ee19f2382a04a9305ea7e889b4d0b1e644638d73cb39a1b24a"]),
  adminHomePre476005d: new Set(["21100a5186fcfc58589ed6b776413c3339bd74faeb81259b52872b05570772f8"]),
  webSiteHeaderPre476005d: new Set(["181cc5f8b93bef346152c9c801c7cf93d22cbe7b7d77c611c1a1ec634d7d4426"]),
  webPagePre476005d: new Set([
    "6980952bb0c05948722a68cb4f53d41d4e32ce3f19dfbfe3ced2ed3494e5f42b", // f7551fd apps/web
    "1b8419788a3eb628542ea9f15f0d437164f911a86ab60f90dfda56ab7476a8c4", // f7551fd templates/web
  ]),
  webExtensionDemoPre476005d: new Set(["b014eea6954d8fd024413c7b027fd6828819c12101363b34acfdb6f625ce2318"]),
  extensionOptionsPre476005d: new Set(["7d8311f1576e4d937adccb975806af66e9d5c8fa2b11f9c3b844835b76c562bd"]),
  extensionPopupPre476005d: new Set(["858867bc169db1b21d4483071d32de32708876093a0be0dd6aa15d5de80d63e3"]),
  extensionConnectionsPre476005d: new Set(["e8eb4d6b6a97eccc989561b1e534f85572df523c7f51f8bd5b7b3b1752e201aa"]),
  extensionSettingsPre476005d: new Set(["b5f4dbd9c55e20db0c262cef7d5a59a2f18d70e6e9f97003faa461bb8f9b231f"]),
  extensionSettingsTestPre476005d: new Set(["534aebe4a31655d3b49f9b9f79223f448d4a47fed74e0eb754d0679a26fd8739"]),
  extensionContentPreB04: new Set([
    "f04acc4811707b6efde1da5d3cfaf902a9d626f7c8c285371ff0409a6c94fb9d", // 476005d
    "659e1b1d121bd6f8d549b98cca05ae51492eabd4517cf370b897cc80ca024b5c", // f7551fd
  ]),
  extensionBackgroundPreB04: new Set([
    "b1f0f8b33acf9bb4482083d2db14d7543d3832a01e988a66bce07568b392398b", // 476005d
    "1204a44db45f16580dece4b86d6101e6d19b2b6279c7a6d0ace43522b4ee9939", // f7551fd
  ]),
} as const

function sha256Normalized(source: string): string {
  return createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex")
}

async function copyIfPresent(sourcePath: string, destPath: string): Promise<boolean> {
  if (!(await exists(sourcePath))) return false
  await mkdir(dirname(destPath), { recursive: true })
  await copyFile(sourcePath, destPath)
  return true
}

async function ensureMissingTemplateFile(sourcePath: string, destPath: string): Promise<boolean> {
  if ((await exists(destPath)) || !(await exists(sourcePath))) return false
  await mkdir(dirname(destPath), { recursive: true })
  await copyFile(sourcePath, destPath)
  return true
}

async function migrateExactStarterFile(
  appDir: string,
  appPath: string,
  relPath: string,
  knownHashes: ReadonlySet<string>,
  templateSourcePath: string,
  migratedFiles: string[],
): Promise<boolean> {
  const destPath = join(appDir, relPath)
  if (!(await exists(destPath)) || !(await exists(templateSourcePath))) return false
  const digest = sha256Normalized(await readFile(destPath, "utf8"))
  if (!knownHashes.has(digest)) return false
  await copyFile(templateSourcePath, destPath)
  migratedFiles.push(`${appPath}/${relPath}`)
  return true
}

async function rewriteModuleSpecifiers(filePath: string, replacements: ReadonlyMap<string, string>): Promise<boolean> {
  if (!(await exists(filePath))) return false
  const original = await readFile(filePath, "utf8")
  const sourceFile = ts.createSourceFile(filePath, original, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const edits: Array<{ start: number; end: number; value: string }> = []

  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const replacement = replacements.get(node.moduleSpecifier.text)
      if (replacement !== undefined) {
        edits.push({
          start: node.moduleSpecifier.getStart(sourceFile) + 1,
          end: node.moduleSpecifier.getEnd() - 1,
          value: replacement,
        })
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const replacement = replacements.get(node.arguments[0].text)
      if (replacement !== undefined) {
        edits.push({
          start: node.arguments[0].getStart(sourceFile) + 1,
          end: node.arguments[0].getEnd() - 1,
          value: replacement,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  if (edits.length === 0) return false
  edits.sort((a, b) => b.start - a.start)
  let updated = original
  for (const edit of edits) {
    updated = updated.slice(0, edit.start) + edit.value + updated.slice(edit.end)
  }
  const prettierConfig = await resolveConfig(filePath, { editorconfig: true })
  const formatted = prettierConfig ? await format(updated, { ...prettierConfig, plugins: [], filepath: filePath }) : updated
  await writeFile(filePath, formatted)
  return true
}

async function collectTsxFiles(dir: string): Promise<string[]> {
  if (!(await exists(dir))) return []
  const files: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await collectTsxFiles(full)))
    else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name)) files.push(full)
  }
  return files.sort()
}

const CANONICAL_EXTENSION_VITE_CONFIG = [
  'import { crx } from "@crxjs/vite-plugin"',
  'import manifest from "./manifest.config.ts"',
  'import tailwindcss from "@tailwindcss/vite"',
  'import { fileURLToPath, URL } from "node:url"',
  'import react from "@vitejs/plugin-react"',
  'import { defineConfig } from "vite"',
  'import { applicationSettings, crxWorkerUrlPlugin, identityPlugin } from "@browser-client/build-config/vite"',
  "",
  "// https://vite.dev/config/",
  "const application = applicationSettings(import.meta.url)",
  "const port = application.port",
  "",
  "export default defineConfig(({ command, mode }) => ({",
  '  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },',
  '  server: { host: "127.0.0.1", port, strictPort: true, ws: { clientPort: port } },',
  '  build: { outDir: command === "serve" ? "dist-dev" : "dist" },',
  "  plugins: [",
  "    identityPlugin(application),",
  "    {",
  '      name: "browser-client:theme-bootstrap",',
  '      apply: "serve",',
  '      enforce: "pre",',
  "      resolveId(id) {",
  '        if (id === "/theme-init.js") {',
  '          return fileURLToPath(new URL("../../packages/ui/src/lib/theme-init.js", import.meta.url))',
  "        }",
  "      },",
  "    },",
  "    crxWorkerUrlPlugin(),",
  "    react(),",
  "    tailwindcss(),",
  '    ...(mode === "preview-ui" ? [] : [crx({ manifest })]),',
  "  ],",
  "}))",
  "",
].join("\n")

function hasRuntimeBuildImport(filePath: string, source: string, specifier: string, bindingName: string): boolean {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (statement.moduleSpecifier.text !== specifier) continue
    const clause = statement.importClause
    if (!clause || clause.isTypeOnly) continue
    const named = clause.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const element of named.elements) {
      if (element.isTypeOnly) continue
      const imported = element.propertyName?.text ?? element.name.text
      if (imported === bindingName) return true
    }
  }
  return false
}

const LEGACY_UI_BRAND_REPO_LINK = "__BC_LEGACY_REPO_LINK__"
const LEGACY_UI_CONTRACT_PATH = "/__browser_client_virtual__/legacy-ui-contract.d.ts"
const LEGACY_UI_CONTRACT_SOURCE = `
interface Function {}
interface Object {}
interface Boolean {}
interface Number {}
interface String {}
interface IArguments {}
interface RegExp {}
interface Iterable<T> { [Symbol.iterator](): { next(): { value: T; done?: boolean } } }
interface ReadonlyArray<T> extends Iterable<T> { readonly length: number; readonly [n: number]: T }
interface Array<T> extends ReadonlyArray<T> { length: number; [n: number]: T }
interface SymbolConstructor { readonly iterator: unique symbol }
declare const Symbol: SymbolConstructor;
interface PromiseLike<T> {
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | undefined | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined | null,
  ): PromiseLike<TResult1 | TResult2>;
}
interface Promise<T> extends PromiseLike<T> {
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | undefined | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined | null,
  ): Promise<TResult1 | TResult2>;
}
type Record<K extends string | number | symbol, T> = { [P in K]: T };
declare const ${LEGACY_UI_BRAND_REPO_LINK}: unique symbol;
type LegacyRepoLinkComponent = {
  (props: { href: string; [key: string]: unknown }): unknown;
  readonly [${LEGACY_UI_BRAND_REPO_LINK}]: true;
};
declare module "@browser-client/ui/components/client-page" {
  export const ClientPage: (props: Record<string, unknown>) => unknown;
}
declare module "@browser-client/ui/components/repository-link" {
  export const repositoryUrl: string;
  export const RepositoryLink: LegacyRepoLinkComponent;
}
`

function typeHasBrand(type: ts.Type | undefined, brandName: string, seen = new Set<ts.Type>()): boolean {
  if (!type || seen.has(type)) return false
  seen.add(type)
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => typeHasBrand(member, brandName, seen))
  }
  return type.getProperties().some((prop) => String(prop.escapedName).includes(brandName))
}

function bindingElementPropertyName(element: ts.BindingElement): string | undefined {
  if (!element.propertyName) return ts.isIdentifier(element.name) ? element.name.text : undefined
  if (ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName)) return element.propertyName.text
  if (ts.isComputedPropertyName(element.propertyName) && ts.isStringLiteral(element.propertyName.expression)) {
    return element.propertyName.expression.text
  }
  return undefined
}

async function collectLegacyUiWarnings(appDir: string, appPath: string): Promise<string[]> {
  const warnings: string[] = []
  const files = await collectTsxFiles(join(appDir, "src"))
  if (files.length === 0) return warnings

  const sourceMap = new Map<string, string>([[LEGACY_UI_CONTRACT_PATH, LEGACY_UI_CONTRACT_SOURCE]])
  await Promise.all(
    files.map(async (file) => {
      sourceMap.set(file, await readFile(file, "utf8"))
    }),
  )

  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    noLib: true,
    noEmit: true,
    skipLibCheck: true,
    allowJs: true,
    allowImportingTsExtensions: true,
    paths: { "@/*": [join(appDir, "src/*")] },
  }
  const host: ts.CompilerHost = {
    getSourceFile(fileName, languageVersion) {
      const text = sourceMap.get(fileName)
      if (text === undefined) return undefined
      const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      return ts.createSourceFile(fileName, text, languageVersion, true, kind)
    },
    writeFile() {},
    getCurrentDirectory: () => appDir,
    getDirectories: () => [],
    fileExists: (fileName) => sourceMap.has(fileName),
    readFile: (fileName) => sourceMap.get(fileName),
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDefaultLibFileName: () => LEGACY_UI_CONTRACT_PATH,
  }

  const program = ts.createProgram({ rootNames: [LEGACY_UI_CONTRACT_PATH, ...files], options, host })
  const checker = program.getTypeChecker()

  // Locate the exact virtual declaration node for removed `repositoryUrl` so diagnostics trace symbol origin
  // (including `export *` barrels and annotated destructuring) without propagating false positives to app data.
  let repoUrlDecl: ts.VariableDeclaration | undefined
  const contractSf = program.getSourceFile(LEGACY_UI_CONTRACT_PATH)
  if (contractSf) {
    const findRepoUrlDecl = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "repositoryUrl") {
        repoUrlDecl = node
      }
      ts.forEachChild(node, findRepoUrlDecl)
    }
    findRepoUrlDecl(contractSf)
  }

  const resolvesToRepoUrl = (symbol: ts.Symbol | undefined): boolean => {
    if (!repoUrlDecl) return false
    let current = symbol
    const seen = new Set<ts.Symbol>()
    while (current && !seen.has(current)) {
      seen.add(current)
      if (current.valueDeclaration === repoUrlDecl || current.declarations?.includes(repoUrlDecl)) return true
      if (current.flags & ts.SymbolFlags.Alias) {
        const next = checker.getAliasedSymbol(current)
        if (!next || next === current) break
        current = next
      } else {
        break
      }
    }
    return false
  }

  const typeHasRepoUrlProperty = (type: ts.Type | undefined, propertyName: string | undefined): boolean => {
    if (!type || !propertyName) return false
    if (type.isUnionOrIntersection()) {
      return type.types.some((member) => typeHasRepoUrlProperty(member, propertyName))
    }
    return resolvesToRepoUrl(type.getProperty(propertyName))
  }

  const collectStringLiterals = (type: ts.Type | undefined): string[] => {
    if (!type) return []
    if (type.isStringLiteral()) return [type.value]
    if (type.isUnion()) return type.types.flatMap((member) => collectStringLiterals(member))
    return []
  }

  const collectCallSignatures = (type: ts.Type | undefined): readonly ts.Signature[] => {
    if (!type) return []
    const nonNull = checker.getNonNullableType(type)
    if (nonNull.isUnion()) return nonNull.types.flatMap((member) => collectCallSignatures(member))
    return nonNull.getCallSignatures()
  }

  const bindingPropertyKeys = (element: ts.BindingElement): string[] => {
    const literal = bindingElementPropertyName(element)
    if (literal !== undefined) return [literal]
    if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) {
      return collectStringLiterals(checker.getTypeAtLocation(element.propertyName.expression))
    }
    return []
  }

  const collectIteratedTypes = (type: ts.Type | undefined, awaited: boolean, location: ts.Node): ts.Type[] => {
    if (!type) return []
    const nonNull = checker.getNonNullableType(type)
    if (nonNull.isUnion()) return nonNull.types.flatMap((member) => collectIteratedTypes(member, awaited, location))
    const found: ts.Type[] = []
    const push = (candidate: ts.Type | undefined) => {
      if (!candidate) return
      found.push(awaited ? (checker.getAwaitedType(candidate) ?? candidate) : candidate)
    }
    push(checker.getIndexTypeOfType(nonNull, ts.IndexKind.Number))
    const iterSym = nonNull.getProperties().find((prop) => String(prop.escapedName).includes("iterator"))
    if (iterSym) {
      const iterFnType = checker.getTypeOfSymbolAtLocation(iterSym, location)
      for (const sig of collectCallSignatures(iterFnType)) {
        const nextSym = sig.getReturnType().getProperty("next")
        if (!nextSym) continue
        const nextFnType = checker.getTypeOfSymbolAtLocation(nextSym, location)
        for (const nextSig of collectCallSignatures(nextFnType)) {
          const resultType = awaited
            ? (checker.getAwaitedType(nextSig.getReturnType()) ?? nextSig.getReturnType())
            : nextSig.getReturnType()
          const valueSym = resultType.getProperty("value")
          if (valueSym) push(checker.getTypeOfSymbolAtLocation(valueSym, location))
        }
      }
    }
    return found
  }

  for (const file of files) {
    const sf = program.getSourceFile(file)
    if (!sf) continue
    const rel = `${appPath}/${relative(appDir, file).replaceAll("\\", "/")}`
    let importsClientPage = false
    let importsRepositoryUrl = false
    let missingRepositoryLinkHref = false

    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === "@browser-client/ui/components/client-page"
      ) {
        importsClientPage = true
      }

      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "@browser-client/ui/components/client-page"
      ) {
        importsClientPage = true
      }

      if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
        if (resolvesToRepoUrl(checker.getSymbolAtLocation(node.name))) {
          importsRepositoryUrl = true
        }
      }

      if (ts.isPropertyAccessExpression(node)) {
        if (resolvesToRepoUrl(checker.getSymbolAtLocation(node.name))) {
          importsRepositoryUrl = true
        }
      }

      if (ts.isElementAccessExpression(node)) {
        const keys =
          ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)
            ? [node.argumentExpression.text]
            : collectStringLiterals(checker.getTypeAtLocation(node.argumentExpression))
        if (keys.length > 0) {
          const objectType = checker.getTypeAtLocation(node.expression)
          if (keys.some((key) => typeHasRepoUrlProperty(objectType, key))) {
            importsRepositoryUrl = true
          }
        }
      }

      if (ts.isObjectBindingPattern(node)) {
        const sourceTypes: ts.Type[] = []
        const parent = node.parent
        if (ts.isVariableDeclaration(parent)) {
          if (parent.initializer) {
            sourceTypes.push(checker.getTypeAtLocation(parent.initializer))
          } else if (ts.isVariableDeclarationList(parent.parent) && ts.isForOfStatement(parent.parent.parent)) {
            const forOf = parent.parent.parent
            sourceTypes.push(
              ...collectIteratedTypes(checker.getTypeAtLocation(forOf.expression), Boolean(forOf.awaitModifier), forOf),
            )
          } else {
            sourceTypes.push(checker.getTypeAtLocation(parent))
          }
        } else if (ts.isParameter(parent)) {
          const fn = parent.parent
          const paramIndex = fn.parameters.indexOf(parent)
          const contextual = ts.isFunctionExpression(fn) || ts.isArrowFunction(fn) ? checker.getContextualType(fn) : undefined
          for (const sig of collectCallSignatures(contextual)) {
            const ctxParam = sig.parameters[paramIndex]
            if (ctxParam) sourceTypes.push(checker.getTypeOfSymbolAtLocation(ctxParam, parent))
          }
          if (sourceTypes.length === 0) sourceTypes.push(checker.getTypeAtLocation(parent))
        } else if (ts.isBindingElement(parent)) {
          sourceTypes.push(checker.getTypeAtLocation(parent))
        }
        for (const sourceType of sourceTypes) {
          for (const element of node.elements) {
            if (element.dotDotDotToken) continue
            if (bindingPropertyKeys(element).some((key) => typeHasRepoUrlProperty(sourceType, key))) {
              importsRepositoryUrl = true
            }
          }
        }
      }

      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        if (typeHasBrand(checker.getTypeAtLocation(node.tagName), LEGACY_UI_BRAND_REPO_LINK)) {
          const props = node.attributes.properties
          const hasHrefOrSpread = props.some(
            (prop) =>
              ts.isJsxSpreadAttribute(prop) ||
              (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === "href"),
          )
          if (!hasHrefOrSpread) missingRepositoryLinkHref = true
        }
      }

      ts.forEachChild(node, visit)
    }
    visit(sf)

    if (importsClientPage) {
      warnings.push(
        `${rel}: imports removed @browser-client/ui/components/client-page; replace with an application-owned page using RepositoryLink and ThemeSwitcher.`,
      )
    }
    if (importsRepositoryUrl) {
      warnings.push(
        `${rel}: imports removed repositoryUrl from @browser-client/ui/components/repository-link; define your project URL in src/lib/project.ts instead.`,
      )
    }
    if (missingRepositoryLinkHref) {
      warnings.push(`${rel}: <RepositoryLink /> now requires an explicit href prop (e.g. href={PROJECT_REPOSITORY_URL}).`)
    }
  }
  return warnings
}

/**
 * Migrates known pre-current-release archived applications inside the staging candidate
 * after archive fingerprint verification, keeping the stored archive immutable and
 * preserving any customized business source untouched.
 */
export async function migrateRestoredApplication(
  stage: string,
  app: Application,
): Promise<{ migratedFiles: string[]; warnings: string[] }> {
  const appDir = join(stage, app.path)
  const migratedFiles: string[] = []
  const warnings: string[] = []

  const buildConfigRel = app.type === "web" ? "next.config.ts" : "vite.config.ts"
  const buildConfigPath = join(appDir, buildConfigRel)
  let buildConfigMigrated = false
  if (app.type === "extension" && (await exists(buildConfigPath))) {
    const rawViteConfig = await readFile(buildConfigPath, "utf8")
    if (LEGACY_STARTER_HASHES.extensionViteConfigPre476005d.has(sha256Normalized(rawViteConfig))) {
      const prettierConfig = await resolveConfig(buildConfigPath, { editorconfig: true })
      const formatted = prettierConfig
        ? await format(CANONICAL_EXTENSION_VITE_CONFIG, { ...prettierConfig, plugins: [], filepath: buildConfigPath })
        : CANONICAL_EXTENSION_VITE_CONFIG
      await writeFile(buildConfigPath, formatted)
      buildConfigMigrated = true
    }
  }
  if (!buildConfigMigrated) {
    buildConfigMigrated = await rewriteModuleSpecifiers(buildConfigPath, BUILD_ADAPTER_SPECIFIERS[app.type])
  }
  if (buildConfigMigrated) {
    migratedFiles.push(`${app.path}/${buildConfigRel}`)
    const manifestPath = join(appDir, "package.json")
    if (await exists(manifestPath)) {
      const manifest = (await readJson(manifestPath)) as PackageManifest
      const declared =
        Object.hasOwn(manifest.dependencies ?? {}, "@browser-client/build-config") ||
        Object.hasOwn(manifest.devDependencies ?? {}, "@browser-client/build-config")
      if (!declared) {
        manifest.devDependencies = {
          ...manifest.devDependencies,
          "@browser-client/build-config": "workspace:*",
        }
        await writeJson(manifestPath, manifest)
        migratedFiles.push(`${app.path}/package.json`)
      }
    }
  }
  if (app.type === "extension" && (await exists(buildConfigPath))) {
    const finalViteConfig = await readFile(buildConfigPath, "utf8")
    if (!hasRuntimeBuildImport(buildConfigPath, finalViteConfig, "@browser-client/build-config/vite", "crxWorkerUrlPlugin")) {
      warnings.push(
        `${app.path}/vite.config.ts: custom extension Vite config does not import crxWorkerUrlPlugin from @browser-client/build-config/vite; replace any inline browser-client:crx-worker-url plugin with crxWorkerUrlPlugin().`,
      )
    }
  }

  const browserConfigPath = join(appDir, "browser-tests.config.mts")
  if (await rewriteModuleSpecifiers(browserConfigPath, STARTER_FIXTURE_SPECIFIERS)) {
    migratedFiles.push(`${app.path}/browser-tests.config.mts`)
  }

  // Sync unmodified pre-77164b9 Vite theme bootstrap asset so restored archives satisfy theme parity checks.
  if (app.type !== "web") {
    await migrateExactStarterFile(
      appDir,
      app.path,
      "public/theme-init.js",
      LEGACY_STARTER_HASHES.themeInitPre77164b9,
      join(stage, "packages/ui/src/lib/theme-init.js"),
      migratedFiles,
    )
  }

  // Migrate known unmodified pre-476005d starter UI pages to the brand-neutral packages/ui API.
  if (app.type === "admin") {
    if (
      await migrateExactStarterFile(
        appDir,
        app.path,
        "src/pages/home.tsx",
        LEGACY_STARTER_HASHES.adminHomePre476005d,
        join(stage, "templates/admin/src/pages/home.tsx"),
        migratedFiles,
      )
    ) {
      if (
        await ensureMissingTemplateFile(join(stage, "templates/admin/src/lib/project.ts"), join(appDir, "src/lib/project.ts"))
      ) {
        migratedFiles.push(`${app.path}/src/lib/project.ts`)
      }
    }
  }

  if (app.type === "web") {
    let needsProjectMeta = false
    if (
      await migrateExactStarterFile(
        appDir,
        app.path,
        "src/components/site-header.tsx",
        LEGACY_STARTER_HASHES.webSiteHeaderPre476005d,
        join(stage, "templates/web/src/components/site-header.tsx"),
        migratedFiles,
      )
    ) {
      needsProjectMeta = true
    }
    if (
      await migrateExactStarterFile(
        appDir,
        app.path,
        "src/app/page.tsx",
        LEGACY_STARTER_HASHES.webPagePre476005d,
        join(stage, "templates/web/src/app/page.tsx"),
        migratedFiles,
      )
    ) {
      needsProjectMeta = true
    }
    if (
      needsProjectMeta &&
      (await ensureMissingTemplateFile(join(stage, "templates/web/src/lib/project.ts"), join(appDir, "src/lib/project.ts")))
    ) {
      migratedFiles.push(`${app.path}/src/lib/project.ts`)
    }
    await migrateExactStarterFile(
      appDir,
      app.path,
      "src/app/extension/connection.tsx",
      LEGACY_STARTER_HASHES.webExtensionDemoPre476005d,
      join(stage, "templates/web-extension-demo/src/app/extension/connection.tsx"),
      migratedFiles,
    )
  }

  if (app.type === "extension") {
    let needsProjectMeta = false
    if (
      await migrateExactStarterFile(
        appDir,
        app.path,
        "src/pages/options.tsx",
        LEGACY_STARTER_HASHES.extensionOptionsPre476005d,
        join(stage, "templates/extension/src/pages/options.tsx"),
        migratedFiles,
      )
    ) {
      needsProjectMeta = true
    }
    if (
      await migrateExactStarterFile(
        appDir,
        app.path,
        "src/pages/popup.tsx",
        LEGACY_STARTER_HASHES.extensionPopupPre476005d,
        join(stage, "templates/extension/src/pages/popup.tsx"),
        migratedFiles,
      )
    ) {
      needsProjectMeta = true
    }
    if (
      needsProjectMeta &&
      (await ensureMissingTemplateFile(
        join(stage, "templates/extension/src/lib/project.ts"),
        join(appDir, "src/lib/project.ts"),
      ))
    ) {
      migratedFiles.push(`${app.path}/src/lib/project.ts`)
    }

    if (
      await migrateExactStarterFile(
        appDir,
        app.path,
        "src/pages/connections.tsx",
        LEGACY_STARTER_HASHES.extensionConnectionsPre476005d,
        join(stage, "templates/extension/src/pages/connections.tsx"),
        migratedFiles,
      )
    ) {
      if (
        await ensureMissingTemplateFile(
          join(stage, "templates/extension/src/lib/site-authorization.ts"),
          join(appDir, "src/lib/site-authorization.ts"),
        )
      ) {
        migratedFiles.push(`${app.path}/src/lib/site-authorization.ts`)
      }
    }

    if (
      await migrateExactStarterFile(
        appDir,
        app.path,
        "src/lib/settings.ts",
        LEGACY_STARTER_HASHES.extensionSettingsPre476005d,
        join(stage, "templates/extension/src/lib/settings.ts"),
        migratedFiles,
      )
    ) {
      await migrateExactStarterFile(
        appDir,
        app.path,
        "tests/extension-settings.test.mts",
        LEGACY_STARTER_HASHES.extensionSettingsTestPre476005d,
        join(stage, "templates/extension/tests/extension-settings.test.mts"),
        migratedFiles,
      )
    }

    // Migrate unmodified pre-B-04 extension starters (`f7551fd` or `476005d`) to the single agent-policy.ts entry
    // without touching customized business code.
    const policyPath = join(appDir, "src/lib/agent-policy.ts")
    const contentPath = join(appDir, "src/content.ts")
    const backgroundPath = join(appDir, "src/bridge-background.ts")
    const templatePolicyPath = join(stage, "templates/extension/src/lib/agent-policy.ts")
    const templateContentPath = join(stage, "templates/extension/src/content.ts")
    const templateBackgroundPath = join(stage, "templates/extension/src/bridge-background.ts")
    if (
      !(await exists(policyPath)) &&
      (await exists(contentPath)) &&
      (await exists(backgroundPath)) &&
      (await exists(templatePolicyPath)) &&
      (await exists(templateContentPath)) &&
      (await exists(templateBackgroundPath))
    ) {
      const [contentSource, backgroundSource] = await Promise.all([
        readFile(contentPath, "utf8"),
        readFile(backgroundPath, "utf8"),
      ])
      if (
        LEGACY_STARTER_HASHES.extensionContentPreB04.has(sha256Normalized(contentSource)) &&
        LEGACY_STARTER_HASHES.extensionBackgroundPreB04.has(sha256Normalized(backgroundSource))
      ) {
        await copyIfPresent(templatePolicyPath, policyPath)
        await copyIfPresent(templateContentPath, contentPath)
        await copyIfPresent(templateBackgroundPath, backgroundPath)
        migratedFiles.push(
          `${app.path}/src/lib/agent-policy.ts`,
          `${app.path}/src/content.ts`,
          `${app.path}/src/bridge-background.ts`,
        )
        if (
          await ensureMissingTemplateFile(
            join(stage, "templates/extension/src/lib/site-authorization.ts"),
            join(appDir, "src/lib/site-authorization.ts"),
          )
        ) {
          migratedFiles.push(`${app.path}/src/lib/site-authorization.ts`)
        }
      }
    }
  }

  warnings.push(...(await collectLegacyUiWarnings(appDir, app.path)))
  return { migratedFiles, warnings }
}
