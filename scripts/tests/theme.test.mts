import assert from "node:assert/strict"
import { readApplications } from "../lib/apps.mts"
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"
import { execFileSync } from "node:child_process"
import {
  applyTheme,
  normalizeTheme,
  readTheme,
  THEME_APPLY_SCRIPT,
  THEME_STORAGE_KEY,
  THEME_STORAGE_SCRIPT,
  themeStorageKey,
} from "../../packages/ui/src/lib/theme.ts"
import { preserveApp } from "../lib/workspace.mts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const bootstrap = await readFile(join(root, "packages/ui/src/lib/theme-init.js"), "utf8")

test("Next theme storage is normalized before hydration without changing valid preferences", () => {
  for (const saved of [null, "light", "dark", "system", "sepia", "invalid theme", ""]) {
    let value = saved
    runInNewContext(THEME_STORAGE_SCRIPT, {
      window: {
        localStorage: {
          getItem(key: string) {
            assert.equal(key, THEME_STORAGE_KEY)
            return value
          },
          setItem(key: string, next: string) {
            assert.equal(key, THEME_STORAGE_KEY)
            value = next
          },
          removeItem(key: string) {
            assert.equal(key, THEME_STORAGE_KEY)
            value = null
          },
        },
      },
    })
    assert.equal(value, saved === null || ["light", "dark", "system"].includes(saved) ? saved : null)
  }
  for (const method of ["getItem", "removeItem"]) {
    assert.doesNotThrow(() =>
      runInNewContext(THEME_STORAGE_SCRIPT, {
        window: {
          localStorage: {
            getItem() {
              if (method === "getItem") throw Error("blocked")
              return "sepia"
            },
            removeItem() {
              throw Error("read-only")
            },
          },
        },
      }),
    )
  }
})

test("Next theme recovery discards only invalid preferences when storage writes exceed quota", () => {
  for (const saved of ["light", "dark", "system", "sepia", "invalid theme", ""]) {
    const values = new Map([
      [THEME_STORAGE_KEY, saved],
      ["business-draft", "keep me"],
    ])
    let writes = 0
    runInNewContext(THEME_STORAGE_SCRIPT, {
      window: {
        localStorage: {
          getItem: (key: string) => values.get(key) ?? null,
          setItem() {
            writes++
            throw new DOMException("Storage quota exceeded", "QuotaExceededError")
          },
          removeItem: (key: string) => values.delete(key),
        },
      },
    })
    assert.equal(values.get(THEME_STORAGE_KEY) ?? null, ["light", "dark", "system"].includes(saved) ? saved : null)
    assert.equal(values.get("business-draft"), "keep me")
    assert.equal(writes, 0, "Recovering a theme must not allocate storage")
  }
})

test("the shared design system resolves to official shadcn preset b0 without fallbacks", async () => {
  const cli = join(root, "node_modules/shadcn/dist/index.js")
  const preset = JSON.parse(
    execFileSync(process.execPath, [cli, "preset", "resolve", "--json", "--cwd", join(root, "packages/ui")], {
      encoding: "utf8",
      timeout: 30_000,
    }),
  )
  assert.equal(preset.code, "b0")
  assert.deepEqual(preset.fallbacks, [])
  const ui = JSON.parse(await readFile(join(root, "packages/ui/components.json"), "utf8"))
  for (const { id: app } of await readApplications(root)) {
    const config = JSON.parse(await readFile(join(root, "apps", app, "components.json"), "utf8"))
    for (const key of ["style", "iconLibrary", "menuColor", "menuAccent", "rtl"])
      assert.equal(config[key], ui[key], `${app}/${key}`)
    assert.equal(config.tailwind.baseColor, ui.tailwind.baseColor)
    assert.equal(config.tailwind.css, "../../packages/ui/src/styles/globals.css")
  }
})

test("the early CSP-safe bootstrap honors saved themes, system preference and unavailable storage", () => {
  for (const [saved, dark, expected] of [
    ["light", true, "light"],
    ["dark", false, "dark"],
    ["system", true, "dark"],
    [null, false, "light"],
    ["invalid", true, "dark"],
    ["blocked", true, "dark"],
  ]) {
    const classes = new Set(["light", "dark", "unrelated"])
    runInNewContext(bootstrap, {
      window: {
        localStorage: {
          getItem: (key: string) => {
            assert.equal(key, THEME_STORAGE_KEY)
            if (saved === "blocked") throw Error("blocked")
            return saved
          },
        },
        matchMedia: (query: string) => {
          assert.equal(query, "(prefers-color-scheme: dark)")
          return { matches: dark }
        },
      },
      document: {
        documentElement: {
          classList: {
            remove: (...values: string[]) => values.forEach((value) => classes.delete(value)),
            add: (value: string) => classes.add(value),
          },
        },
      },
    })
    assert.deepEqual([...classes].sort(), [expected, "unrelated"].sort(), `${saved}/${dark}`)
  }
  for (const value of [undefined, null, "sepia", {}, 123, "system"]) assert.equal(normalizeTheme(value), "system")
  assert.equal(normalizeTheme("light"), "light")
  assert.equal(normalizeTheme("dark"), "dark")
})

test("Vite pages use identical external bootstrap assets ahead of the React entry", async () => {
  const applications = (await readApplications(root)).filter((app) => app.type !== "web")
  const destinations = [
    ...applications,
    ...(["admin", "extension"] as const).map((type) => ({ path: `templates/${type}`, type })),
  ]
  for (const { path, type } of destinations) {
    assert.equal(
      await readFile(join(root, path, "public/theme-init.js"), "utf8"),
      bootstrap,
      "Run pnpm theme:sync after editing the shared bootstrap",
    )
    for (const page of type === "extension" ? ["index.html", "options.html"] : ["index.html"]) {
      const html = await readFile(join(root, path, page), "utf8")
      assert(html.indexOf('<script src="/theme-init.js">') < html.indexOf('<script type="module"'))
      assert(html.includes('<script src="/theme-init.js"></script>'))
    }
  }
})

test("reinit retains theme wrappers, HTML bootstrap and public assets while refreshing framework configs", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "browser-client-theme-"))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const previous = join(temporary, "previous"),
    stage = join(temporary, "candidate")
  for (const dir of ["src", "public"]) {
    await mkdir(join(previous, dir), { recursive: true })
    await mkdir(join(stage, dir), { recursive: true })
  }
  const files = {
    "src/main.tsx": "<ThemeProvider><App /></ThemeProvider>\n",
    "public/theme-init.js": bootstrap,
    "index.html": '<script src="/theme-init.js"></script>',
    "options.html": '<script src="/theme-init.js"></script>',
  }
  for (const [file, contents] of Object.entries(files)) await writeFile(join(previous, file), contents)
  await writeFile(join(previous, "vite.config.ts"), "old")
  await writeFile(join(stage, "vite.config.ts"), "new official config")
  await preserveApp(previous, stage)
  for (const [file, contents] of Object.entries(files)) assert.equal(await readFile(join(stage, file), "utf8"), contents)
  assert.equal(await readFile(join(stage, "vite.config.ts"), "utf8"), "new official config")
})

test("bootstrap isolates new instances and migrates original preferences without losing quota-failed reads", () => {
  for (const [legacy, quota, expected] of [
    [false, false, "light"],
    [true, false, "dark"],
    [true, true, "dark"],
  ] as const) {
    const values = new Map([[THEME_STORAGE_KEY, "dark"]])
    const classes = new Set<string>()
    runInNewContext(bootstrap, {
      window: {
        localStorage: {
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => {
            if (quota) throw Error("quota")
            values.set(key, value)
          },
          removeItem: (key: string) => values.delete(key),
        },
        matchMedia: () => ({ matches: false }),
      },
      document: {
        documentElement: {
          dataset: { appNamespace: "second", appLegacy: String(legacy) },
          classList: {
            remove: (...items: string[]) => items.forEach((item) => classes.delete(item)),
            add: (item: string) => classes.add(item),
          },
        },
      },
    })
    assert(classes.has(expected))
    assert.equal(values.get(`${THEME_STORAGE_KEY}:second`), legacy && !quota ? "dark" : undefined)
    if (!legacy || quota) assert.equal(values.get(THEME_STORAGE_KEY), "dark")
  }
})

test("all three theme entrypoints agree across storage, legacy migration, quota, and blocked-storage vectors (U-04)", (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else Reflect.deleteProperty(globalThis, "window")
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
    else Reflect.deleteProperty(globalThis, "document")
  })

  type Vector = {
    label: string
    namespace: string | undefined
    legacy: boolean
    namespacedValue: string | null
    legacyValue: string | null
    systemDark: boolean
    quota: boolean
    blocked: boolean
    failLegacyRemove?: boolean
    expectedClass: "light" | "dark"
    expectedMigrated?: { target?: string | null; legacy?: string | null }
  }
  const vectors: Vector[] = [
    {
      label: "default-light",
      namespace: "app-a",
      legacy: false,
      namespacedValue: "light",
      legacyValue: "dark",
      systemDark: true,
      quota: false,
      blocked: false,
      expectedClass: "light",
    },
    {
      label: "default-dark",
      namespace: "app-a",
      legacy: false,
      namespacedValue: "dark",
      legacyValue: "light",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "dark",
    },
    {
      label: "system-follows-dark",
      namespace: "app-a",
      legacy: false,
      namespacedValue: "system",
      legacyValue: "light",
      systemDark: true,
      quota: false,
      blocked: false,
      expectedClass: "dark",
    },
    {
      label: "invalid-falls-back-to-system",
      namespace: "app-a",
      legacy: false,
      namespacedValue: "sepia",
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "light",
    },
    {
      label: "empty-falls-back-to-system",
      namespace: "app-a",
      legacy: false,
      namespacedValue: "",
      legacyValue: "dark",
      systemDark: true,
      quota: false,
      blocked: false,
      expectedClass: "dark",
    },
    {
      label: "new-instance-ignores-legacy",
      namespace: "app-b",
      legacy: false,
      namespacedValue: null,
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "light",
    },
    {
      label: "legacy-migrates-dark",
      namespace: "app-b",
      legacy: true,
      namespacedValue: null,
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "dark",
    },
    {
      label: "legacy-quota-preserves-read",
      namespace: "app-b",
      legacy: true,
      namespacedValue: null,
      legacyValue: "dark",
      systemDark: false,
      quota: true,
      blocked: false,
      expectedClass: "dark",
    },
    {
      label: "legacy-invalid-falls-back",
      namespace: "app-b",
      legacy: true,
      namespacedValue: null,
      legacyValue: "invalid",
      systemDark: true,
      quota: false,
      blocked: false,
      expectedClass: "dark",
    },
    {
      label: "blank-namespace-reads-global",
      namespace: "   ",
      legacy: false,
      namespacedValue: null,
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "dark",
    },
    {
      label: "missing-namespace-reads-global",
      namespace: undefined,
      legacy: false,
      namespacedValue: null,
      legacyValue: "light",
      systemDark: true,
      quota: false,
      blocked: false,
      expectedClass: "light",
    },
    {
      label: "blocked-storage-falls-back",
      namespace: "app-a",
      legacy: true,
      namespacedValue: "light",
      legacyValue: "light",
      systemDark: true,
      quota: false,
      blocked: true,
      expectedClass: "dark",
    },
    {
      label: "legacy-invalid-namespaced-falls-back-to-valid-legacy",
      namespace: "app-b",
      legacy: true,
      namespacedValue: "sepia",
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "dark",
      expectedMigrated: { target: "dark", legacy: null },
    },
    {
      label: "legacy-empty-namespaced-falls-back-to-valid-legacy",
      namespace: "app-b",
      legacy: true,
      namespacedValue: "",
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "dark",
      expectedMigrated: { target: "dark", legacy: null },
    },
    {
      label: "legacy-invalid-namespaced-under-quota-preserves-legacy",
      namespace: "app-b",
      legacy: true,
      namespacedValue: "sepia",
      legacyValue: "dark",
      systemDark: false,
      quota: true,
      blocked: false,
      expectedClass: "dark",
      expectedMigrated: { target: null, legacy: "dark" },
    },
    {
      label: "non-legacy-invalid-namespaced-cleaned-without-touching-legacy",
      namespace: "app-b",
      legacy: false,
      namespacedValue: "sepia",
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "light",
      expectedMigrated: { target: null, legacy: "dark" },
    },
    {
      label: "legacy-valid-system-wins-over-legacy-dark",
      namespace: "app-b",
      legacy: true,
      namespacedValue: "system",
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "light",
      expectedMigrated: { target: "system", legacy: "dark" },
    },
    {
      label: "padded-namespace-trims-consistently",
      namespace: "  app-pad  ",
      legacy: false,
      namespacedValue: "dark",
      legacyValue: "light",
      systemDark: false,
      quota: false,
      blocked: false,
      expectedClass: "dark",
      expectedMigrated: { target: "dark", legacy: "light" },
    },
    {
      label: "legacy-invalid-namespaced-preserves-written-target-when-legacy-remove-fails",
      namespace: "web",
      legacy: true,
      namespacedValue: "broken",
      legacyValue: "dark",
      systemDark: false,
      quota: false,
      blocked: false,
      failLegacyRemove: true,
      expectedClass: "dark",
      expectedMigrated: { target: "dark", legacy: "dark" },
    },
  ]

  function makeEnv(v: Vector) {
    const store = new Map<string, string>()
    const trimmedNs = v.namespace?.trim()
    if (trimmedNs && v.namespacedValue !== null) store.set(`${THEME_STORAGE_KEY}:${trimmedNs}`, v.namespacedValue)
    if (v.legacyValue !== null) store.set(THEME_STORAGE_KEY, v.legacyValue)
    const classes = new Set<string>(["light", "dark", "keep"])
    const localStorage = {
      getItem: (key: string) => {
        if (v.blocked) throw new Error("blocked")
        return store.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        if (v.blocked || v.quota) throw new Error("quota")
        store.set(key, value)
      },
      removeItem: (key: string) => {
        if (v.blocked || (v.failLegacyRemove && key === THEME_STORAGE_KEY)) throw new Error("blocked")
        store.delete(key)
      },
    }
    const dataset: Record<string, string> = { appLegacy: String(v.legacy) }
    if (v.namespace !== undefined) dataset.appNamespace = v.namespace
    const documentElement = {
      dataset,
      classList: {
        remove: (...items: string[]) => items.forEach((item) => classes.delete(item)),
        add: (item: string) => classes.add(item),
      },
    }
    const matchMedia = () => ({ matches: v.systemDark })
    return { store, classes, localStorage, documentElement, matchMedia }
  }

  for (const vector of vectors) {
    // Path 1: Next.js inline storage + apply scripts
    const nextEnv = makeEnv(vector)
    runInNewContext(THEME_STORAGE_SCRIPT, {
      window: { localStorage: nextEnv.localStorage },
      document: { documentElement: nextEnv.documentElement },
    })
    runInNewContext(THEME_APPLY_SCRIPT, {
      localStorage: nextEnv.localStorage,
      matchMedia: nextEnv.matchMedia,
      document: { documentElement: nextEnv.documentElement },
    })

    // Path 2: Vite/MV3 external theme-init.js bootstrap
    const viteEnv = makeEnv(vector)
    runInNewContext(bootstrap, {
      window: { localStorage: viteEnv.localStorage, matchMedia: viteEnv.matchMedia },
      document: { documentElement: viteEnv.documentElement },
    })

    // Path 3: React runtime readTheme() + applyTheme()
    const runtimeEnv = makeEnv(vector)
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage: runtimeEnv.localStorage, matchMedia: runtimeEnv.matchMedia },
    })
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { documentElement: runtimeEnv.documentElement },
    })
    applyTheme(readTheme(), vector.systemDark)

    const resolved = (classes: Set<string>) => {
      assert(classes.has("keep"), `${vector.label}: unrelated class must be preserved`)
      assert.notEqual(classes.has("light"), classes.has("dark"), `${vector.label}: exactly one theme class`)
      return classes.has("dark") ? "dark" : "light"
    }
    assert.equal(resolved(nextEnv.classes), vector.expectedClass, `${vector.label} (Next inline scripts)`)
    assert.equal(resolved(viteEnv.classes), vector.expectedClass, `${vector.label} (theme-init.js)`)
    assert.equal(resolved(runtimeEnv.classes), vector.expectedClass, `${vector.label} (readTheme + applyTheme)`)
    if (vector.expectedMigrated) {
      const targetKey = `${THEME_STORAGE_KEY}:${vector.namespace!.trim()}`
      if (vector.expectedMigrated.target !== undefined) {
        assert.equal(
          nextEnv.store.get(targetKey) ?? null,
          vector.expectedMigrated.target,
          `${vector.label} (Next target storage)`,
        )
        assert.equal(
          viteEnv.store.get(targetKey) ?? null,
          vector.expectedMigrated.target,
          `${vector.label} (Vite target storage)`,
        )
      }
      if (vector.expectedMigrated.legacy !== undefined) {
        assert.equal(
          nextEnv.store.get(THEME_STORAGE_KEY) ?? null,
          vector.expectedMigrated.legacy,
          `${vector.label} (Next legacy storage)`,
        )
        assert.equal(
          viteEnv.store.get(THEME_STORAGE_KEY) ?? null,
          vector.expectedMigrated.legacy,
          `${vector.label} (Vite legacy storage)`,
        )
      }
    }
  }
})

test("themeStorageKey emits a once-only dev warning on localhost when data-app-namespace is missing (U-02)", (t) => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location")
  const originalWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  t.after(() => {
    console.warn = originalWarn
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
    else Reflect.deleteProperty(globalThis, "document")
    if (previousLocation) Object.defineProperty(globalThis, "location", previousLocation)
    else Reflect.deleteProperty(globalThis, "location")
  })

  // Silent on non-localhost even when namespace is absent.
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: "app.example.com" } })
  Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement: { dataset: {} } } })
  assert.equal(themeStorageKey(), THEME_STORAGE_KEY)
  assert.equal(warnings.length, 0)

  // Silent on localhost when data-app-namespace is configured.
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: "localhost" } })
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { documentElement: { dataset: { appNamespace: "web" } } },
  })
  assert.equal(themeStorageKey(), `${THEME_STORAGE_KEY}:web`)
  assert.equal(warnings.length, 0)

  // Warns once on localhost when data-app-namespace is missing or blank.
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { documentElement: { dataset: { appNamespace: "   " } } },
  })
  assert.equal(themeStorageKey(), THEME_STORAGE_KEY)
  assert.equal(themeStorageKey(), THEME_STORAGE_KEY)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /data-app-namespace/)
})

test("shared UI package remains free of repository branding defaults and starter pages (B-02)", async () => {
  const { readdir, stat } = await import("node:fs/promises")
  const uiSrc = join(root, "packages/ui/src")
  async function walk(dir: string): Promise<string[]> {
    const out: string[] = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await walk(full)))
      else out.push(full)
    }
    return out
  }
  const files = await walk(uiSrc)
  assert(files.length > 0)
  for (const file of files) {
    const text = await readFile(file, "utf8")
    assert.equal(/shell-echo|browser-client-monorepo/i.test(text), false, `Unexpected repository branding in ${file}`)
  }
  await assert.rejects(stat(join(uiSrc, "components/client-page.tsx")), { code: "ENOENT" })
  const repoLinkSource = await readFile(join(uiSrc, "components/repository-link.tsx"), "utf8")
  assert.match(repoLinkSource, /\bhref:\s*string\b/)
  assert.equal(repoLinkSource.includes("export const repositoryUrl"), false)
})
