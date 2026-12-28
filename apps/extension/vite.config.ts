import { crx } from "@crxjs/vite-plugin"
import manifest from "./manifest.config.ts"
import tailwindcss from "@tailwindcss/vite"
import { fileURLToPath, URL } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { applicationSettings, crxWorkerUrlPlugin, identityPlugin } from "../../scripts/lib/app-runtime.mts"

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
    crxWorkerUrlPlugin(),
    react(),
    tailwindcss(),
    ...(mode === "preview-ui" ? [] : [crx({ manifest })]),
  ],
}))
