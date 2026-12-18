import { crx } from "@crxjs/vite-plugin"
import manifest from "./manifest.config.ts"
import tailwindcss from "@tailwindcss/vite"
import { fileURLToPath, URL } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { applicationSettings, identityPlugin } from "../../scripts/lib/app-runtime.mts"

// https://vite.dev/config/
const application = applicationSettings(import.meta.url)
const port = application.port

export default defineConfig(({ command, mode }) => ({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { host: "127.0.0.1", port, strictPort: true, ws: { clientPort: port } },
  build: { outDir: command === "serve" ? "dist-dev" : "dist" },
  plugins: [
    identityPlugin(application),
    {
      name: "browser-client:theme-bootstrap",
      apply: "serve",
      enforce: "pre",
      resolveId(id) {
        if (id === "/theme-init.js") {
          return fileURLToPath(new URL("../../packages/ui/src/lib/theme-init.js", import.meta.url))
        }
      },
    },
    {
      name: "browser-client:crx-worker-url",
      apply: "serve",
      transform(code, id) {
        if (id.split("?")[0] !== "/@crx/client-worker") return
        // Chromium 160+ enforces the WHATWG URL rule that mutating url.protocol
        // from chrome-extension: to http:/https: is a no-op.
        const rewritten = code.replace(
          /const url = new URL\(req\.url\);\s*const requestHeaders = new Headers\(req\.headers\);\s*url\.protocol = ("https?"|'https?') \+ ":";\s*url\.host = "localhost";\s*url\.port = ("[^"]+"|'[^']+');/,
          "const parsedUrl = new URL(req.url);\n  const url = new URL(`${parsedUrl.pathname}${parsedUrl.search}`, `${$1}://localhost:${$2}`);\n  const requestHeaders = new Headers(req.headers);",
        )
        return rewritten === code ? undefined : { code: rewritten, map: null }
      },
    },
    react(),
    tailwindcss(),
    ...(mode === "preview-ui" ? [] : [crx({ manifest })]),
  ],
}))
