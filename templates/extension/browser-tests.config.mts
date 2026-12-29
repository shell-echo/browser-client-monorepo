import type { BrowserConfig } from "../../scripts/lib/contracts.mts"
import assert from "node:assert/strict"
import { verifyEditorBridge } from "../../scripts/fixtures/starters/editor.mts"
import { verifyExtensionBridge } from "../../scripts/fixtures/starters/extension-bridge.mts"
import {
  verifyExtensionPage,
  verifyExtensionSettings,
  verifyExtensionPreview,
} from "../../scripts/fixtures/starters/extension.mts"

export default {
  verifyPage: verifyExtensionPage,
  editorFixture: true,
  communicationOrigin: "http://127.0.0.1:3000",
  async verifyConnections(context) {
    await verifyExtensionBridge(context)
    await verifyEditorBridge(context.context, context.options, context.fixtureOrigin, context.until)
  },
  verifyInteractions: verifyExtensionSettings,
  verifyPreview: verifyExtensionPreview,
  async verifyBackground({ page, until }) {
    await until(
      async () => (await page.evaluate(() => chrome.storage.local.get("workspaceName"))).workspaceName === "Browser Client",
      "Background storage initialization",
    )
  },
  hmr: {
    file: "src/pages/options.tsx",
    update(source) {
      assert(source.includes(">Settings</h1>"), "Update the instance HMR assertion for the customized application")
      return source.replace(">Settings</h1>", ">Settings · HMR</h1>")
    },
    async verify({ page }) {
      await page.getByRole("heading", { name: "Settings · HMR", level: 1, exact: true }).waitFor()
    },
  },
} satisfies BrowserConfig["extension"]
