import type { BrowserContext, Worker, Page } from "playwright"
import type { CommandHandle, BrowserConfig } from "./lib/contracts.mts"
import type { MaintenanceReport } from "./lib/contracts.mts"
import { toError } from "./lib/contracts.mts"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import { copySource, exists, fingerprint, ignored } from "./lib/workspace.mts"
import { handleCancellation, positiveTimeout } from "./lib/commands.mts"
import { createVerificationRunner, finishVerification } from "./lib/verification.mts"
import { readApplications, selectApplications } from "./lib/apps.mts"
import { chooseTheme, verifyThemes } from "./lib/theme-verification.mts"
import { loadApplicationBrowserConfig, prepareHmrUpdate } from "./lib/browser-config.mts"
import { assertTestPortAvailable, serverLogReady } from "./lib/test-ports.mts"
import { verifyAccessibility, accessibilityCoverage } from "./lib/accessibility.mts"
import { instrumentContentConnectProbe } from "./lib/extension-connect-probe.mts"

const root = fileURLToPath(new URL("../", import.meta.url))
const selected = selectApplications(await readApplications(root), process.argv[2])[0]
assert(selected?.type === "extension", "Expected a registered extension instance")
const runDir = resolve(process.argv[3] ?? join(root, ".reinit/verification", `extension-${selected.id}-${Date.now()}`))
const workspace = join(runDir, "workspace")
const app = join(workspace, selected.path)
const port = positiveTimeout(process.env.EXTENSION_TEST_PORT, 3102, "EXTENSION_TEST_PORT")
assert(port < 65536, "EXTENSION_TEST_PORT must be less than 65536")
const bridgePort =
  process.env.EXTENSION_TEST_BRIDGE_PORT !== undefined
    ? positiveTimeout(process.env.EXTENSION_TEST_BRIDGE_PORT, 0, "EXTENSION_TEST_BRIDGE_PORT")
    : undefined
if (bridgePort !== undefined) {
  assert(bridgePort < 65536, "EXTENSION_TEST_BRIDGE_PORT must be less than 65536")
  assert(bridgePort !== port, "EXTENSION_TEST_BRIDGE_PORT must differ from EXTENSION_TEST_PORT")
}
const report: MaintenanceReport & { runDir: string; checks: string[]; errors: string[] } = {
  appId: selected.id,
  checks: [],
  errors: [],
  runDir,
  startedAt: new Date().toISOString(),
}
const runner = createVerificationRunner({
  cwd: workspace,
  logDir: runDir,
  report,
  timeoutMs: positiveTimeout(process.env.EXTENSION_TEST_COMMAND_TIMEOUT_MS, 180_000, "EXTENSION_TEST_COMMAND_TIMEOUT_MS"),
})
const { start, run, until, phase } = runner
let server: CommandHandle | undefined, context: BrowserContext | undefined
let config: { extension: BrowserConfig["extension"] }
const sourceConfig = await loadApplicationBrowserConfig(root, selected)
const removeSignalHandlers = handleCancellation(runner, () => {
  console.error("Cancellation requested; closing the browser and test processes.")
  void context?.close().catch(() => {})
})
const originalFingerprint = await fingerprint(root)
report.sourceFingerprint = originalFingerprint
await mkdir(workspace, { recursive: true })

function passed(message: string) {
  report.checks.push(message)
  console.log(`✓ ${message}`)
}

async function launch(directory: string, profile: string, options: { enableBfcache?: boolean } = {}) {
  const context = await phase(`Launch Chromium: ${profile}`, () =>
    chromium.launchPersistentContext(join(runDir, profile), {
      channel: "chromium",
      headless: true,
      ...(options.enableBfcache ? { ignoreDefaultArgs: ["--disable-back-forward-cache"] } : {}),
      args: [`--disable-extensions-except=${directory}`, `--load-extension=${directory}`],
    }),
  )
  context.on("page", (page) => {
    page.on("pageerror", (error) => report.errors.push(`${profile}: ${error.message}`))
    page.on("console", (message) => {
      if (message.type() === "error") report.errors.push(`${profile}: ${message.text()}`)
    })
  })
  return context
}

async function extensionPages(context: BrowserContext) {
  let worker: Worker | undefined
  await until(() => {
    worker = context.serviceWorkers().find((item) => item.url().startsWith("chrome-extension://"))
    return Boolean(worker)
  }, "Extension service worker")
  assert(worker, "Production extension worker is missing")
  const id = new URL(worker.url()).host
  const popup = await context.newPage()
  await popup.setViewportSize({ width: 360, height: 280 })
  await popup.goto(`chrome-extension://${id}/index.html`)
  await config.extension.verifyPage({ page: popup, kind: "popup" })
  await verifyIdentity(popup)
  const opened = context.waitForEvent("page")
  await popup.evaluate(() => chrome.runtime.openOptionsPage())
  const options = await opened
  await options.waitForURL(`chrome-extension://${id}/options.html`)
  await options.setViewportSize({ width: 1280, height: 900 })
  await config.extension.verifyPage({ page: options, kind: "options" })
  await verifyIdentity(options)
  await config.extension.verifyBackground({ page: options, until })
  return { popup, options }
}

async function verifyIdentity(page: Page) {
  assert.equal(
    await page.locator("html").getAttribute("data-app-namespace"),
    selected.instanceId,
    "Extension shell lost its instance namespace",
  )
  assert.equal(
    await page.locator("html").getAttribute("data-app-legacy"),
    String(selected.legacy),
    "Extension shell changed its legacy preference policy",
  )
}

async function storageRoundTrip(popup: Page, options: Page, name: string) {
  const key = "__browser_client_verification__"
  await options.evaluate(({ key, name }) => chrome.storage.local.set({ [key]: name }), { key, name })
  assert.equal(await options.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key), name)
  await popup.reload()
  await config.extension.verifyPage({ page: popup, kind: "popup" })
  assert.equal(await popup.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key), name)
  await options.evaluate((key) => chrome.storage.local.remove(key), key)
}

function rewriteLocalOriginPort(source: string, fromPort: string, toPort: number) {
  return source
    .replaceAll(`http://127.0.0.1:${fromPort}`, `http://127.0.0.1:${toPort}`)
    .replaceAll(`http://localhost:${fromPort}`, `http://localhost:${toPort}`)
}

function resolveFixtureUrl(origin: string | undefined, overridePort: number | undefined) {
  const url = new URL(origin ?? "")
  assert(
    ["127.0.0.1", "localhost"].includes(url.hostname) && url.protocol === "http:" && url.origin === origin && Boolean(url.port),
    "Communication fixture must use an explicit local HTTP origin",
  )
  const originalPort = url.port
  if (overridePort !== undefined) url.port = String(overridePort)
  return { url, originalPort }
}

try {
  await assertTestPortAvailable(port)
  const configuredFixture = sourceConfig.extension?.verifyConnections
    ? resolveFixtureUrl(sourceConfig.extension.communicationOrigin, bridgePort)
    : undefined
  if (configuredFixture) await assertTestPortAvailable(Number(configuredFixture.url.port))
  let connectProbeInstrumented = false
  await phase("Source copy", async () => {
    for (const name of await readdir(root)) {
      if (!ignored(name)) await copySource(join(root, name), join(workspace, name), { root })
    }
    if (sourceConfig.extension?.editorFixture) {
      // The production template has no editor adapter. Browser acceptance adds
      // a local, reviewed fixture adapter only inside this disposable workspace.
      const fixtureSource = `${await readFile(join(root, "scripts/fixtures/editor-adapter.ts"), "utf8")}\n`
      await writeFile(
        join(app, "src/lib/editor-adapters.ts"),
        configuredFixture && bridgePort !== undefined && Number(configuredFixture.originalPort) !== bridgePort
          ? rewriteLocalOriginPort(fixtureSource, configuredFixture.originalPort, bridgePort)
          : fixtureSource,
      )
    }
    if (sourceConfig.extension?.verifyConnections) {
      // Install a disposable isolated-world connect probe only inside this temporary
      // verification workspace via AST so real Chromium tests verify exact mount identity
      // and Port creation counts without breaking expression positions in custom content scripts.
      const contentPath = join(app, "src/content.ts")
      if (await exists(contentPath)) {
        const contentSource = await readFile(contentPath, "utf8")
        const instrumented = instrumentContentConnectProbe(contentSource)
        if (instrumented.instrumented) {
          await writeFile(contentPath, instrumented.code)
          connectProbeInstrumented = true
        } else if (sourceConfig.extension.editorFixture) {
          throw new Error(`Could not instrument disposable content.ts connect probe at ${contentPath}`)
        }
      }
    }
    if (configuredFixture && bridgePort !== undefined && Number(configuredFixture.originalPort) !== bridgePort) {
      const policyPath = join(app, "src/bridge-policy.ts")
      const policySource = await readFile(policyPath, "utf8")
      const rewritten = rewriteLocalOriginPort(policySource, configuredFixture.originalPort, bridgePort)
      assert.notEqual(
        rewritten,
        policySource,
        `EXTENSION_TEST_BRIDGE_PORT could not rewrite port ${configuredFixture.originalPort} in ${policyPath}`,
      )
      await writeFile(policyPath, rewritten)
    }
  })
  await run("git", ["init", "--quiet"], "git.log")
  await run("pnpm", ["install", "--offline", "--frozen-lockfile"], "install.log")
  const loaded = await loadApplicationBrowserConfig(workspace, selected)
  assert(loaded.extension)
  config = { extension: loaded.extension }
  await run("node", ["scripts/check-extension-compat.mts", selected.id], "compat.log")
  server = start(
    "pnpm",
    ["--filter", selected.packageName, "dev"],
    "dev.log",
    { APP_DEV_PORT: String(port), APP_INSTANCE_ID: selected.id },
    0,
  )
  await phase("Development server ready", () =>
    until(
      async () => {
        assert.equal(server!.child.exitCode, null, `Development server exited: ${join(runDir, "dev.log")}`)
        if (!(await serverLogReady(join(runDir, "dev.log")))) return false
        return (
          (await exists(join(app, "dist-dev/manifest.json"))) &&
          (await fetch(`http://127.0.0.1:${port}/@vite/client`, { signal: AbortSignal.timeout(2000) })).ok
        )
      },
      "Development output and Vite server",
      60_000,
    ),
  )
  context = await launch(join(app, "dist-dev"), "profile-dev")
  runner.check()
  const launchedBrowser = context.browser()
  assert(launchedBrowser)
  report.chromium = launchedBrowser.version()
  const { popup, options } = await phase("Development pages and storage", async () => {
    assert(context)
    const pages = await extensionPages(context)
    await storageRoundTrip(pages.popup, pages.options, "Development storage test")
    return pages
  })
  if (config.extension.verifyInteractions) {
    await phase("Development settings interactions", () =>
      config.extension.verifyInteractions!({ popup, options, until, runDir, profile: "development" }),
    )
    passed("Development popup / options settings, validation, persistence, synchronization and failure recovery passed")
  }
  await popup.screenshot({ path: join(runDir, "extension-popup.png"), fullPage: true })
  passed("Development extension loaded; configured popup / options, background initialization and storage round trip passed")
  await phase("Development themes", () =>
    verifyThemes(options, { peer: popup, errors: report.errors, screenshot: join(runDir, "extension-dev-dark.png") }),
  )
  passed("Development extension themes, popup / options synchronization, persistence and system preference passed")

  const hmrUpdate = await prepareHmrUpdate(workspace, config.extension.hmr, selected.path)
  const paths = ["packages/ui/src/components/button.tsx", "packages/ui/src/styles/globals.css"]
  const originals = await Promise.all(paths.map((path) => readFile(join(workspace, path), "utf8")))
  await options.emulateMedia({ colorScheme: "light" })
  // An unavailable storage backend makes the selected theme a real React-only
  // state probe: remounting the provider cannot restore dark mode from disk.
  await options.evaluate(() => {
    window.__hmrSentinel = "same-document"
    Object.defineProperty(window, "localStorage", {
      get: () => {
        throw new DOMException("Storage disabled", "SecurityError")
      },
    })
  })
  await chooseTheme(options, "dark")
  const background = await options.evaluate(() => getComputedStyle(document.body).backgroundColor)
  let navigations = 0
  options.on("framenavigated", (frame) => {
    if (frame === options.mainFrame()) navigations++
  })
  const preserved = async () => {
    assert(
      await options.locator("html").evaluate((element) => element.classList.contains("dark")),
      "HMR lost React theme state",
    )
    assert.equal(await options.evaluate(() => getComputedStyle(document.body).backgroundColor), background)
    await options.getByRole("button", { name: "Toggle theme", exact: true }).click()
    assert.equal(await options.getByRole("menuitemradio", { name: "Dark", exact: true }).getAttribute("aria-checked"), "true")
    await options.keyboard.press("Escape")
    assert.equal(await options.evaluate(() => window.__hmrSentinel), "same-document")
    assert.equal(navigations, 0, "HMR caused a full page reload")
  }
  await phase("Extension React HMR", async () => {
    await hmrUpdate.apply()
    await config.extension.hmr.verify({ page: options, popup })
    await preserved()
  })
  passed("Extension React HMR retained theme state without storage persistence or a full page reload")

  await phase("Shared component HMR", async () => {
    assert(originals[0].includes('data-slot="button"'))
    await writeFile(
      join(workspace, paths[0]),
      originals[0].replace('data-slot="button"', 'data-slot="button" data-hmr-shared="updated"'),
    )
    await options
      .getByRole("button", { name: "Toggle theme", exact: true })
      .and(options.locator('[data-hmr-shared="updated"]'))
      .waitFor()
    await popup
      .getByRole("button", { name: "Toggle theme", exact: true })
      .and(popup.locator('[data-hmr-shared="updated"]'))
      .waitFor()
    await preserved()
  })
  passed("Shared shadcn/ui Button HMR updated popup / options and retained React state")

  await phase("Shared style HMR", async () => {
    await writeFile(
      join(workspace, paths[1]),
      `${originals[1]}\n[data-slot="dropdown-menu-trigger"] { border-top-width: 7px !important; }\n`,
    )
    await until(
      () =>
        options
          .getByRole("button", { name: "Toggle theme", exact: true })
          .evaluate((button) => getComputedStyle(button).borderTopWidth === "7px"),
      "Shared theme CSS HMR",
    )
    await preserved()
  })
  passed("Shared Tailwind / UI style HMR retained React state")
  await context.close()
  context = undefined
  await server.stop()
  server = undefined
  for (let i = 0; i < paths.length; i++) await writeFile(join(workspace, paths[i]), originals[i])
  await hmrUpdate.restore()

  await run("pnpm", ["--filter", selected.packageName, "build"], "build.log")
  await run("node", ["scripts/check-extension.mts", selected.id], "production-check.log")
  context = await launch(join(app, "dist"), "profile-production")
  runner.check()
  const network: string[] = []
  context.on("request", (request) => {
    if (/^https?:/.test(request.url())) network.push(request.url())
  })
  const production = await phase("Production pages and storage", async () => {
    assert(context)
    const pages = await extensionPages(context)
    await storageRoundTrip(pages.popup, pages.options, "Production storage test")
    return pages
  })
  if (config.extension.verifyInteractions) {
    await phase("Production settings interactions", () =>
      config.extension.verifyInteractions!({ ...production, until, runDir, profile: "production" }),
    )
    passed("Production popup / options settings, validation, persistence, synchronization and failure recovery passed")
  }
  await phase("Production themes", () =>
    verifyThemes(production.options, {
      peer: production.popup,
      errors: report.errors,
      screenshot: join(runDir, "extension-production-dark.png"),
    }),
  )
  passed("Production extension themes and page synchronization passed under strict CSP without inline scripts")
  await phase("Accessibility: production popup and options", async () => {
    const scans = [
      ...(await verifyAccessibility(production.popup, runDir, "popup", [360, 320])),
      ...(await verifyAccessibility(production.options, runDir, "options")),
    ]
    if (config.extension.verifyConnections) {
      const panel = await context!.newPage()
      try {
        await panel.goto(new URL("sidepanel.html", production.options.url()).href)
        await verifyIdentity(panel)
        scans.push(...(await verifyAccessibility(panel, runDir, "sidepanel", [360, 320])))
      } finally {
        await panel.close()
      }
    }
    report.accessibility = accessibilityCoverage(scans)
  })
  assert.deepEqual(network, [], "Production extension requested external HTTP resources")
  assert.deepEqual(report.errors, [], "Browser runtime errors detected")
  passed(
    "Production extension loaded independently after stopping the dev server; background, popup, options and storage passed without external HTTP requests or runtime errors",
  )
  if (config.extension.verifyPreview) {
    server = start(
      "pnpm",
      ["--filter", selected.packageName, "preview:ui"],
      "preview.log",
      { APP_DEV_PORT: String(port), APP_INSTANCE_ID: selected.id },
      0,
    )
    await phase("Browser preview ready", () =>
      until(
        async () => {
          assert.equal(server!.child.exitCode, null, "Preview server exited early")
          return (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })).ok
        },
        "Extension browser preview",
        60_000,
      ),
    )
    const page = await context.newPage()
    try {
      await page.goto(`http://127.0.0.1:${port}/`)
      await verifyIdentity(page)
      await phase("Browser preview settings", () => config.extension.verifyPreview!({ page, until, runDir }))
      assert.deepEqual(report.errors, [], "Browser preview runtime errors detected")
      passed("Ordinary browser popup / options preview, separate settings persistence and responsive layouts passed")
    } finally {
      await page.close()
      await server.stop()
      server = undefined
    }
  }
  if (config.extension.verifyConnections) {
    await context.close()
    context = undefined
    // Launch a dedicated production communication profile with BFCache enabled so dev, HMR,
    // production settings/themes/a11y, and ordinary preview retain Playwright's default args.
    context = await launch(join(app, "dist"), "profile-communication", { enableBfcache: true })
    runner.check()
    const commNetwork: Array<{ method: string; url: string }> = []
    context.on("request", (request) => {
      if (/^https?:/.test(request.url())) commNetwork.push({ method: request.method(), url: request.url() })
    })
    const communication = await phase("Communication profile extension pages", async () => {
      assert(context)
      return await extensionPages(context)
    })
    const { url: fixtureUrl } = resolveFixtureUrl(config.extension.communicationOrigin, bridgePort)
    const fixturePort = Number(fixtureUrl.port)
    await assertTestPortAvailable(fixturePort)
    const fixture = start(
      process.execPath,
      ["scripts/fixtures/extension-bridge.mts", String(fixturePort)],
      "bridge-fixture.log",
      {},
      0,
    )
    const forbiddenDynamicPorts = new Set([3000, fixturePort])
    const policyFilePath = join(app, "src/bridge-policy.ts")
    if (await exists(policyFilePath)) {
      const policyText = await readFile(policyFilePath, "utf8")
      for (const match of policyText.matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/g)) {
        forbiddenDynamicPorts.add(Number(match[1]))
      }
    }
    const createDynamicServer = () =>
      createServer((request, response) => {
        let parsedUrl: URL
        try {
          parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1")
        } catch {
          response.writeHead(400)
          response.end("Bad request")
          return
        }
        const path = parsedUrl.pathname
        response.setHeader("Cache-Control", "public, max-age=60")
        response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; object-src 'none'")
        if (path === "/bfcache") {
          response.setHeader("Content-Type", "text/html; charset=utf-8")
          response.end(
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dynamic BFCache fixture</title></head><body><main><h1>Dynamic BFCache fixture</h1><button id="bfcache-btn" type="button">Ping dynamic page</button></main><script type="module" src="/bfcache.js"></script></body></html>',
          )
          return
        }
        if (path === "/bfcache-away") {
          response.setHeader("Content-Type", "text/html; charset=utf-8")
          response.end(
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dynamic BFCache away</title></head><body><main><h1>Dynamic BFCache away</h1></main></body></html>',
          )
          return
        }
        if (path === "/bfcache.js") {
          response.setHeader("Content-Type", "text/javascript; charset=utf-8")
          response.end(
            [
              "window.__bfcacheTransitions = [];",
              'window.addEventListener("pagehide", (event) => { window.__bfcacheTransitions.push({ type: "pagehide", persisted: Boolean(event.persisted), isTrusted: Boolean(event.isTrusted) }); });',
              'window.addEventListener("pageshow", (event) => { window.__bfcacheTransitions.push({ type: "pageshow", persisted: Boolean(event.persisted), isTrusted: Boolean(event.isTrusted) }); });',
            ].join("\n"),
          )
          return
        }
        if (path === "/favicon.ico") {
          response.writeHead(204)
          response.end()
          return
        }
        response.writeHead(404)
        response.end("Not found")
      })
    const bindDynamicServer = async (): Promise<{ server: ReturnType<typeof createServer>; origin: string }> => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const candidate = createDynamicServer()
        const portBound = await new Promise<number>((resolvePort, rejectPort) => {
          candidate.once("error", rejectPort)
          candidate.listen(0, "127.0.0.1", () => {
            const address = candidate.address()
            if (!address || typeof address === "string") {
              rejectPort(new Error("Dynamic fixture server did not bind a TCP port"))
              return
            }
            resolvePort(address.port)
          })
        })
        if (!forbiddenDynamicPorts.has(portBound)) {
          return { server: candidate, origin: `http://127.0.0.1:${portBound}` }
        }
        await new Promise<void>((resolveClose, rejectClose) =>
          candidate.close((err) => (err ? rejectClose(err) : resolveClose())),
        )
      }
      throw new Error("Unable to bind a dynamic BFCache fixture port distinct from static origins and port 3000")
    }
    let dynamicServer: ReturnType<typeof createServer> | undefined
    let hasCommPrimaryError = false
    let commPrimaryError: unknown
    const commCleanupErrors: unknown[] = []
    try {
      await until(async () => {
        assert.equal(fixture.child.exitCode, null)
        return (await fetch(fixtureUrl, { signal: AbortSignal.timeout(2000) })).ok
      }, "Communication fixture ready")
      const boundDynamic = await bindDynamicServer()
      dynamicServer = boundDynamic.server
      const dynamicFixtureOrigin = boundDynamic.origin
      await phase("Production unified SDK communication and worker recovery", () =>
        config.extension.verifyConnections!({
          context: context!,
          ...communication,
          until,
          fixtureOrigin: fixtureUrl.origin,
          dynamicFixtureOrigin,
          expectConnectProbe: connectProbeInstrumented,
          passed,
        }),
      )
      const allowedFixturePaths = [
        "/",
        "/editor",
        "/agent",
        "/fixture.js",
        "/agent-fixture.js",
        "/sdk/client.mts",
        "/sdk/protocol.mts",
        "/sdk/browser-agent.mts",
        "/sdk/capabilities.mts",
        "/sdk/editor.mts",
        "/favicon.ico",
      ]
      const allowedDynamicPaths = ["/bfcache", "/bfcache-away", "/bfcache.js", "/favicon.ico"]
      assert(
        commNetwork.every((entry) => {
          if (entry.method !== "GET") return false
          const url = new URL(entry.url)
          if (url.origin === fixtureUrl.origin) {
            if (!allowedFixturePaths.includes(url.pathname)) return false
            return url.search === "" || (url.pathname === "/" && url.search === "?new-document=1")
          }
          if (url.origin === dynamicFixtureOrigin) {
            return allowedDynamicPaths.includes(url.pathname) && url.search === ""
          }
          return false
        }),
        `Communication acceptance requested an unexpected network resource: ${JSON.stringify(commNetwork)}`,
      )
      assert.deepEqual(report.errors, [], "Communication runtime errors detected")
      passed(
        "Web consent, document routing, targeted state, revocation, navigation, worker restart and flood limits passed with the actual SDK",
      )
    } catch (caught) {
      hasCommPrimaryError = true
      commPrimaryError = caught
    } finally {
      if (dynamicServer) {
        const closing = dynamicServer
        try {
          await new Promise<void>((resolveClose, rejectClose) =>
            closing.close((err) => (err ? rejectClose(err) : resolveClose())),
          )
        } catch (caught) {
          commCleanupErrors.push(caught)
        }
      }
      try {
        await fixture.stop()
      } catch (caught) {
        commCleanupErrors.push(caught)
      }
    }
    if (hasCommPrimaryError && commCleanupErrors.length > 0) {
      throw new AggregateError([commPrimaryError, ...commCleanupErrors], "Communication acceptance and cleanup both failed")
    }
    if (hasCommPrimaryError) throw commPrimaryError
    if (commCleanupErrors.length === 1) throw commCleanupErrors[0]
    if (commCleanupErrors.length > 1) {
      throw new AggregateError(commCleanupErrors, "Multiple communication cleanup errors occurred")
    }
  }
  assert.equal(await fingerprint(root), originalFingerprint, "Test changed the original workspace source")
  passed("Browser test only modified a temporary copy; original workspace source is unchanged")
  report.status = "passed"
} catch (caught) {
  const error = toError(caught)
  report.status = "failed"
  report.failure = error.stack
  throw error
} finally {
  await finishVerification(report, [() => context?.close(), runner.close, removeSignalHandlers])
}
