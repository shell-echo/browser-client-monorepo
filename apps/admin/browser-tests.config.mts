import type { BrowserConfig } from "../../scripts/lib/contracts.mts"
import { verifyClientPage } from "../../scripts/fixtures/starters/client-page.mts"
import { verifyAdminTemplates } from "../../scripts/fixtures/starters/admin.mts"
import { join } from "node:path"

export default {
  path: "/",
  accessibilityPaths: ["/login", "/dashboard", "/missing-page"],
  async verify({ page, runDir, passed }) {
    await verifyClientPage(page, "Overview")
    await page.screenshot({ path: join(runDir, "admin-desktop.png"), fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await verifyClientPage(page, "Overview")
    await page.screenshot({ path: join(runDir, "admin-mobile.png"), fullPage: true })
    passed("Admin production page, GitHub link, shared styles and desktop / mobile centering passed")
  },
  verifyRoutes: verifyAdminTemplates,
} satisfies BrowserConfig["admin"]
