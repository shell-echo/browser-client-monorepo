import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_WORKSPACE_NAME,
  PREVIEW_WORKSPACE_KEY,
  UNSCOPED_PREVIEW_WORKSPACE_KEY,
  isExtensionContext,
  previewWorkspaceKey,
  readWorkspaceName,
  saveWorkspaceName,
  subscribeWorkspaceName,
  validateWorkspaceName,
} from "../src/lib/settings.ts"

function environment(t: import("node:test").TestContext, extension = true) {
  const previous = {
    chrome: Object.getOwnPropertyDescriptor(globalThis, "chrome"),
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  }
  const values = new Map<string, unknown>()
  type Notify = (event: Record<string, unknown>, area?: string) => void
  const listeners = new Set<Notify>()
  const storage = {
    async get(key: string) {
      return { [key]: values.get(key) }
    },
    async set(settings: Record<string, string>) {
      for (const [key, value] of Object.entries(settings)) values.set(key, value)
    },
  }
  Object.assign(globalThis, {
    chrome: extension
      ? {
          runtime: { id: "fixture" },
          storage: {
            local: storage,
            onChanged: {
              addListener: (listener: Notify) => listeners.add(listener),
              removeListener: (listener: Notify) => listeners.delete(listener),
            },
          },
        }
      : { runtime: {} },
  })
  Object.assign(globalThis, {
    window: {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
      addEventListener: (type: string, listener: Notify) => {
        assert.equal(type, "storage")
        listeners.add(listener)
      },
      removeEventListener: (type: string, listener: Notify) => {
        assert.equal(type, "storage")
        listeners.delete(listener)
      },
    },
  })
  t.after(() => {
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  return { values, listeners, storage }
}

test("extension settings read existing workspace values without rewriting them", async (t) => {
  const { values } = environment(t)
  assert(isExtensionContext())
  assert.equal(await readWorkspaceName(), DEFAULT_WORKSPACE_NAME)
  assert.equal(values.size, 0)
  values.set("workspaceName", "Existing workspace")
  assert.equal(await readWorkspaceName(), "Existing workspace")
  values.set("unrelated", "keep me")
  assert.equal(await saveWorkspaceName("  My workspace  "), "My workspace")
  assert.equal(values.get("workspaceName"), "My workspace")
  assert.equal(values.get("unrelated"), "keep me")
})

test("invalid names and storage write failures preserve existing settings", async (t) => {
  const { values, storage } = environment(t)
  values.set("workspaceName", "Keep this workspace")
  for (const value of ["", " ", "\n\t", "W".repeat(81)]) {
    assert.throws(() => validateWorkspaceName(value), /between 1 and 80/)
    await assert.rejects(saveWorkspaceName(value), /between 1 and 80/)
    assert.equal(values.get("workspaceName"), "Keep this workspace")
  }
  assert.equal(validateWorkspaceName("W".repeat(80)).length, 80)
  storage.set = async () => {
    throw Error("write denied")
  }
  await assert.rejects(saveWorkspaceName("New name"), /write denied/)
  assert.equal(values.get("workspaceName"), "Keep this workspace")
  storage.get = async () => {
    throw Error("read denied")
  }
  await assert.rejects(readWorkspaceName(), /read denied/)
})

for (const extension of [true, false]) {
  test(`${extension ? "extension" : "preview"} reads bounded workspace names without changing stored data`, async (t) => {
    const { values, storage } = environment(t, extension)
    const key = extension ? "workspaceName" : UNSCOPED_PREVIEW_WORKSPACE_KEY
    storage.set = async () => assert.fail("Reading settings must not write extension storage")
    window.localStorage.setItem = () => assert.fail("Reading settings must not write preview storage")
    values.set("unrelated", "keep me")
    const cases: [unknown, string][] = [
      [undefined, DEFAULT_WORKSPACE_NAME],
      ["", DEFAULT_WORKSPACE_NAME],
      ["\n\t ", DEFAULT_WORKSPACE_NAME],
      ["  Existing workspace  ", "  Existing workspace  "],
      ["W".repeat(80), "W".repeat(80)],
      ["W".repeat(81), "W".repeat(80)],
      ["  " + "Legacy workspace ".repeat(8), ("  " + "Legacy workspace ".repeat(8)).slice(0, 80)],
    ]
    if (extension)
      cases.push([null, DEFAULT_WORKSPACE_NAME], [42, DEFAULT_WORKSPACE_NAME], [{ name: "invalid" }, DEFAULT_WORKSPACE_NAME])
    for (const [stored, expected] of cases) {
      values.set(key, stored)
      const original = new Map(values)
      assert.equal(await readWorkspaceName(), expected)
      assert.equal(await readWorkspaceName(), expected)
      assert.deepEqual(values, original, "Reading settings changed stored data")
    }
  })
}

test("extension subscriptions ignore unrelated keys and areas and detach on cleanup", (t) => {
  const { listeners } = environment(t)
  let changes = 0
  const stop = subscribeWorkspaceName(() => changes++)
  assert.equal(listeners.size, 1)
  const [notify] = listeners
  notify({ workspaceName: {} }, "sync")
  notify({ unrelated: {} }, "local")
  assert.equal(changes, 0)
  notify({ workspaceName: {} }, "local")
  assert.equal(changes, 1)
  stop()
  assert.equal(listeners.size, 0)
})

test("browser preview uses a separate local key and handles cleared storage", async (t) => {
  const { values, listeners } = environment(t, false)
  assert.equal(isExtensionContext(), false)
  values.set("workspaceName", "Extension data")
  assert.equal(await readWorkspaceName(), DEFAULT_WORKSPACE_NAME)
  await saveWorkspaceName("Preview workspace")
  assert.equal(await readWorkspaceName(), "Preview workspace")
  assert.equal(values.get("workspaceName"), "Extension data")
  let changes = 0
  const stop = subscribeWorkspaceName(() => changes++)
  const [notify] = listeners
  notify({ key: "unrelated" })
  assert.equal(changes, 0)
  notify({ key: UNSCOPED_PREVIEW_WORKSPACE_KEY })
  notify({ key: null })
  assert.equal(changes, 2)
  stop()
  assert.equal(listeners.size, 0)
  globalThis.window.localStorage.getItem = () => {
    throw Error("blocked")
  }
  await assert.rejects(readWorkspaceName(), /blocked/)
})

test("browser preview isolates workspace names by app namespace and preserves read-only legacy fallback (U-03)", async (t) => {
  const { values, listeners } = environment(t, false)
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document")
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc)
    else Reflect.deleteProperty(globalThis, "document")
  })
  const setAppDataset = (dataset: Record<string, string | undefined>) => {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { documentElement: { dataset } },
    })
  }

  values.set(PREVIEW_WORKSPACE_KEY, "Legacy Starter")

  // 1. Marked legacy starter falls back read-only to legacy key without mutating storage.
  setAppDataset({ appNamespace: "starter-extension", appLegacy: "true" })
  assert.equal(previewWorkspaceKey(), `${PREVIEW_WORKSPACE_KEY}:starter-extension`)
  assert.equal(await readWorkspaceName(), "Legacy Starter")
  assert.equal(values.has(`${PREVIEW_WORKSPACE_KEY}:starter-extension`), false)

  // Legacy starter reacts to storage updates on the legacy key as well as its namespaced key.
  let legacyChanges = 0
  const stopLegacy = subscribeWorkspaceName(() => legacyChanges++)
  const [notifyLegacy] = listeners
  notifyLegacy({ key: PREVIEW_WORKSPACE_KEY })
  notifyLegacy({ key: `${PREVIEW_WORKSPACE_KEY}:starter-extension` })
  assert.equal(legacyChanges, 2)
  stopLegacy()

  // Saving writes to the namespaced key without overwriting the legacy key, and the new key takes precedence.
  await saveWorkspaceName("Starter Renamed")
  assert.equal(values.get(`${PREVIEW_WORKSPACE_KEY}:starter-extension`), "Starter Renamed")
  assert.equal(values.get(PREVIEW_WORKSPACE_KEY), "Legacy Starter")
  assert.equal(await readWorkspaceName(), "Starter Renamed")

  // 2. Non-legacy new extension instance never inherits the legacy key or another instance's key.
  setAppDataset({ appNamespace: "custom-ext-2", appLegacy: "false" })
  assert.equal(await readWorkspaceName(), DEFAULT_WORKSPACE_NAME)
  await saveWorkspaceName("Custom Ext 2")
  assert.equal(await readWorkspaceName(), "Custom Ext 2")

  let changes = 0
  const stop = subscribeWorkspaceName(() => changes++)
  const [notify] = listeners
  notify({ key: PREVIEW_WORKSPACE_KEY })
  notify({ key: `${PREVIEW_WORKSPACE_KEY}:starter-extension` })
  assert.equal(changes, 0)
  notify({ key: `${PREVIEW_WORKSPACE_KEY}:custom-ext-2` })
  assert.equal(changes, 1)
  stop()

  // 3. Missing, empty, or whitespace-only namespaces isolate under the unscoped key and never read or overwrite legacy data.
  assert.equal(previewWorkspaceKey("  trimmed-ext  "), `${PREVIEW_WORKSPACE_KEY}:trimmed-ext`)
  assert.equal(previewWorkspaceKey("unscoped"), `${PREVIEW_WORKSPACE_KEY}:unscoped`)
  assert.notEqual(previewWorkspaceKey("unscoped"), UNSCOPED_PREVIEW_WORKSPACE_KEY)
  assert.equal(previewWorkspaceKey(""), UNSCOPED_PREVIEW_WORKSPACE_KEY)
  assert.equal(previewWorkspaceKey("   "), UNSCOPED_PREVIEW_WORKSPACE_KEY)

  for (const dataset of [
    { appNamespace: "", appLegacy: "false" },
    { appNamespace: "   ", appLegacy: "false" },
    { appNamespace: "", appLegacy: "true" },
    {},
  ]) {
    setAppDataset(dataset)
    assert.equal(previewWorkspaceKey(), UNSCOPED_PREVIEW_WORKSPACE_KEY)
    assert.equal(await readWorkspaceName(), DEFAULT_WORKSPACE_NAME)
    let unscopedChanges = 0
    const stopUnscoped = subscribeWorkspaceName(() => unscopedChanges++)
    const [notifyUnscoped] = listeners
    notifyUnscoped({ key: PREVIEW_WORKSPACE_KEY })
    assert.equal(unscopedChanges, 0)
    notifyUnscoped({ key: UNSCOPED_PREVIEW_WORKSPACE_KEY })
    assert.equal(unscopedChanges, 1)
    stopUnscoped()
  }

  setAppDataset({ appNamespace: "", appLegacy: "false" })
  await saveWorkspaceName("Unscoped Save")
  assert.equal(values.get(UNSCOPED_PREVIEW_WORKSPACE_KEY), "Unscoped Save")
  assert.equal(values.get(PREVIEW_WORKSPACE_KEY), "Legacy Starter")
})
