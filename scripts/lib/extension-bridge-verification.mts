import assert from "node:assert/strict"
import type { BrowserContext, Page } from "playwright"
import type { Until } from "./contracts.mts"

export async function verifyExtensionBridge({
  context,
  popup,
  options,
  until,
  fixtureOrigin,
}: {
  context: BrowserContext
  popup: Page
  options: Page
  until: Until
  fixtureOrigin: string
}) {
  const extensionId = new URL(options.url()).hostname
  const site = await context.newPage()
  const panel = await context.newPage()
  const originalName: unknown = await options.evaluate(
    async () => (await chrome.storage.local.get("workspaceName")).workspaceName,
  )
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
  } finally {
    await site.close()
    await panel.close()
    await options.evaluate(async (name) => {
      if (typeof name === "string") await chrome.storage.local.set({ workspaceName: name })
      else await chrome.storage.local.remove("workspaceName")
    }, originalName)
  }
}
