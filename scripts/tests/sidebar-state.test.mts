import assert from "node:assert/strict"
import { test } from "node:test"
import { readSidebarState, sidebarCookieName, writeSidebarState } from "../../packages/ui/src/lib/sidebar-state.ts"

function cookieDocument(t: import("node:test").TestContext, descriptor: PropertyDescriptor) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document")
  Object.defineProperty(globalThis, "document", { configurable: true, value: Object.defineProperty({}, "cookie", descriptor) })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous)
    else Reflect.deleteProperty(globalThis, "document")
  })
}

test("sidebar preferences restore both states and reject unrelated or invalid cookie values", (t) => {
  let cookie = ""
  cookieDocument(t, { get: () => cookie })
  for (const [value, expected] of [
    ["other=keep; sidebar_state=false; another=value", false],
    ["sidebar_state=true", true],
    ["other_sidebar_state=false", true],
    ["sidebar_state=invalid", true],
    ["sidebar_state=", true],
    ["", true],
  ] as const) {
    cookie = value
    assert.equal(readSidebarState(), expected, value)
  }
  for (const value of ["", "sidebar_state=invalid"]) {
    cookie = value
    assert.equal(readSidebarState(false), false, "Invalid preferences must respect the caller's default")
  }
})

test("sidebar writes persist both states with a root path and a bounded lifetime", (t) => {
  const writes: string[] = []
  cookieDocument(t, { set: (value: string) => writes.push(value) })
  for (const value of [false, true]) writeSidebarState(value)
  assert.equal(writes.length, 2)
  for (const [index, value] of [false, true].entries()) {
    assert(writes[index].startsWith(`sidebar_state=${value};`))
    assert.match(writes[index], /; path=\/;/)
    assert.match(writes[index], /; max-age=604800;/)
    assert.match(writes[index], /; SameSite=Lax$/)
  }
})

test("unavailable cookies and non-browser execution retain safe sidebar defaults", (t) => {
  assert.equal(readSidebarState(), true)
  assert.equal(readSidebarState(false), false)
  assert.doesNotThrow(() => writeSidebarState(false))
  cookieDocument(t, {
    get() {
      throw new DOMException("Cookies blocked", "SecurityError")
    },
    set() {
      throw new DOMException("Cookies blocked", "SecurityError")
    },
  })
  assert.equal(readSidebarState(), true)
  assert.equal(readSidebarState(false), false)
  assert.doesNotThrow(() => writeSidebarState(true))
})

test("two application namespaces keep cookie preferences separate and only migrated instances read legacy state", (t) => {
  const values = new Map([["sidebar_state", "false"]])
  cookieDocument(t, {
    get: () => [...values].map(([key, value]) => `${key}=${value}`).join("; "),
    set: (value: string) => {
      const [key, saved] = value.split(";", 1)[0].split("=")
      values.set(key, saved)
    },
  })
  const dataset = { appNamespace: "first", appLegacy: "false" }
  Object.defineProperty(globalThis.document, "documentElement", { value: { dataset } })
  assert.equal(readSidebarState(), true, "A new instance must ignore another application's legacy cookie")
  writeSidebarState(false)
  dataset.appNamespace = "second"
  assert.equal(readSidebarState(), true)
  writeSidebarState(true)
  dataset.appNamespace = "first"
  assert.equal(readSidebarState(), false)
  dataset.appNamespace = "migrated"
  dataset.appLegacy = "true"
  assert.equal(readSidebarState(), false)
  assert.equal(values.get("sidebar_state_migrated"), "false")
  assert.equal(values.get("sidebar_state_second"), "true")
})

test("sidebarCookieName emits a once-only dev warning on localhost when data-app-namespace is missing (U-02)", (t) => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location")
  const originalWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  t.after(() => {
    console.warn = originalWarn
    if (previousLocation) Object.defineProperty(globalThis, "location", previousLocation)
    else Reflect.deleteProperty(globalThis, "location")
  })

  // Silent on non-localhost.
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: "admin.example.com" } })
  cookieDocument(t, { get: () => "" })
  Object.defineProperty(globalThis.document, "documentElement", { configurable: true, value: { dataset: {} } })
  assert.equal(sidebarCookieName(), "sidebar_state")
  assert.equal(warnings.length, 0)

  // Silent on localhost when namespace is present.
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: "127.0.0.1" } })
  Object.defineProperty(globalThis.document, "documentElement", {
    configurable: true,
    value: { dataset: { appNamespace: "admin" } },
  })
  assert.equal(sidebarCookieName(), "sidebar_state_admin")
  assert.equal(warnings.length, 0)

  // Warns once on localhost when namespace is missing or whitespace-only.
  Object.defineProperty(globalThis.document, "documentElement", {
    configurable: true,
    value: { dataset: { appNamespace: "  " } },
  })
  assert.equal(sidebarCookieName(), "sidebar_state")
  assert.equal(sidebarCookieName(), "sidebar_state")
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /data-app-namespace/)
})
