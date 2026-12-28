import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { assertCompatible } from "../check-extension-compat.mts"
import { assetPath, checkExtension } from "../check-extension.mts"
import { crxWorkerUrlPlugin, transformCrxWorkerUrl } from "../lib/app-runtime.mts"
import { instrumentContentConnectProbe } from "../lib/extension-connect-probe.mts"
import ts from "typescript"

test("CRX worker URL patch enforces 3-state contract (legacy rewrite, upstream fix passthrough, unrecognized mutation fails) (E-04)", () => {
  const plugin = crxWorkerUrlPlugin()
  assert.equal(plugin.name, "browser-client:crx-worker-url")
  assert.equal(plugin.apply, "serve")

  // Unrelated modules pass through untouched.
  assert.equal(transformCrxWorkerUrl('url.protocol = "http:";', "/src/main.tsx"), undefined)

  // State 1: Legacy CRXJS client-worker snippet is rewritten cleanly.
  const legacyCode = [
    "function handle(req) {",
    "  const url = new URL(req.url);",
    "  const requestHeaders = new Headers(req.headers);",
    '  url.protocol = "http" + ":";',
    '  url.host = "localhost";',
    '  url.port = "5174";',
    "  return { url, requestHeaders };",
    "}",
  ].join("\n")
  const rewritten = transformCrxWorkerUrl(legacyCode, "/@crx/client-worker?v=123")
  assert(rewritten && typeof rewritten.code === "string")
  assert(rewritten.code.includes('new URL(`${parsedUrl.pathname}${parsedUrl.search}`, `${"http"}://localhost:${"5174"}`)'))
  assert.equal(/\burl\.protocol\s*=/.test(rewritten.code), false)

  // State 1b: Existing `parsedUrl` identifier in the same scope does not cause a redeclaration SyntaxError,
  // and multiple legacy blocks across different scopes are rewritten into valid executable JavaScript.
  const shadowedScopeCode = [
    'const parsedUrl = "existing";',
    "const url = new URL(req.url);",
    "const requestHeaders = new Headers(req.headers);",
    'url.protocol = "http" + ":";',
    'url.host = "localhost";',
    'url.port = "5174";',
    "return { parsedUrl, href: url.href };",
  ].join("\n")
  const rewrittenShadowed = transformCrxWorkerUrl(shadowedScopeCode, "/@crx/client-worker")
  assert(rewrittenShadowed && typeof rewrittenShadowed.code === "string")
  const evaluated = new Function("req", rewrittenShadowed.code)({
    url: "chrome-extension://abcdefghijklmnop/src/main.tsx?t=1",
    headers: {},
  }) as { parsedUrl: string; href: string }
  assert.equal(evaluated.parsedUrl, "existing")
  assert.equal(evaluated.href, "http://localhost:5174/src/main.tsx?t=1")

  const multiScopeCode = [
    legacyCode,
    "const url = new URL(req.url);",
    "const requestHeaders = new Headers(req.headers);",
    "url.protocol = 'https' + \":\";",
    'url.host = "localhost";',
    "url.port = '5174';",
  ].join("\n")
  const rewrittenMulti = transformCrxWorkerUrl(multiScopeCode, "/@crx/client-worker")
  assert(rewrittenMulti && typeof rewrittenMulti.code === "string")
  assert.equal((rewrittenMulti.code.match(/\(\(parsedUrl\) => new URL\(/g) ?? []).length, 2)
  assert.equal(/\burl\.protocol\s*=/.test(rewrittenMulti.code), false)

  // State 2: Upstream native fix (no protocol assignment, even with comments, comparisons, regexes, or template literals) passes through.
  const upstreamFixed = [
    "function handle(req) {",
    "  // url.protocol = old",
    "  /* url.protocol = old */",
    "  const marker = /x.protocol =/;",
    `  const templateSample = \`${legacyCode}\`;`,
    "  const parsed = new URL(req.url);",
    '  if (parsed.protocol === "https:" || parsed.protocol == "http:") {}',
    '  const url = new URL(parsed.pathname + parsed.search, "http://localhost:5174");',
    '  const note = "url.protocol = http:";',
    "  return { url, note, marker, templateSample };",
    "}",
  ].join("\n")
  assert.equal(transformCrxWorkerUrl(upstreamFixed, "/@crx/client-worker"), undefined)

  // State 3: Unrecognized protocol assignments (any variable name, regex quote before assignment, spaced member, bracket access, or mixed code) fail loudly.
  for (const snippet of [
    'const url = new URL(req.url); url.protocol = "https:";',
    'const workerUrl = new URL(req.url); workerUrl.protocol = "http:";',
    'const quote = /"/; worker.protocol = "http:";',
    'const url = new URL(req.url); url .protocol = "http:";',
    'const url = new URL(req.url); url["protocol"] = "http:";',
    `${legacyCode}\nfunction extra(u) { u.protocol = "https:"; }`,
  ]) {
    assert.throws(
      () => transformCrxWorkerUrl(snippet, "/@crx/client-worker"),
      /mutates url\.protocol in an unrecognized format/,
      `Expected unrecognized protocol mutation to throw for: ${snippet}`,
    )
  }
})

test("unsupported Vite upgrades are rejected before promotion", () => {
  const crx = { version: "3.0.0", peerDependencies: { vite: "^8.0.0" } }
  assert.doesNotThrow(() => assertCompatible({ version: "8.3.4" }, crx))
  assert.throws(() => assertCompatible({ version: "9.0.0" }, crx), /does not support Vite/)
  assert.throws(() => assertCompatible({ version: "8.3.4" }, { version: "unknown" }), /does not support Vite/)
})

test("the independent seed manifest and its policy load with Node ESM for production checking", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "manifest-esm-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "src"))
  await mkdir(join(root, "node_modules/@crxjs/vite-plugin"), { recursive: true })
  // Isolate module resolution from a template's deliberately absent node_modules.
  // The builder is a passthrough; the real relative TS import is exercised unchanged.
  await writeFile(
    join(root, "node_modules/@crxjs/vite-plugin/package.json"),
    JSON.stringify({ name: "@crxjs/vite-plugin", type: "module", exports: "./index.mjs" }),
  )
  await writeFile(join(root, "node_modules/@crxjs/vite-plugin/index.mjs"), "export const defineManifest = value => value\n")
  for (const path of ["manifest.config.ts", "src/bridge-policy.ts"]) {
    await writeFile(join(root, path), await readFile(new URL(`../../templates/extension/${path}`, import.meta.url)))
  }
  const { default: manifest } = await import(pathToFileURL(join(root, "manifest.config.ts")).href)
  assert.equal(manifest.background.type, "module")
  assert.deepEqual(manifest.externally_connectable.matches, ["http://127.0.0.1/*", "http://localhost/*"])
  assert.deepEqual(manifest.host_permissions, manifest.externally_connectable.matches)
  assert.deepEqual(manifest.optional_host_permissions, ["https://*/*", "http://127.0.0.1/*", "http://localhost/*"])
  assert.equal(manifest.permissions.includes("tabs"), false)
})

test("CRX root-relative assets work; remote and escaping paths fail", () => {
  const dist = join(tmpdir(), "extension-dist")
  assert.equal(assetPath(dist, "/assets/main.js"), join(dist, "assets/main.js"))
  assert.equal(assetPath(dist, "./main.js", join(dist, "assets")), join(dist, "assets/main.js"))
  for (const path of [
    "../secret.js",
    "/../secret.js",
    "https://example.com/code.js",
    "//example.com/code.js",
    "data:script",
    "%2e%2e/secret.js",
    "..\\secret.js",
  ]) {
    assert.throws(() => assetPath(dist, path))
  }
})

test("production bridge policy and side panel/content entry assets are checked", async (t) => {
  const dist = await mkdtemp(join(tmpdir(), "bridge-dist-"))
  t.after(() => rm(dist, { recursive: true, force: true }))
  const source: chrome.runtime.ManifestV3 = {
    manifest_version: 3,
    name: "Bridge",
    version: "0.1.0",
    permissions: ["storage", "sidePanel"],
    action: { default_popup: "index.html" },
    options_page: "options.html",
    background: { service_worker: "worker.js", type: "module" },
    side_panel: { default_path: "sidepanel.html" },
    content_scripts: [{ matches: ["http://localhost/*"], js: ["agent.js"], run_at: "document_idle", all_frames: false }],
    externally_connectable: { ids: [], matches: ["http://localhost/*"] },
    incognito: "split",
    minimum_chrome_version: "116",
    content_security_policy: { extension_pages: "script-src 'self'; object-src 'self'" },
  }
  const manifest = (value: unknown) => writeFile(join(dist, "manifest.json"), JSON.stringify(value))
  for (const file of ["worker.js", "main.js", "agent.js"]) await writeFile(join(dist, file), "export {}")
  for (const file of ["index.html", "options.html", "sidepanel.html"])
    await writeFile(join(dist, file), '<script type="module" src="/main.js"></script>')
  await manifest(source)
  await checkExtension(dist, source)
  await manifest({ ...source, externally_connectable: { matches: ["https://*/*"] } })
  await assert.rejects(checkExtension(dist, source), /Production bridge policy/)
  await manifest({ ...source, content_scripts: [{ ...source.content_scripts![0], all_frames: true }] })
  await assert.rejects(checkExtension(dist, source), /content script policy/)
  await manifest({ ...source, content_scripts: [{ ...source.content_scripts![0], js: ["missing.js"] }] })
  await assert.rejects(checkExtension(dist, source), /ENOENT/)
  await manifest({ ...source, side_panel: { default_path: "missing.html" } })
  await assert.rejects(checkExtension(dist, source), /Production bridge policy/)
  await manifest({
    ...source,
    web_accessible_resources: [{ matches: ["http://localhost/*"], resources: ["agent.js"], use_dynamic_url: false }],
  })
  await checkExtension(dist, source)
  await manifest({
    ...source,
    web_accessible_resources: [{ matches: ["<all_urls>"], resources: ["agent.js"], use_dynamic_url: false }],
  })
  await assert.rejects(checkExtension(dist, source), /web_accessible_resources widens/)
  await manifest({
    ...source,
    web_accessible_resources: [{ matches: ["http://localhost/*"], resources: ["missing-war.js"], use_dynamic_url: false }],
  })
  await assert.rejects(checkExtension(dist, source), /ENOENT/)
})

test("independent extension and web-extension-demo seeds retain full browser-agent runtime", async () => {
  const extRoot = new URL("../../templates/extension/", import.meta.url)
  const background = await readFile(new URL("src/bridge-background.ts", extRoot), "utf8")
  const content = await readFile(new URL("src/content.ts", extRoot), "utf8")
  const agentPolicy = await readFile(new URL("src/lib/agent-policy.ts", extRoot), "utf8")
  const capture = await readFile(new URL("src/lib/viewport-capture.ts", extRoot), "utf8")
  const captureTest = await readFile(new URL("tests/viewport-capture.test.mts", extRoot), "utf8")
  assert(
    background.includes("capturePage") &&
      background.includes("navigatePage") &&
      background.includes("createViewportCapture") &&
      background.includes("extensionAgentPolicy"),
  )
  assert(
    content.includes("@browser-client/extension-sdk/dom-agent") &&
      content.includes("mountDomPageAgent") &&
      content.includes("extensionAgentPolicy"),
  )
  assert(
    agentPolicy.includes("webOrigins") &&
      agentPolicy.includes("editorAdapters") &&
      agentPolicy.includes("isRegisteredEditorTarget") &&
      agentPolicy.includes("privacyPolicyOptions"),
  )
  assert(capture.includes("createViewportCapture") && captureTest.includes("createViewportCapture"))
  const demoRoot = new URL("../../templates/web-extension-demo/", import.meta.url)
  const connection = await readFile(new URL("src/app/extension/connection.tsx", demoRoot), "utf8")
  assert(connection.includes("@browser-client/browser-agent") && connection.includes("browser_page_observe"))
})

test("production checker rejects leaked dev permissions, CSP, clients and missing assets", async (t) => {
  const dist = await mkdtemp(join(tmpdir(), "extension-dist-"))
  t.after(() => rm(dist, { recursive: true, force: true }))
  const source: chrome.runtime.ManifestV3 = {
    name: "Extension fixture",
    version: "0.0.0",
    manifest_version: 3,
    permissions: ["storage"],
    background: { service_worker: "worker.js", type: "module" },
    action: { default_popup: "index.html" },
    options_page: "options.html",
    content_security_policy: { extension_pages: "script-src 'self'; object-src 'self'" },
  }
  const manifest = (value: unknown) => writeFile(join(dist, "manifest.json"), JSON.stringify(value))
  await manifest(source)
  await mkdir(join(dist, "assets"))
  for (const file of ["worker.js", "assets/main.js"]) await writeFile(join(dist, file), "export {}")
  for (const page of ["index.html", "options.html"])
    await writeFile(join(dist, page), '<script type="module" src="/assets/main.js"></script>')
  await checkExtension(dist, source)
  await manifest({ ...source, host_permissions: ["http://localhost/*"] })
  await assert.rejects(checkExtension(dist, source), /Production permissions/)
  await manifest({ ...source, content_security_policy: { extension_pages: "script-src 'self' http://localhost:*" } })
  await assert.rejects(checkExtension(dist, source), /Production CSP/)
  await manifest(source)
  await writeFile(join(dist, "worker.js"), 'import "/@vite/client"')
  await assert.rejects(checkExtension(dist, source), /development client/)
  await writeFile(join(dist, "worker.js"), "export {}")
  await writeFile(join(dist, "worker.js"), 'import "./assets/missing-background.js"')
  await assert.rejects(checkExtension(dist, source), /ENOENT/)
  await writeFile(join(dist, "worker.js"), 'export { missing } from "./assets/missing-reexport.js"')
  await assert.rejects(checkExtension(dist, source), /ENOENT/)
  await writeFile(join(dist, "worker.js"), 'export * from "./assets/main.js"; import("./assets/lazy.js")')
  await assert.rejects(checkExtension(dist, source), /ENOENT/)
  await writeFile(join(dist, "assets/lazy.js"), 'import "./missing-nested.js"')
  await assert.rejects(checkExtension(dist, source), /ENOENT/)
  await writeFile(join(dist, "assets/lazy.js"), 'export const note = "import ./missing-in-a-string.js";')
  await checkExtension(dist, source)
  await writeFile(
    join(dist, "assets/lazy.js"),
    "export const url = import.meta.url; export const load = (name) => import(`./${name}.js`);",
  )
  await checkExtension(dist, source)
  await writeFile(join(dist, "assets/lazy.js"), 'import "https://example.com/runtime.js"')
  await assert.rejects(checkExtension(dist, source), /local path/)
  await writeFile(join(dist, "assets/lazy.js"), "export {}")
  await manifest({
    ...source,
    content_scripts: [{ matches: ["http://127.0.0.1:3000/*"], js: ["assets/main.js"] }],
    web_accessible_resources: [{ matches: ["http://127.0.0.1:3000/*"], resources: ["assets/*"] }],
  })
  await assert.rejects(
    checkExtension(dist, {
      ...source,
      content_scripts: [{ matches: ["http://127.0.0.1:3000/*"], js: ["assets/main.js"] }],
    }),
    /without wildcards/,
  )
  await manifest(source)
  await rm(join(dist, "assets/main.js"))
  await assert.rejects(checkExtension(dist, source), /ENOENT/)
})

test("AST connect probe instrumentation preserves expression positions and tracks mount and Port lifecycle", async () => {
  const starterContent = await readFile(new URL("../../templates/extension/src/content.ts", import.meta.url), "utf8")
  const starterResult = instrumentContentConnectProbe(starterContent)
  assert.equal(starterResult.instrumented, true)
  const starterAst = ts.createSourceFile("content.ts", starterResult.code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  assert.equal((starterAst as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length ?? 0, 0)

  // Expression positions such as `export const agent = mountDomPageAgent(...)` and arrow `connect` must parse cleanly.
  const exportedAgentSource = [
    'import { mountDomPageAgent } from "@browser-client/extension-sdk/dom-agent"',
    "export const agent = mountDomPageAgent({",
    "  connect() {",
    '    return chrome.runtime.connect({ name: "browser-client/v1" })',
    "  },",
    "})",
    "",
  ].join("\n")
  const exportedResult = instrumentContentConnectProbe(exportedAgentSource)
  assert.equal(exportedResult.instrumented, true)
  assert(exportedResult.code.includes("export const agent = __browserClientRecordMount(mountDomPageAgent("))
  const exportedAst = ts.createSourceFile("content.ts", exportedResult.code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  assert.equal(
    (exportedAst as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length ?? 0,
    0,
  )

  const arrowConnectSource = [
    "export const agent = mountDomPageAgent({",
    '  connect: () => chrome.runtime.connect({ name: "browser-client/v1" }),',
    "})",
    "",
  ].join("\n")
  const arrowResult = instrumentContentConnectProbe(arrowConnectSource)
  assert.equal(arrowResult.instrumented, true)
  const arrowAst = ts.createSourceFile("content.ts", arrowResult.code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  assert.equal((arrowAst as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length ?? 0, 0)

  // String-named method `"connect"()` and outer-scope `connect()` shadowing must both produce valid, non-recursive code.
  const stringMethodSource = [
    "const connect = () => makePort()",
    'export const agent = mountDomPageAgent({ "connect"() { return connect() } })',
    "",
  ].join("\n")
  const stringMethodResult = instrumentContentConnectProbe(stringMethodSource)
  assert.equal(stringMethodResult.instrumented, true)
  assert(stringMethodResult.code.includes("connect: __browserClientWrapConnect(function() { return connect() })"))

  const shadowingSource = [
    "const connect = () => makePort()",
    "export const agent = mountDomPageAgent({",
    "  connect() {",
    "    return connect()",
    "  },",
    "})",
    "",
  ].join("\n")
  const shadowingResult = instrumentContentConnectProbe(shadowingSource)
  assert.equal(shadowingResult.instrumented, true)
  assert.equal(shadowingResult.code.includes("function connect("), false)

  // Execute string-named method `"connect"()`, shadowing `connect()`, and arrow `connect:` through live runtime assertions.
  const runtimeCases = [
    { name: "string-method", code: stringMethodResult.code },
    { name: "shadowing-method", code: shadowingResult.code },
    {
      name: "arrow-connect",
      code: instrumentContentConnectProbe("export const agent = mountDomPageAgent({ connect: () => makePort() })\n").code,
    },
  ]
  const probeDir = await mkdtemp(join(tmpdir(), "connect-probe-runtime-"))
  try {
    for (const runtimeCase of runtimeCases) {
      const runtimeFile = join(probeDir, `${runtimeCase.name}.mts`)
      const runtimeBody = [
        "const listeners: Array<() => void> = []",
        "let outerConnectCalls = 0",
        "const makePort = () => {",
        "  outerConnectCalls += 1",
        "  return {",
        "    postMessage(_msg: unknown) {},",
        "    disconnect() { for (const fn of [...listeners]) fn() },",
        "    onMessage: { addListener(_fn: (msg: unknown) => void) {}, removeListener(_fn: (msg: unknown) => void) {} },",
        "    onDisconnect: { addListener(fn: () => void) { listeners.push(fn) }, removeListener(fn: () => void) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } },",
        "  }",
        "}",
        "let mountedConnect: (() => ReturnType<typeof makePort>) | undefined",
        "function mountDomPageAgent(opts: { connect(): ReturnType<typeof makePort> }) {",
        "  mountedConnect = opts.connect",
        "  return { connect: opts.connect }",
        "}",
        runtimeCase.code,
        "export function runConnectCycle() {",
        "  const port = mountedConnect!()",
        "  const beforeDisconnect = { ...(globalThis as { __browserClientConnectProbe?: Record<string, unknown> }).__browserClientConnectProbe }",
        "  port.disconnect()",
        "  const afterDisconnect = { ...(globalThis as { __browserClientConnectProbe?: Record<string, unknown> }).__browserClientConnectProbe }",
        "  return { outerConnectCalls, beforeDisconnect, afterDisconnect }",
        "}",
      ].join("\n")
      await writeFile(runtimeFile, runtimeBody)
      const prevProbe = Object.getOwnPropertyDescriptor(globalThis, "__browserClientConnectProbe")
      Reflect.deleteProperty(globalThis, "__browserClientConnectProbe")
      try {
        const mod = (await import(pathToFileURL(runtimeFile).href)) as {
          agent: unknown
          runConnectCycle(): {
            outerConnectCalls: number
            beforeDisconnect: Record<string, unknown>
            afterDisconnect: Record<string, unknown>
          }
        }
        const { outerConnectCalls, beforeDisconnect, afterDisconnect } = mod.runConnectCycle()
        assert.equal(outerConnectCalls, 1, `${runtimeCase.name}: outer connect must be called exactly once`)
        assert.equal(beforeDisconnect.mountCount, 1, runtimeCase.name)
        assert.equal(beforeDisconnect.initialHook, mod.agent, runtimeCase.name)
        assert.equal(beforeDisconnect.connectCount, 1, runtimeCase.name)
        assert.equal(beforeDisconnect.activeConnections, 1, runtimeCase.name)
        assert.equal(afterDisconnect.disconnectCount, 1, runtimeCase.name)
        assert.equal(afterDisconnect.activeConnections, 0, runtimeCase.name)
      } finally {
        if (prevProbe) Object.defineProperty(globalThis, "__browserClientConnectProbe", prevProbe)
        else Reflect.deleteProperty(globalThis, "__browserClientConnectProbe")
      }
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true })
  }

  // Custom scripts without mountDomPageAgent pass through untouched.
  const customSource = 'console.log("custom content script")\n'
  assert.deepEqual(instrumentContentConnectProbe(customSource), { instrumented: false, code: customSource })
})
