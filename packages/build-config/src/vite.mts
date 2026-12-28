import assert from "node:assert/strict"
import { lstatSync, readFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

type Target = "web" | "admin" | "extension"

interface AppDefinition {
  type: Target
  port: number
}

interface AppsConfig {
  $schema?: string
  schemaVersion: 1
  apps: Record<string, AppDefinition>
}

export interface BuildAppIdentity {
  instanceId: string
  type: Target
  legacy: boolean
  integrationVersion: number
}

interface BuildApplication extends AppDefinition, BuildAppIdentity {
  id: string
  path: string
  packageName: string
}

const APP_TYPES: readonly Target[] = ["web", "admin", "extension"]
const INTEGRATION_VERSION = 1
const RESERVED_IDS = new Set([
  "all",
  "list",
  "doctor",
  "add",
  "remove",
  "restore",
  "recover",
  "con",
  "prn",
  "aux",
  "nul",
  "constructor",
  "prototype",
])

function assertObject(value: unknown): asserts value is Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), "Expected a configuration object")
}

function assertAppId(id: string) {
  assert(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) && id.length <= 48, `Invalid application identifier: ${id}`)
  assert(!RESERVED_IDS.has(id) && !/^(com|lpt)[0-9]$/.test(id), `Reserved application identifier: ${id}`)
}

// Strict RFC 8259 duplicate-key check run after `JSON.parse` confirms syntax validity.
function assertNoDuplicateJsonKeys(source: string) {
  let index = 0
  const length = source.length

  const skipWhitespace = () => {
    while (index < length) {
      const code = source.charCodeAt(index)
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1
      else break
    }
  }

  const readString = (): string => {
    const start = index
    assert.equal(source[index], '"', "Invalid apps.config.json")
    index += 1
    while (index < length) {
      const ch = source[index]
      if (ch === "\\") {
        index += 2
        continue
      }
      if (ch === '"') {
        index += 1
        return JSON.parse(source.slice(start, index)) as string
      }
      index += 1
    }
    assert.fail("Invalid apps.config.json")
  }

  const readValue = () => {
    skipWhitespace()
    const ch = source[index]
    if (ch === "{") {
      index += 1
      skipWhitespace()
      const keys = new Set<string>()
      if (source[index] === "}") {
        index += 1
        return
      }
      while (index < length) {
        skipWhitespace()
        const key = readString()
        assert(!keys.has(key), `Duplicate configuration key: ${key}`)
        keys.add(key)
        skipWhitespace()
        assert.equal(source[index], ":", "Invalid apps.config.json")
        index += 1
        readValue()
        skipWhitespace()
        if (source[index] === ",") {
          index += 1
          continue
        }
        assert.equal(source[index], "}", "Invalid apps.config.json")
        index += 1
        return
      }
      assert.fail("Invalid apps.config.json")
    }
    if (ch === "[") {
      index += 1
      skipWhitespace()
      if (source[index] === "]") {
        index += 1
        return
      }
      while (index < length) {
        readValue()
        skipWhitespace()
        if (source[index] === ",") {
          index += 1
          continue
        }
        assert.equal(source[index], "]", "Invalid apps.config.json")
        index += 1
        return
      }
      assert.fail("Invalid apps.config.json")
    }
    if (ch === '"') {
      readString()
      return
    }
    while (index < length) {
      const c = source[index]
      if (c === "," || c === "}" || c === "]" || c === " " || c === "\t" || c === "\n" || c === "\r") break
      index += 1
    }
  }

  readValue()
  skipWhitespace()
  assert.equal(index, length, "Invalid apps.config.json")
}

function parseAppsConfig(source: string): AppsConfig {
  const config: unknown = JSON.parse(source)
  assertNoDuplicateJsonKeys(source)
  assertObject(config)
  assert(
    Object.keys(config).every((key) => ["$schema", "schemaVersion", "apps"].includes(key)),
    "Unknown apps configuration field",
  )
  assert.equal(config.schemaVersion, 1, "Unsupported apps configuration schema")
  if (config.$schema !== undefined) assert.equal(typeof config.$schema, "string")
  assertObject(config.apps)
  const ports = new Set<number>()
  for (const [id, definition] of Object.entries(config.apps)) {
    assertAppId(id)
    assertObject(definition)
    assert.deepEqual(Object.keys(definition).sort(), ["port", "type"], `Unexpected application fields: ${id}`)
    assert(
      APP_TYPES.some((type) => type === definition.type),
      `Unknown application type: ${id}`,
    )
    assert(
      Number.isSafeInteger(definition.port) && Number(definition.port) >= 1024 && Number(definition.port) <= 65535,
      `Invalid development port: ${id}`,
    )
    assert(!ports.has(Number(definition.port)), `Duplicate development port: ${definition.port}`)
    ports.add(Number(definition.port))
  }
  return config as unknown as AppsConfig
}

function buildApplication(id: string, definition: AppDefinition, identity: BuildAppIdentity): BuildApplication {
  assertAppId(id)
  assertObject(identity)
  assert(APP_TYPES.includes(definition.type), `Unknown application type: ${id}`)
  assert(
    Number.isSafeInteger(definition.port) && definition.port >= 1024 && definition.port <= 65535,
    `Invalid development port: ${id}`,
  )
  assert.equal(identity.type, definition.type, `Application type changed: ${id}; use an explicit migration`)
  assert(
    typeof identity.instanceId === "string" && /^[a-z0-9-]{1,80}$/.test(identity.instanceId),
    `Invalid instance identity: ${id}`,
  )
  assert.equal(typeof identity.legacy, "boolean", `Invalid legacy storage policy: ${id}`)
  assert.equal(identity.integrationVersion, INTEGRATION_VERSION, `Unsupported application integration: ${id}`)
  return {
    ...definition,
    instanceId: identity.instanceId,
    type: identity.type,
    legacy: identity.legacy,
    integrationVersion: identity.integrationVersion,
    id,
    path: `apps/${id}`,
    packageName: `@browser-client/${id}`,
  }
}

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
  assert.deepEqual(
    identity,
    {
      instanceId: app.instanceId,
      type: app.type,
      legacy: app.legacy,
      integrationVersion: app.integrationVersion,
    },
    `Application identity mismatch: ${id}`,
  )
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
  assert(Number.isSafeInteger(port) && port >= 1024 && port <= 65535, `Invalid application port: ${id}`)
  return { ...app, port }
}

export function identityPlugin(identity: BuildAppIdentity) {
  assert(
    typeof identity.instanceId === "string" && /^[a-z0-9-]{1,80}$/.test(identity.instanceId),
    `Invalid instance identity: ${String(identity.instanceId)}`,
  )
  assert.equal(typeof identity.legacy, "boolean", "Invalid legacy storage policy")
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
