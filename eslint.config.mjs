import nodeConfig from "@browser-client/eslint-config/node"

export default [
  ...nodeConfig,
  { ignores: ["apps/**", "packages/ui/**"] },
  {
    // These names run inside Playwright page.evaluate callbacks.
    files: [
      "scripts/test-extension.mts",
      "scripts/test-web-admin.mts",
      "scripts/test-extension-instance.mts",
      "scripts/test-page.mts",
      "scripts/record-browser-agent-demo.mts",
      "scripts/lib/theme-verification.mts",
      "scripts/fixtures/starters/client-page.mts",
      "scripts/fixtures/starters/admin.mts",
      "scripts/fixtures/starters/web.mts",
      "scripts/fixtures/starters/extension.mts",
      "scripts/fixtures/starters/extension-bridge.mts",
      "scripts/fixtures/starters/editor.mts",
      "scripts/lib/accessibility.mts",
      "browser-tests.config.mts",
    ],
    rules: { "no-restricted-globals": "off" },
    languageOptions: {
      globals: { chrome: "readonly", window: "readonly", document: "readonly", getComputedStyle: "readonly" },
    },
  },
  {
    files: ["scripts/fixtures/browser-agent-demo.js", "scripts/fixtures/browser-agent-console.js"],
    rules: { "no-restricted-globals": "off" },
    languageOptions: { globals: { window: "readonly", document: "readonly" } },
  },
]
