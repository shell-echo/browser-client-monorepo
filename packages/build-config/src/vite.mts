import assert from "node:assert/strict"
import { lstatSync, readFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import {
  assertAppPort,
  assertInstanceId,
  assertLegacyFlag,
  buildApplication,
  identityOf,
  parseAppsConfig,
  type RegistryAppIdentity,
} from "./registry.mts"

export type BuildAppIdentity = RegistryAppIdentity

function readRegularFileSync(path: string): string {
  const info = lstatSync(path)
  assert(info.isFile() && !info.isSymbolicLink(), `Configuration must be a regular file: ${path}`)
  return readFileSync(path, "utf8")
}

// Build configuration reads the checked-in registry; client bundles receive
// only the public instance identity, never the repository configuration.
export function applicationSettings(location: string | URL) {
  const appDir = dirname(fileURLToPath(location))
  const root = resolve(appDir, "../..")
  const id = basename(appDir)
  const config = parseAppsConfig(readRegularFileSync(join(root, "apps.config.json")))
  const definition = config.apps[id]
  assert(definition, `Application is not registered: ${id}`)
  const records = JSON.parse(readRegularFileSync(join(root, "template-versions.json"))) as {
    applications?: Record<string, BuildAppIdentity>
  }
  const saved = records.applications?.[id]
  assert(saved, `Application identity is missing: ${id}`)
  const app = buildApplication(id, definition, saved)
  const identity = JSON.parse(readRegularFileSync(join(appDir, "app-identity.json"))) as BuildAppIdentity
  assert.deepEqual(identity, identityOf(app), `Application identity mismatch: ${id}`)
  let override = process.env.APP_DEV_PORT
  if (override !== undefined) assert.equal(process.env.APP_INSTANCE_ID, id, "A port override must target one APP_INSTANCE_ID")
  if (override === undefined && app.type === "extension" && process.env.EXTENSION_DEV_PORT !== undefined) {
    assert.equal(
      Object.values(config.apps).filter((entry) => entry.type === "extension").length,
      1,
      "Use an instance-specific port override when multiple extensions exist",
    )
    override = process.env.EXTENSION_DEV_PORT
  }
  const port = override === undefined ? app.port : Number(override)
  assertAppPort(port, id)
  return { ...app, port }
}

export function identityPlugin(identity: BuildAppIdentity) {
  assertInstanceId(identity.instanceId)
  assertLegacyFlag(identity.legacy)
  return {
    name: "browser-client:instance-identity",
    transformIndexHtml: {
      order: "pre" as const,
      handler(html: string) {
        assert(/<html\b/i.test(html), "Application HTML is missing its root element")
        assert(!/\bdata-app-(namespace|legacy)=/i.test(html), "Instance identity attributes are managed by the Vite adapter")
        return html.replace(
          /<html\b/i,
          `<html data-app-namespace="${identity.instanceId}" data-app-legacy="${identity.legacy}"`,
        )
      },
    },
  }
}

const CRX_WORKER_LEGACY_URL_PATTERN =
  /^const url = new URL\(req\.url\);\s*const requestHeaders = new Headers\(req\.headers\);\s*url\.protocol = ("https?"|'https?') \+ ":";\s*url\.host = "localhost";\s*url\.port = ("[^"]+"|'[^']+');$/

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment
}

function isProtocolTarget(expr: ts.Expression): boolean {
  let target = expr
  while (ts.isParenthesizedExpression(target)) target = target.expression
  if (ts.isPropertyAccessExpression(target)) return target.name.text === "protocol"
  if (ts.isElementAccessExpression(target)) {
    const arg = target.argumentExpression
    return (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === "protocol"
  }
  return false
}

function hasProtocolAssignment(sourceFile: ts.SourceFile): boolean {
  let found = false
  const visit = (node: ts.Node) => {
    if (found) return
    if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind) && isProtocolTarget(node.left)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function findLegacyCrxSpans(
  sourceFile: ts.SourceFile,
  code: string,
): Array<{ start: number; end: number; replacement: string }> {
  const spans: Array<{ start: number; end: number; replacement: string }> = []
  const inspectList = (statements: ts.NodeArray<ts.Statement>) => {
    for (let i = 0; i <= statements.length - 5; i++) {
      const start = statements[i].getStart(sourceFile)
      const end = statements[i + 4].getEnd()
      const snippet = code.slice(start, end)
      const match = CRX_WORKER_LEGACY_URL_PATTERN.exec(snippet)
      if (match) {
        spans.push({
          start,
          end,
          // Keep the exact same outer-scope bindings (`url` and `requestHeaders`) so
          // rewriting never collides with an existing `parsedUrl` identifier in scope.
          replacement: `const url = ((parsedUrl) => new URL(\`\${parsedUrl.pathname}\${parsedUrl.search}\`, \`\${${match[1]}}://localhost:\${${match[2]}}\`))(new URL(req.url));\n  const requestHeaders = new Headers(req.headers);`,
        })
        i += 4
      }
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isBlock(node) || ts.isSourceFile(node)) inspectList(node.statements)
    else if (ts.isCaseClause(node) || ts.isDefaultClause(node)) inspectList(node.statements)
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return spans
}

export function transformCrxWorkerUrl(code: string, id: string) {
  if (id.split("?")[0] !== "/@crx/client-worker") return undefined
  // Chromium 160+ enforces the WHATWG URL rule that mutating url.protocol
  // from chrome-extension: to http:/https: is a no-op.
  const sourceFile = ts.createSourceFile("/@crx/client-worker.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  if (!hasProtocolAssignment(sourceFile)) return undefined
  const spans = findLegacyCrxSpans(sourceFile, code).sort((a, b) => b.start - a.start)
  let rewritten = code
  for (const { start, end, replacement } of spans) {
    rewritten = rewritten.slice(0, start) + replacement + rewritten.slice(end)
  }
  const rewrittenAst = ts.createSourceFile("/@crx/client-worker.js", rewritten, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const diagnostics = (rewrittenAst as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics
  if (diagnostics && diagnostics.length > 0) {
    throw new Error("CRXJS /@crx/client-worker rewrite produced invalid JavaScript")
  }
  // Always inspect the post-rewrite AST so mixed files containing both a legacy
  // block and an unrecognized protocol assignment cannot slip through silently.
  if (hasProtocolAssignment(rewrittenAst)) {
    throw new Error(
      "CRXJS /@crx/client-worker mutates url.protocol in an unrecognized format; update crxWorkerUrlPlugin before upgrading @crxjs/vite-plugin",
    )
  }
  return rewritten === code ? undefined : { code: rewritten, map: null }
}

export function crxWorkerUrlPlugin() {
  return {
    name: "browser-client:crx-worker-url",
    apply: "serve" as const,
    transform: transformCrxWorkerUrl,
  }
}
