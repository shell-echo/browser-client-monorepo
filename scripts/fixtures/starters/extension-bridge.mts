import assert from "node:assert/strict"
import type { BrowserContext, Page } from "playwright"
import type { Until } from "../../lib/contracts.mts"

export async function verifyExtensionBridge({
  context,
  popup,
  options,
  until,
  fixtureOrigin,
  dynamicFixtureOrigin,
  expectConnectProbe = false,
  passed,
}: {
  context: BrowserContext
  popup: Page
  options: Page
  until: Until
  fixtureOrigin: string
  dynamicFixtureOrigin?: string
  expectConnectProbe?: boolean
  passed?(message: string): void
}) {
  const extensionId = new URL(options.url()).hostname
  const site = await context.newPage()
  const panel = await context.newPage()
  const originalName: unknown = await options.evaluate(
    async () => (await chrome.storage.local.get("workspaceName")).workspaceName,
  )
  let hasOuterPrimaryError = false
  let outerPrimaryError: unknown
  const outerCleanupErrors: unknown[] = []
  try {
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`)
    await panel.getByRole("heading", { name: "Browser connection", exact: true }).waitFor()
    await panel.getByRole("status").filter({ hasText: "connected" }).waitFor()
    await site.goto(fixtureOrigin)
    await until(() => site.evaluate(() => Boolean(window.__bridgeTest)), "Web SDK fixture ready")
    await site.evaluate((id) => window.__bridgeTest!.connect(id), extensionId)
    assert.equal(
      await site.evaluate(async () => {
        try {
          await window.__bridgeTest!.client!.request("workspace.get", {})
          return "UNEXPECTED_SUCCESS"
        } catch (error) {
          return (error as { code: string }).code
        }
      }),
      "NOT_AUTHORIZED",
    )
    assert.equal(
      await site.evaluate(async () => {
        try {
          await window.__bridgeTest!.client!.request("workspace.set", { name: "Unauthorized" })
          return "UNEXPECTED_SUCCESS"
        } catch (error) {
          return (error as { code: string }).code
        }
      }),
      "FORBIDDEN",
    )
    async function approve() {
      await site.evaluate(() =>
        window.__bridgeTest!.client!.request("access.request", { capabilities: ["workspace.read", "page.read"] }),
      )
      await options.getByRole("button", { name: "Allow this page", exact: true }).click()
      await until(() => site.evaluate(() => window.__bridgeTest!.access.includes("page.read")), "Document-scoped approval")
    }
    await approve()
    await site.evaluate(() => {
      window.__bridgeTest!.watch()
      const range = document.createRange()
      range.selectNodeContents(document.getElementById("selection")!)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    const page = await site.evaluate(() => window.__bridgeTest!.client!.request("page.read", {}))
    assert.equal(page.selection, "Selected through the isolated agent")
    assert.equal(page.title, "Bridge fixture")
    assert.equal(page.url, `${fixtureOrigin}/`)
    const updated = "Bridge subscription check"
    await options.getByRole("textbox", { name: "Workspace name", exact: true }).fill(updated)
    await options.getByRole("button", { name: "Save changes", exact: true }).click()
    await until(
      () => site.evaluate((name) => window.__bridgeTest!.values.some((value) => value.name === name), updated),
      "Web targeted subscription",
    )
    await panel.getByRole("status").filter({ hasText: updated }).waitFor()
    await popup.getByRole("status").filter({ hasText: updated }).waitFor()
    const legacyName = "Legacy workspace ".repeat(6)
    const boundedName = legacyName.slice(0, 80)
    try {
      await options.evaluate((workspaceName) => chrome.storage.local.set({ workspaceName }), legacyName)
      await until(
        async () => (await popup.locator("[data-workspace-name]").innerText()) === boundedName,
        "Popup bounds existing workspace names",
      )
      await until(
        async () => (await options.getByRole("textbox", { name: "Workspace name", exact: true }).inputValue()) === boundedName,
        "Options shares the bounded workspace read",
      )
      await panel.getByRole("status").filter({ hasText: boundedName }).waitFor()
      await until(
        () => site.evaluate((name) => window.__bridgeTest!.values.some((value) => value.name === name), boundedName),
        "Web subscription shares the bounded workspace read",
      )
      assert.deepEqual(await site.evaluate(() => window.__bridgeTest!.client!.request("workspace.get", {})), {
        name: boundedName,
      })
      assert.equal(
        await options.evaluate(async () => (await chrome.storage.local.get("workspaceName")).workspaceName),
        legacyName,
        "Reading workspace settings must preserve the full stored value",
      )
    } finally {
      await options.evaluate((workspaceName) => chrome.storage.local.set({ workspaceName }), updated)
    }
    await until(
      async () =>
        (await popup.locator("[data-workspace-name]").innerText()) === updated &&
        (await options.getByRole("textbox", { name: "Workspace name", exact: true }).inputValue()) === updated,
      "Workspace fixture restored in extension pages",
    )
    await panel.getByRole("status").filter({ hasText: updated }).waitFor()
    await until(
      () => site.evaluate((name) => window.__bridgeTest!.values.at(-1)?.name === name, updated),
      "Workspace fixture restored in Web subscription",
    )
    await options.getByRole("button", { name: "Revoke access", exact: true }).click()
    await until(() => site.evaluate(() => window.__bridgeTest!.access.length === 0), "Web revocation snapshot")
    assert.equal(
      await site.evaluate(async () => {
        try {
          await window.__bridgeTest!.client!.request("page.read", {})
          return "UNEXPECTED_SUCCESS"
        } catch (error) {
          return (error as { code: string }).code
        }
      }),
      "NOT_AUTHORIZED",
    )
    await approve()
    await site.goto(`${fixtureOrigin}/?new-document=1`)
    await until(() => site.evaluate(() => Boolean(window.__bridgeTest)), "New Web document")
    await site.evaluate((id) => window.__bridgeTest!.connect(id), extensionId)
    assert.equal(
      await site.evaluate(async () => {
        try {
          await window.__bridgeTest!.client!.request("workspace.get", {})
          return "UNEXPECTED_SUCCESS"
        } catch (error) {
          return (error as { code: string }).code
        }
      }),
      "NOT_AUTHORIZED",
      "Navigation must not inherit an old grant",
    )
    await approve()
    const before = await site.evaluate(() => window.__bridgeTest!.client!.request("bridge.info", {}))
    const cdp = await context.newCDPSession(options)
    try {
      let versionId: string | undefined
      cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
        versionId =
          versions.find(
            (version) =>
              version.scriptURL.startsWith(`chrome-extension://${extensionId}/`) && version.runningStatus === "running",
          )?.versionId ?? versionId
      })
      await cdp.send("ServiceWorker.enable")
      await until(() => Boolean(versionId), "Actual extension worker version")
      await cdp.send("ServiceWorker.stopWorker", { versionId: versionId! })
      await until(
        async () => {
          try {
            const info = await site.evaluate(() => window.__bridgeTest!.client!.request("bridge.info", {}))
            return info.epoch !== before.epoch
          } catch {
            return false
          }
        },
        "Actual worker termination and new epoch",
        30_000,
      )
      assert.deepEqual(await site.evaluate(() => window.__bridgeTest!.client!.request("workspace.get", {})), { name: updated })
      assert.equal((await site.evaluate(() => window.__bridgeTest!.client!.request("page.read", {}))).title, "Bridge fixture")
    } finally {
      await cdp.detach()
    }
    // A document shares its quota across all Ports. Use another real document
    // to verify that closing its flooding Port preserves this approved client.
    const floodSite = await context.newPage()
    try {
      await floodSite.goto(fixtureOrigin)
      await until(() => floodSite.evaluate(() => Boolean(window.__bridgeTest)), "Separate flooding document ready")
      assert.equal(
        await floodSite.evaluate((id) => window.__bridgeTest!.flood(id), extensionId),
        true,
        "Flooding port was not closed",
      )
    } finally {
      await floodSite.close()
    }
    assert.equal((await site.evaluate(() => window.__bridgeTest!.client!.request("bridge.info", {}))).version, 1)
    const disposablePopup = await context.newPage()
    await disposablePopup.goto(`chrome-extension://${extensionId}/index.html`)
    await disposablePopup.locator("[data-extension-id]").waitFor()
    await disposablePopup.close()
    assert.deepEqual(await site.evaluate(() => window.__bridgeTest!.client!.request("workspace.get", {})), { name: updated })

    // Verify Phase 1 Agent primitives (interactive snapshot, ref targeting, ELEMENT_STALE, and page.wait) in real Chromium.
    const agentSite = await context.newPage()
    try {
      await agentSite.goto(`${fixtureOrigin}/agent`)
      await until(() => agentSite.evaluate(() => Boolean(window.__bridgeTest)), "Agent primitives fixture ready")
      await agentSite.evaluate((id) => window.__bridgeTest!.connect(id), extensionId)
      await agentSite.evaluate(() =>
        window.__bridgeTest!.client!.request("access.request", {
          capabilities: ["page.observe", "page.click", "page.type", "page.wait", "tabs.read", "tabs.control"],
        }),
      )
      await options.getByRole("button", { name: "Allow this page", exact: true }).click()
      await until(
        () => agentSite.evaluate(() => window.__bridgeTest!.access.includes("tabs.control")),
        "Agent primitives approval",
      )
      const observed = await agentSite.evaluate(() =>
        window.__bridgeTest!.client!.request("page.observe", { includeScreenshot: false, includeSnapshot: true }),
      )
      assert(observed.snapshot, "Expected interactive snapshot in real Chromium")
      assert(observed.snapshot.suppressedCount >= 2, "Password input and sensitive button must be suppressed from snapshot")
      assert(
        !observed.snapshot.elements.some((item) => item.name === "Secret"),
        "Sensitive password input must never appear in snapshot elements",
      )
      assert(
        !observed.snapshot.elements.some((item) => item.name.includes("445566") || item.name.includes("778899")),
        "Sensitive descendant text in buttons and labels must never leak into snapshots",
      )
      const snapshotId = observed.snapshot.snapshotId
      const queryEl = observed.snapshot.elements.find((item) => item.name === "Query" && item.role === "textbox")
      const triggerEl = observed.snapshot.elements.find((item) => item.name === "Run workflow" && item.role === "button")
      const ephemeralEl = observed.snapshot.elements.find((item) => item.name === "Temporary step" && item.role === "button")
      const publishEl = observed.snapshot.elements.find((item) => item.name === "Publish" && item.role === "button")
      assert(queryEl && triggerEl && ephemeralEl && publishEl, "Expected all fixture controls in interactive snapshot")
      assert.equal(publishEl.requiresConfirmation, true, "Publish button must flag requiresConfirmation")

      const typed = await agentSite.evaluate(
        ({ id, ref }) =>
          window.__bridgeTest!.client!.request("page.type", {
            target: { snapshotId: id, ref },
            text: "Real ref typing",
            replace: true,
          }),
        { id: snapshotId, ref: queryEl.ref },
      )
      assert.equal(typed.accepted, true)
      assert.equal(typed.ref, queryEl.ref)
      assert.equal(await agentSite.locator("#query").inputValue(), "Real ref typing")

      assert.equal(
        await agentSite.evaluate(
          async ({ id, ref }) => {
            try {
              await window.__bridgeTest!.client!.request("page.click", { target: { snapshotId: id, ref } })
              return "UNEXPECTED_SUCCESS"
            } catch (error) {
              return (error as { code: string }).code
            }
          },
          { id: snapshotId, ref: publishEl.ref },
        ),
        "CONFIRMATION_REQUIRED",
        "High-impact ref click must require confirm=true",
      )

      const clicked = await agentSite.evaluate(
        ({ id, ref }) => window.__bridgeTest!.client!.request("page.click", { target: { snapshotId: id, ref } }),
        { id: snapshotId, ref: triggerEl.ref },
      )
      assert.equal(clicked.accepted, true)
      assert.equal(clicked.ref, triggerEl.ref)

      const waitedText = await agentSite.evaluate(() =>
        window.__bridgeTest!.client!.request("page.wait", { kind: "text", text: "Async action complete", timeoutMs: 2_000 }),
      )
      assert.equal(waitedText.matched, true)

      assert.equal(
        await agentSite.evaluate(async () => {
          try {
            await window.__bridgeTest!.client!.request("page.wait", {
              kind: "text",
              text: "Vault token 998877",
              timeoutMs: 150,
            })
            return "UNEXPECTED_SUCCESS"
          } catch (error) {
            return (error as { code: string }).code
          }
        }),
        "TIMEOUT",
        "page.wait must never match text inside sensitive subtrees",
      )

      const waitedDetached = await agentSite.evaluate(
        ({ id, ref }) =>
          window.__bridgeTest!.client!.request("page.wait", {
            kind: "ref",
            snapshotId: id,
            ref,
            state: "detached",
            timeoutMs: 1_000,
          }),
        { id: snapshotId, ref: ephemeralEl.ref },
      )
      assert.equal(waitedDetached.matched, true)

      assert.equal(
        await agentSite.evaluate(
          async ({ id, ref }) => {
            try {
              await window.__bridgeTest!.client!.request("page.click", { target: { snapshotId: id, ref } })
              return "UNEXPECTED_SUCCESS"
            } catch (error) {
              return (error as { code: string }).code
            }
          },
          { id: snapshotId, ref: ephemeralEl.ref },
        ),
        "ELEMENT_STALE",
        "Clicking a detached snapshot ref must fail with ELEMENT_STALE",
      )

      // Verify Phase 2 controlled multi-tab & site-permission isolation in real Chromium.
      assert.equal(
        await agentSite.evaluate(async () => {
          try {
            await window.__bridgeTest!.client!.request("sites.list", {})
            return "UNEXPECTED_SUCCESS"
          } catch (error) {
            return (error as { code: string }).code
          }
        }),
        "FORBIDDEN",
        "Web clients must not access trusted UI site permission controls",
      )
      assert.equal(
        await agentSite.evaluate(async () => {
          try {
            await window.__bridgeTest!.client!.request("tabs.open", { url: "https://example.com/", confirm: true })
            return "UNEXPECTED_SUCCESS"
          } catch (error) {
            return (error as { code: string }).code
          }
        }),
        "FORBIDDEN",
        "Web clients must not open cross-origin tabs",
      )
      const listedTabs = await agentSite.evaluate(() => window.__bridgeTest!.client!.request("tabs.list", {}))
      assert(listedTabs.tabs.length >= 1, "Expected at least one same-origin fixture tab")
      assert(
        listedTabs.tabs.every((tab) => tab.origin === fixtureOrigin),
        "Web tabs.list must only return tabs on the approved origin",
      )
      const opened = await agentSite.evaluate(
        (url) => window.__bridgeTest!.client!.request("tabs.open", { url, active: false, confirm: true }),
        `${fixtureOrigin}/agent`,
      )
      assert.equal(opened.accepted, true)
      assert.equal(opened.origin, fixtureOrigin)
      try {
        const focused = await agentSite.evaluate(
          (tabId) => window.__bridgeTest!.client!.request("tabs.focus", { tabId }),
          opened.tabId,
        )
        assert.equal(focused.accepted, true)
        assert.equal(focused.tabId, opened.tabId)
        await options.getByRole("button", { name: "Refresh authorized tabs", exact: true }).click()
        await options.getByRole("region", { name: "Authorized tabs" }).waitFor()
        await options
          .getByText(
            "Chrome host permissions apply per host (ignoring port); the broker still enforces each exact origin listed below.",
            { exact: true },
          )
          .waitFor()

        // Verify Phase 3 Active session controls (Pause / Resume / Revoke all) in real Chromium.
        await options.getByRole("button", { name: "Pause agent", exact: true }).click()
        await options.getByRole("button", { name: "Resume agent", exact: true }).waitFor()
        assert.equal(
          await agentSite.evaluate(async () => {
            try {
              await window.__bridgeTest!.client!.request("page.observe", { includeScreenshot: false })
              return "UNEXPECTED_SUCCESS"
            } catch (error) {
              return (error as { code: string }).code
            }
          }),
          "PAUSED",
          "Pausing agent in extension UI must block active web SDK calls with PAUSED",
        )
        await options.getByRole("button", { name: "Resume agent", exact: true }).click()
        await options.getByRole("button", { name: "Pause agent", exact: true }).waitFor()
        const resumed = await agentSite.evaluate(() =>
          window.__bridgeTest!.client!.request("page.observe", { includeScreenshot: false }),
        )
        assert.equal(resumed.page.title, "Agent primitives fixture")

        await options.getByRole("button", { name: "Revoke all", exact: true }).click()
        await until(
          async () =>
            await agentSite.evaluate(async () => {
              try {
                await window.__bridgeTest!.client!.request("page.observe", { includeScreenshot: false })
                return false
              } catch (error) {
                const code = (error as { code?: string }).code
                return code === "NOT_AUTHORIZED" || code === "DISCONNECTED"
              }
            }),
          "Revoke all ends active agent grants",
        )
      } finally {
        await options.evaluate((tabId) => chrome.tabs.remove(tabId).catch(() => undefined), opened.tabId)
      }
    } finally {
      await agentSite.close()
    }

    // Verify dynamic-origin BFCache pageshow recovery on demand via preparePage() in real Chromium (A-08c).
    if (dynamicFixtureOrigin) {
      type UiResponse<T> = { ok: true; value: T } | { ok: false; code: string; message: string }
      const uiRequestRaw = async <T,>(method: string, params: Record<string, unknown>): Promise<UiResponse<T>> =>
        (await options.evaluate(
          async ({ method, params }) => {
            const port = chrome.runtime.connect({ name: "browser-client/v1" })
            const id = crypto.randomUUID()
            return await new Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }>((resolve) => {
              let settled = false
              const finish = (outcome: { ok: true; value: unknown } | { ok: false; code: string; message: string }) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                port.onMessage.removeListener(onMessage)
                port.onDisconnect.removeListener(onDisconnect)
                try {
                  port.disconnect()
                } catch {
                  /* Port already closed. */
                }
                resolve(outcome)
              }
              const timer = setTimeout(() => {
                finish({ ok: false, code: "TIMEOUT", message: `UI bridge timeout for ${method}` })
              }, 10_000)
              const onMessage = (message: { kind?: string; id?: string; value?: unknown; code?: string; message?: string }) => {
                if (message.id !== id) return
                if (message.kind === "result") finish({ ok: true, value: message.value })
                else finish({ ok: false, code: message.code ?? "UNKNOWN", message: message.message ?? "UI bridge error" })
              }
              const onDisconnect = () => {
                finish({ ok: false, code: "DISCONNECTED", message: `UI bridge disconnected during ${method}` })
              }
              port.onMessage.addListener(onMessage)
              port.onDisconnect.addListener(onDisconnect)
              port.postMessage({ v: 1, kind: "request", id, method, params, deadline: Date.now() + 9_000 })
            })
          },
          { method, params },
        )) as UiResponse<T>

      const uiRequest = async <T,>(method: string, params: Record<string, unknown>): Promise<T> => {
        const outcome = await uiRequestRaw<T>(method, params)
        if (!outcome.ok) {
          throw Object.assign(new Error(`${method} failed (${outcome.code}): ${outcome.message}`), { code: outcome.code })
        }
        return outcome.value
      }

      const uiRequestErrorCode = async (method: string, params: Record<string, unknown>): Promise<string> => {
        const outcome = await uiRequestRaw<unknown>(method, params)
        return outcome.ok ? "UNEXPECTED_SUCCESS" : outcome.code
      }

      type ConnectProbeSnapshot = {
        probe: {
          mountId: string
          mountCount: number
          connectCount: number
          disconnectCount: number
          activeConnections: number
        } | null
        hookPresent: boolean
        sameHookInstance: boolean
      }
      const readConnectProbe = async (tabId: number): Promise<ConnectProbeSnapshot | null> =>
        await options.evaluate(async (id) => {
          const entries = await chrome.scripting.executeScript({
            target: { tabId: id, frameIds: [0] },
            func: () => {
              const scope = globalThis as typeof globalThis & {
                __browserClientConnectProbe?: {
                  mountId: string
                  mountCount: number
                  connectCount: number
                  disconnectCount: number
                  activeConnections: number
                  initialHook?: unknown
                }
                __browserClientPageAgent?: { connect?: unknown }
              }
              const probe = scope.__browserClientConnectProbe
              const currentHook = scope.__browserClientPageAgent
              return {
                probe: probe
                  ? {
                      mountId: probe.mountId,
                      mountCount: probe.mountCount,
                      connectCount: probe.connectCount,
                      disconnectCount: probe.disconnectCount,
                      activeConnections: probe.activeConnections,
                    }
                  : null,
                hookPresent: typeof currentHook?.connect === "function",
                sameHookInstance: Boolean(probe?.initialHook && currentHook && probe.initialHook === currentHook),
              }
            },
          })
          return entries[0]?.result ?? null
        }, tabId)

      const sitesBefore = await uiRequest<{ staticOrigins: string[]; dynamicOrigins: string[] }>("sites.list", {})
      assert.equal(
        sitesBefore.staticOrigins.includes(dynamicFixtureOrigin),
        false,
        `Dynamic BFCache fixture origin ${dynamicFixtureOrigin} must not be in staticOrigins`,
      )
      assert.equal(
        sitesBefore.dynamicOrigins.includes(dynamicFixtureOrigin),
        false,
        `Dynamic BFCache fixture origin ${dynamicFixtureOrigin} must not be pre-authorized`,
      )

      const dynamicPage = await context.newPage()
      let needsDynamicCleanup = false
      let hasPrimaryError = false
      let primaryError: unknown
      const cleanupErrors: unknown[] = []
      try {
        needsDynamicCleanup = true
        const allowResult = await uiRequest<{ origin: string; added: boolean }>("sites.allow", {
          origin: dynamicFixtureOrigin,
        })
        assert.equal(allowResult.origin, dynamicFixtureOrigin)
        assert.equal(allowResult.added, true)

        await dynamicPage.goto(`${dynamicFixtureOrigin}/bfcache`)
        await dynamicPage.getByRole("heading", { name: "Dynamic BFCache fixture", exact: true }).waitFor()
        await dynamicPage.bringToFront()

        const tabsBefore = await uiRequest<{ tabs: Array<{ tabId: number; origin: string; title: string }> }>("tabs.list", {})
        const dynamicTab = tabsBefore.tabs.find((tab) => tab.origin === dynamicFixtureOrigin)
        assert(dynamicTab, "Expected dynamically allowed origin tab in tabs.list")

        // Stage 1: Confirm the dynamic origin mounted its isolated hook without auto-connecting on initial load.
        let initialMountId: string | undefined
        if (expectConnectProbe) {
          await until(async () => {
            const snapshot = await readConnectProbe(dynamicTab.tabId)
            return Boolean(snapshot?.probe?.mountId && snapshot.hookPresent && snapshot.sameHookInstance)
          }, "Isolated-world content script mount on dynamic origin")
          const mountedProbe = await readConnectProbe(dynamicTab.tabId)
          assert(mountedProbe?.probe, "Expected isolated-world connect probe on dynamic origin")
          assert.equal(mountedProbe.probe.mountCount, 1, "Expected single isolated-world mount on initial load")
          assert.equal(mountedProbe.hookPresent, true, "Expected __browserClientPageAgent bootstrap hook")
          assert.equal(mountedProbe.sameHookInstance, true, "Expected initial mounted hook reference identity")
          assert.equal(
            mountedProbe.probe.connectCount,
            0,
            "Dynamic origin must NOT auto-connect on initial page load before preparePage()",
          )
          assert.equal(mountedProbe.probe.activeConnections, 0)
          initialMountId = mountedProbe.probe.mountId
        }

        // Stage 2: First bridge request triggers on-demand preparePage() -> connectCount becomes 1.
        const initialRead = await uiRequest<{ title: string; url: string; selection: string }>("page.read", {
          tabId: dynamicTab.tabId,
        })
        assert.equal(initialRead.title, "Dynamic BFCache fixture")
        assert.equal(initialRead.url, `${dynamicFixtureOrigin}/bfcache`)

        if (expectConnectProbe) {
          const afterInitialRead = await readConnectProbe(dynamicTab.tabId)
          assert.equal(afterInitialRead?.probe?.mountId, initialMountId)
          assert.equal(afterInitialRead?.probe?.mountCount, 1, "Initial preparePage() must not remount content agent")
          assert.equal(afterInitialRead?.sameHookInstance, true)
          assert.equal(afterInitialRead?.probe?.connectCount, 1, "First page.read must open exactly 1 Port on demand")
          assert.equal(afterInitialRead?.probe?.activeConnections, 1)
        }

        // Stage 3: Navigate away so pagehide(persisted=true) suspends the Port cleanly, then restore from genuine BFCache.
        await dynamicPage.goto(`${dynamicFixtureOrigin}/bfcache-away`)
        await dynamicPage.getByRole("heading", { name: "Dynamic BFCache away", exact: true }).waitFor()
        await dynamicPage.goBack({ waitUntil: "commit" })
        await dynamicPage.getByRole("heading", { name: "Dynamic BFCache fixture", exact: true }).waitFor()

        const transitions = await dynamicPage.evaluate(() => window.__bfcacheTransitions ?? [])
        const persistedHideIndex = transitions.findIndex(
          (entry) => entry.type === "pagehide" && entry.persisted && entry.isTrusted,
        )
        const persistedShowIndex = transitions.findIndex(
          (entry, index) => index > persistedHideIndex && entry.type === "pageshow" && entry.persisted && entry.isTrusted,
        )
        assert(
          persistedHideIndex >= 0 && persistedShowIndex > persistedHideIndex,
          `Expected trusted Chromium BFCache pagehide(persisted=true) -> pageshow(persisted=true) sequence, observed: ${JSON.stringify(transitions)}`,
        )

        // Before ANY post-BFCache bridge call, verify the original mounted hook object survived by strict reference
        // identity, mountCount stayed 1, the old Port was suspended, and pageshow(persisted=true) did NOT auto-reconnect.
        if (expectConnectProbe) {
          const afterBfcacheBeforeRead = await readConnectProbe(dynamicTab.tabId)
          assert.equal(
            afterBfcacheBeforeRead?.probe?.mountId,
            initialMountId,
            "BFCache restoration must preserve the original isolated-world bootstrap instance",
          )
          assert.equal(afterBfcacheBeforeRead?.probe?.mountCount, 1, "BFCache restoration must not remount the content script")
          assert.equal(
            afterBfcacheBeforeRead?.hookPresent,
            true,
            "BFCache restoration must retain the __browserClientPageAgent reconnect hook",
          )
          assert.equal(
            afterBfcacheBeforeRead?.sameHookInstance,
            true,
            "BFCache restoration must retain the exact original mounted hook object reference",
          )
          assert.equal(
            afterBfcacheBeforeRead?.probe?.connectCount,
            1,
            "Dynamic origin must NOT auto-reconnect on BFCache pageshow(persisted=true) before preparePage()",
          )
          assert(
            (afterBfcacheBeforeRead?.probe?.disconnectCount ?? 0) >= 1,
            "Expected persisted pagehide to suspend the prior Port cleanly",
          )
          assert.equal(
            afterBfcacheBeforeRead?.probe?.activeConnections,
            0,
            "Dynamic origin must stay dormant (0 active connections) until preparePage() wakes it",
          )
        }

        // Stage 4: Without reloading, the first post-BFCache operation on the dynamic origin recovers on demand via preparePage().
        const restoredRead = await uiRequest<{ title: string; url: string; selection: string }>("page.read", {
          tabId: dynamicTab.tabId,
        })
        assert.equal(restoredRead.title, "Dynamic BFCache fixture")
        assert.equal(restoredRead.url, `${dynamicFixtureOrigin}/bfcache`)

        if (expectConnectProbe) {
          const afterRestoredRead = await readConnectProbe(dynamicTab.tabId)
          assert.equal(afterRestoredRead?.probe?.mountId, initialMountId)
          assert.equal(afterRestoredRead?.probe?.mountCount, 1, "Post-BFCache preparePage() must reuse existing mount")
          assert.equal(
            afterRestoredRead?.sameHookInstance,
            true,
            "Post-BFCache preparePage() must invoke the preserved original mounted hook instance",
          )
          assert.equal(
            afterRestoredRead?.probe?.connectCount,
            2,
            "Post-BFCache page.read must reconnect on demand via preparePage() (connectCount=2)",
          )
          assert.equal(afterRestoredRead?.probe?.activeConnections, 1)
        }

        // Stage 5: A subsequent page.observe reuses the recovered Port without opening an extra connection.
        const restoredObs = await uiRequest<{
          page: { title: string; url: string }
          snapshot?: { elements: Array<{ role: string; name: string }> }
        }>("page.observe", {
          tabId: dynamicTab.tabId,
          includeScreenshot: false,
          includeSnapshot: true,
        })
        assert.equal(restoredObs.page.title, "Dynamic BFCache fixture")
        assert(
          restoredObs.snapshot?.elements.some((el) => el.role === "button" && el.name === "Ping dynamic page"),
          "Expected interactive snapshot on BFCache-restored dynamic origin",
        )

        if (expectConnectProbe) {
          const afterRestoredObserve = await readConnectProbe(dynamicTab.tabId)
          assert.equal(afterRestoredObserve?.probe?.mountId, initialMountId)
          assert.equal(afterRestoredObserve?.probe?.mountCount, 1)
          assert.equal(afterRestoredObserve?.sameHookInstance, true)
          assert.equal(
            afterRestoredObserve?.probe?.connectCount,
            2,
            "Subsequent post-BFCache page.observe must reuse the recovered Port without reconnecting",
          )
          assert.equal(afterRestoredObserve?.probe?.activeConnections, 1)
        }

        // Stage 6: Revoke dynamic origin and verify removal from sites.list, tabs.list, and FORBIDDEN on tabs.focus.
        const revokeResult = await uiRequest<{ origin: string; removed: boolean }>("sites.revoke", {
          origin: dynamicFixtureOrigin,
        })
        assert.equal(revokeResult.origin, dynamicFixtureOrigin)
        assert.equal(revokeResult.removed, true)
        needsDynamicCleanup = false

        const sitesAfter = await uiRequest<{ staticOrigins: string[]; dynamicOrigins: string[] }>("sites.list", {})
        assert.equal(
          sitesAfter.dynamicOrigins.includes(dynamicFixtureOrigin),
          false,
          "Revoked dynamic origin must be removed from sites.list",
        )
        const tabsAfter = await uiRequest<{ tabs: Array<{ tabId: number; origin: string }> }>("tabs.list", {})
        assert.equal(
          tabsAfter.tabs.some((tab) => tab.origin === dynamicFixtureOrigin),
          false,
          "Revoked dynamic origin must no longer appear in tabs.list",
        )
        const focusAfterRevokeCode = await uiRequestErrorCode("tabs.focus", { tabId: dynamicTab.tabId })
        assert.equal(focusAfterRevokeCode, "FORBIDDEN", "Focusing a tab on a revoked dynamic origin must fail with FORBIDDEN")

        passed?.(
          expectConnectProbe
            ? "Dynamic-origin BFCache pageshow(persisted=true) and on-demand preparePage() recovery passed with isolated-world probe verification"
            : "Dynamic-origin BFCache pageshow(persisted=true) recovery passed",
        )
      } catch (caught) {
        hasPrimaryError = true
        primaryError = caught
      } finally {
        if (needsDynamicCleanup) {
          try {
            const sitesNow = await uiRequest<{ dynamicOrigins: string[] }>("sites.list", {})
            if (sitesNow.dynamicOrigins.includes(dynamicFixtureOrigin)) {
              await uiRequest("sites.revoke", { origin: dynamicFixtureOrigin })
            }
          } catch (caught) {
            cleanupErrors.push(caught)
          }
        }
        try {
          await dynamicPage.close()
        } catch (caught) {
          cleanupErrors.push(caught)
        }
      }
      if (hasPrimaryError && cleanupErrors.length > 0) {
        throw new AggregateError([primaryError, ...cleanupErrors], "Dynamic BFCache verification and cleanup both failed")
      }
      if (hasPrimaryError) throw primaryError
      if (cleanupErrors.length === 1) throw cleanupErrors[0]
      if (cleanupErrors.length > 1) {
        throw new AggregateError(cleanupErrors, "Multiple dynamic BFCache cleanup errors occurred")
      }
    }
  } catch (caught) {
    hasOuterPrimaryError = true
    outerPrimaryError = caught
  } finally {
    try {
      await site.close()
    } catch (caught) {
      outerCleanupErrors.push(caught)
    }
    try {
      await panel.close()
    } catch (caught) {
      outerCleanupErrors.push(caught)
    }
    try {
      await options.evaluate(async (name) => {
        if (typeof name === "string") await chrome.storage.local.set({ workspaceName: name })
        else await chrome.storage.local.remove("workspaceName")
      }, originalName)
    } catch (caught) {
      outerCleanupErrors.push(caught)
    }
  }
  if (hasOuterPrimaryError && outerCleanupErrors.length > 0) {
    throw new AggregateError(
      [outerPrimaryError, ...outerCleanupErrors],
      "Extension bridge verification and cleanup both failed",
    )
  }
  if (hasOuterPrimaryError) throw outerPrimaryError
  if (outerCleanupErrors.length === 1) throw outerCleanupErrors[0]
  if (outerCleanupErrors.length > 1) {
    throw new AggregateError(outerCleanupErrors, "Multiple extension bridge cleanup errors occurred")
  }
}
