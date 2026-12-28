import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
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
])

// Exact LF-normalized SHA-256 digests of the unmodified pre-B-04 legacy extension starter files.
// Matching both hashes guarantees customized user files are never overwritten during restore.
const LEGACY_PRE_B04_CONTENT_SHA256 = "f04acc4811707b6efde1da5d3cfaf902a9d626f7c8c285371ff0409a6c94fb9d"
const LEGACY_PRE_B04_BACKGROUND_SHA256 = "b1f0f8b33acf9bb4482083d2db14d7543d3832a01e988a66bce07568b392398b"

function sha256Normalized(source: string): string {
  return createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex")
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

/**
 * Migrates known pre-Batch-10 archived applications inside the staging candidate
 * after archive fingerprint verification, keeping the stored archive immutable.
 */
export async function migrateRestoredApplication(stage: string, app: Application): Promise<{ migratedFiles: string[] }> {
  const appDir = join(stage, app.path)
  const migratedFiles: string[] = []

  const buildConfigRel = app.type === "web" ? "next.config.ts" : "vite.config.ts"
  const buildConfigPath = join(appDir, buildConfigRel)
  const buildConfigMigrated = await rewriteModuleSpecifiers(buildConfigPath, BUILD_ADAPTER_SPECIFIERS[app.type])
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

  const browserConfigPath = join(appDir, "browser-tests.config.mts")
  if (await rewriteModuleSpecifiers(browserConfigPath, STARTER_FIXTURE_SPECIFIERS)) {
    migratedFiles.push(`${app.path}/browser-tests.config.mts`)
  }

  // Migrate unmodified pre-B-04 legacy starter extension archives to the single agent-policy.ts entry
  // so restored archives stay compatible with template-sync verification without touching customized code.
  if (app.type === "extension" && app.legacy && app.id === "extension") {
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
        sha256Normalized(contentSource) === LEGACY_PRE_B04_CONTENT_SHA256 &&
        sha256Normalized(backgroundSource) === LEGACY_PRE_B04_BACKGROUND_SHA256
      ) {
        await mkdir(dirname(policyPath), { recursive: true })
        await copyFile(templatePolicyPath, policyPath)
        await copyFile(templateContentPath, contentPath)
        await copyFile(templateBackgroundPath, backgroundPath)
        migratedFiles.push(
          `${app.path}/src/lib/agent-policy.ts`,
          `${app.path}/src/content.ts`,
          `${app.path}/src/bridge-background.ts`,
        )
      }
    }
  }

  return { migratedFiles }
}
