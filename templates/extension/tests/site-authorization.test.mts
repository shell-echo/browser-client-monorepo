import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryBridgeHarness } from "@browser-client/extension-sdk/testing"
import {
  DYNAMIC_ORIGINS_STORAGE_KEYS,
  authorizeDynamicSite,
  createDynamicOriginStore,
  parseDynamicSiteOrigin,
} from "../src/lib/site-authorization.ts"

test("parseDynamicSiteOrigin normalizes HTTPS and localhost origins and rejects credentials, non-HTTP(S), and bare ports", () => {
  assert.equal(parseDynamicSiteOrigin("  https://Example.COM/path?q=1#frag  "), "https://example.com")
  assert.equal(parseDynamicSiteOrigin("http://127.0.0.1:4100/app"), "http://127.0.0.1:4100")
  assert.throws(() => parseDynamicSiteOrigin("not a url"), /Enter a valid HTTPS or localhost origin/)
  assert.throws(() => parseDynamicSiteOrigin("https://trusted.example@other.example/path?#"), /without credentials/)
  assert.throws(() => parseDynamicSiteOrigin("blob:https://example.org/id"), /Enter a valid HTTPS or localhost origin/)
  assert.throws(() => parseDynamicSiteOrigin("https://example.org:/path"), /Enter a valid HTTPS or localhost origin/)
  assert.throws(() => parseDynamicSiteOrigin("http://example.com"), /HTTPS origins and localhost HTTP origins only/)
})

test("authorizeDynamicSite requests broker rollback only when permission was confirmed newly granted (S-08)", async () => {
  const allowCalls: Array<{ origin: string; options?: { rollbackPermissionOnFailure?: boolean } }> = []
  const run = (hadPermission?: boolean) =>
    authorizeDynamicSite(
      "https://new-site.example",
      {
        async request({ origins }) {
          assert.deepEqual(origins, ["https://new-site.example/*"])
          return true
        },
      },
      {
        async allowSite(origin, options) {
          allowCalls.push({ origin, options })
        },
        async listSites() {
          return { staticOrigins: ["http://127.0.0.1:3000"], dynamicOrigins: ["https://new-site.example"] }
        },
      },
      { hadPermission },
    )

  await run(false)
  await run(true)
  await run(undefined)

  assert.deepEqual(allowCalls, [
    { origin: "https://new-site.example", options: { rollbackPermissionOnFailure: true } },
    { origin: "https://new-site.example", options: undefined },
    { origin: "https://new-site.example", options: undefined },
  ])
})

test("authorizeDynamicSite handles declined requests and surfaces broker failures cleanly", async () => {
  let allowCalled = false
  const declined = await authorizeDynamicSite(
    "https://declined.example",
    {
      async request() {
        return false
      },
    },
    {
      async allowSite() {
        allowCalled = true
      },
      async listSites() {
        assert.fail("Declined request must not list sites")
      },
    },
    { hadPermission: false },
  )
  assert.deepEqual(declined, { granted: false })
  assert.equal(allowCalled, false)

  await assert.rejects(
    authorizeDynamicSite(
      "https://failed.example",
      {
        async request() {
          return true
        },
      },
      {
        async allowSite(_origin, options) {
          assert.deepEqual(options, { rollbackPermissionOnFailure: true })
          throw new Error("Dynamic origin limit reached")
        },
        async listSites() {
          assert.fail("Failed allowSite must not list sites")
        },
      },
      { hadPermission: false },
    ),
    /Dynamic origin limit reached/,
  )
})

test("createDynamicOriginStore coordinates split regular/incognito storage and permission revocation with real brokers (S-08)", async (t) => {
  const data: Record<string, unknown> = {}
  const heldPatterns = new Set<string>(["https://split-prod.example/*", "http://127.0.0.1/*"])
  const storage = {
    async get(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(list.map((key) => [key, data[key]]))
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data, items)
    },
  }
  const permissions = {
    async remove({ origins }: { origins: string[] }) {
      for (const pattern of origins) heldPatterns.delete(pattern)
      return true
    },
  }

  // Static allowlist match is never removed.
  const regularStore = createDynamicOriginStore(storage, permissions, {
    profileScope: "regular",
    staticMatches: ["http://127.0.0.1/*"],
  })
  const privateStore = createDynamicOriginStore(storage, permissions, {
    profileScope: "private",
    staticMatches: ["http://127.0.0.1/*"],
  })
  await regularStore.revokeOriginPermission("http://127.0.0.1:4300")
  assert.equal(heldPatterns.has("http://127.0.0.1/*"), true)

  // Forward & reverse interleaving with real brokers sharing the production store callbacks:
  // Incognito pauses inside saveDynamicOrigins -> Regular fails save & calls production revokeOriginPermission ->
  // Host permission is removed -> Incognito finishes save -> broker re-checks authorizeOrigin ->
  // Incognito reverts :private storage and rejects with FORBIDDEN (no orphaned origin without permission).
  let markPrivateStarted!: () => void
  const waitPrivateStarted = new Promise<void>((resolve) => {
    markPrivateStarted = resolve
  })
  let releasePrivate!: () => void
  const privateGate = new Promise<void>((resolve) => {
    releasePrivate = resolve
  })
  let privateSaveCalls = 0
  const hostPattern = (origin: string) => {
    const u = new URL(origin)
    return `${u.protocol}//${u.hostname}/*`
  }

  const regularBroker = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => heldPatterns.has(hostPattern(origin)),
      loadDynamicOrigins: regularStore.loadDynamicOrigins,
      saveDynamicOrigins: async () => {
        throw new Error("Simulated regular storage error")
      },
      revokeOriginPermission: regularStore.revokeOriginPermission,
    },
  })
  const privateBroker = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => heldPatterns.has(hostPattern(origin)),
      loadDynamicOrigins: privateStore.loadDynamicOrigins,
      saveDynamicOrigins: async (origins) => {
        privateSaveCalls++
        if (privateSaveCalls === 1) {
          markPrivateStarted()
          await privateGate
        }
        await privateStore.saveDynamicOrigins(origins)
      },
      revokeOriginPermission: privateStore.revokeOriginPermission,
    },
  })
  t.after(() => {
    regularBroker.close()
    privateBroker.close()
  })

  const pendingPrivate = privateBroker.admin.request("sites.allow", {
    origin: "https://split-prod.example:9443",
    rollbackPermissionOnFailure: true,
  })
  await waitPrivateStarted
  await assert.rejects(
    regularBroker.admin.request("sites.allow", {
      origin: "https://split-prod.example:8443",
      rollbackPermissionOnFailure: true,
    }),
    { code: "INTERNAL" },
  )
  assert.equal(heldPatterns.has("https://split-prod.example/*"), false)
  releasePrivate()
  await assert.rejects(pendingPrivate, { code: "FORBIDDEN" })
  assert.deepEqual(data[DYNAMIC_ORIGINS_STORAGE_KEYS[1]], [])
  assert.deepEqual((await privateBroker.admin.request("sites.list", {})).dynamicOrigins, [])

  // When private commits first, production regularStore.revokeOriginPermission sees :private and keeps the host permission.
  heldPatterns.add("https://split-prod.example/*")
  assert.deepEqual(
    await privateBroker.admin.request("sites.allow", {
      origin: "https://split-prod.example:9443",
      rollbackPermissionOnFailure: true,
    }),
    { origin: "https://split-prod.example:9443", added: true },
  )
  await assert.rejects(
    regularBroker.admin.request("sites.allow", {
      origin: "https://split-prod.example:8443",
      rollbackPermissionOnFailure: true,
    }),
    { code: "INTERNAL" },
  )
  assert.equal(heldPatterns.has("https://split-prod.example/*"), true)
  assert.deepEqual(data[DYNAMIC_ORIGINS_STORAGE_KEYS[1]], ["https://split-prod.example:9443"])
})

test("createDynamicOriginStore serializes pause-inside-permissions.remove and prevents cancelled origins from resurrecting after revert failure (S-08)", async (t) => {
  // 1. Shared lock prevents broker B from committing while broker A is paused inside permissions.remove().
  let lockTail: Promise<unknown> = Promise.resolve()
  let lockCalls = 0
  let markSecondLockQueued!: () => void
  const waitSecondLockQueued = new Promise<void>((resolve) => {
    markSecondLockQueued = resolve
  })
  const sharedLock = <T,>(fn: () => Promise<T>): Promise<T> => {
    lockCalls++
    if (lockCalls === 2) markSecondLockQueued()
    const next = lockTail.then(fn, fn)
    lockTail = next.catch(() => undefined)
    return next
  }
  const data1: Record<string, unknown> = {}
  const held1 = new Set<string>(["https://remove-pause.example/*"])
  let markRemovePaused!: () => void
  const waitRemovePaused = new Promise<void>((resolve) => {
    markRemovePaused = resolve
  })
  let releaseRemove!: () => void
  const removeGate = new Promise<void>((resolve) => {
    releaseRemove = resolve
  })
  const storage1 = {
    async get(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(list.map((key) => [key, data1[key]]))
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data1, items)
    },
  }
  const permissions1 = {
    async remove({ origins }: { origins: string[] }) {
      markRemovePaused()
      await removeGate
      for (const pattern of origins) held1.delete(pattern)
      return true
    },
  }
  const hostPattern = (origin: string) => {
    const u = new URL(origin)
    return `${u.protocol}//${u.hostname}/*`
  }
  const storeA = createDynamicOriginStore(storage1, permissions1, {
    profileScope: "regular",
    staticMatches: [],
    withLock: sharedLock,
  })
  const storeB = createDynamicOriginStore(storage1, permissions1, {
    profileScope: "private",
    staticMatches: [],
    withLock: sharedLock,
  })
  const brokerA = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held1.has(hostPattern(origin)),
      loadDynamicOrigins: storeA.loadDynamicOrigins,
      saveDynamicOrigins: async () => {
        throw new Error("Regular save failed")
      },
      revokeOriginPermission: storeA.revokeOriginPermission,
      withSiteLock: storeA.withSiteLock,
    },
  })
  let brokerBEnteredAuth = false
  const brokerB = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => {
        brokerBEnteredAuth = true
        return held1.has(hostPattern(origin))
      },
      loadDynamicOrigins: storeB.loadDynamicOrigins,
      saveDynamicOrigins: storeB.saveDynamicOrigins,
      revokeOriginPermission: storeB.revokeOriginPermission,
      withSiteLock: storeB.withSiteLock,
    },
  })
  t.after(() => {
    brokerA.close()
    brokerB.close()
  })

  const reqA = brokerA.admin.request("sites.allow", {
    origin: "https://remove-pause.example:8443",
    rollbackPermissionOnFailure: true,
  })
  await waitRemovePaused
  const reqB = brokerB.admin.request("sites.allow", {
    origin: "https://remove-pause.example:9443",
    rollbackPermissionOnFailure: true,
  })
  await Promise.race([waitSecondLockQueued, new Promise((resolve) => setTimeout(resolve, 25))])
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(lockCalls, 2, "Broker B must contend on the shared site lock")
  assert.equal(brokerBEnteredAuth, false, "Broker B must not enter authorizeOrigin while Broker A is in permissions.remove()")
  releaseRemove()
  await assert.rejects(reqA, { code: "INTERNAL" })
  await assert.rejects(reqB, { code: "FORBIDDEN" })
  assert.equal(held1.has("https://remove-pause.example/*"), false)
  assert.deepEqual((await brokerB.admin.request("sites.list", {})).dynamicOrigins, [])

  // 2. If revert saveDynamicOrigins fails after cancel, revokeOriginPermission ignores the cancelled origin
  //    in its own profile key, revokes the host permission, and restarting the broker prunes the stale entry.
  const data2: Record<string, unknown> = {}
  const held2 = new Set<string>(["https://revert-fail.example/*"])
  let saveCalls2 = 0
  let markFirstSaveDone!: () => void
  const waitFirstSaveDone = new Promise<void>((resolve) => {
    markFirstSaveDone = resolve
  })
  let releaseFirstSave!: () => void
  const firstSaveGate = new Promise<void>((resolve) => {
    releaseFirstSave = resolve
  })
  const storage2 = {
    async get(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(list.map((key) => [key, data2[key]]))
    },
    async set(items: Record<string, unknown>) {
      saveCalls2++
      if (saveCalls2 === 1) {
        Object.assign(data2, items)
        markFirstSaveDone()
        await firstSaveGate
        return
      }
      if (saveCalls2 === 2) throw new Error("Simulated revert write failure")
      Object.assign(data2, items)
    },
  }
  let markRemoved2!: () => void
  const waitRemoved2 = new Promise<void>((resolve) => {
    markRemoved2 = resolve
  })
  const permissions2 = {
    async remove({ origins }: { origins: string[] }) {
      for (const pattern of origins) held2.delete(pattern)
      markRemoved2()
      return true
    },
  }
  const store2 = createDynamicOriginStore(storage2, permissions2, {
    profileScope: "regular",
    staticMatches: [],
  })
  const broker2 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held2.has(hostPattern(origin)),
      loadDynamicOrigins: store2.loadDynamicOrigins,
      saveDynamicOrigins: store2.saveDynamicOrigins,
      revokeOriginPermission: store2.revokeOriginPermission,
      withSiteLock: store2.withSiteLock,
    },
  })
  t.after(() => broker2.close())

  const controller = new AbortController()
  const pending = broker2.admin.request(
    "sites.allow",
    { origin: "https://revert-fail.example", rollbackPermissionOnFailure: true },
    { signal: controller.signal },
  )
  await waitFirstSaveDone
  controller.abort()
  await assert.rejects(pending, { code: "CANCELLED" })
  // Allow the async cancel frame to reach the broker before releasing the paused storage write.
  await new Promise((resolve) => setTimeout(resolve, 10))
  releaseFirstSave()
  await waitRemoved2
  assert.equal(held2.has("https://revert-fail.example/*"), false)

  // Restarting a fresh broker against the same storage & permissions prunes the cancelled entry instead of resurrecting it.
  const restarted = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held2.has(hostPattern(origin)),
      loadDynamicOrigins: store2.loadDynamicOrigins,
      saveDynamicOrigins: store2.saveDynamicOrigins,
      revokeOriginPermission: store2.revokeOriginPermission,
      withSiteLock: store2.withSiteLock,
    },
  })
  t.after(() => restarted.close())
  assert.deepEqual((await restarted.admin.request("sites.list", {})).dynamicOrigins, [])
  assert.deepEqual(data2[DYNAMIC_ORIGINS_STORAGE_KEYS[0]], [])

  // 3. A failing duplicate sites.allow for an already-committed exact origin never revokes its host permission.
  const data3: Record<string, unknown> = {}
  const held3 = new Set<string>(["https://dup-safe.example/*"])
  let authCount3 = 0
  const storage3 = {
    async get(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(list.map((key) => [key, data3[key]]))
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data3, items)
    },
  }
  const permissions3 = {
    async remove({ origins }: { origins: string[] }) {
      for (const pattern of origins) held3.delete(pattern)
      return true
    },
  }
  const store3 = createDynamicOriginStore(storage3, permissions3, {
    profileScope: "regular",
    staticMatches: [],
  })
  const broker3 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => {
        authCount3++
        if (authCount3 === 3) throw new Error("Transient permissions.contains error on duplicate request")
        return held3.has(hostPattern(origin))
      },
      loadDynamicOrigins: store3.loadDynamicOrigins,
      saveDynamicOrigins: store3.saveDynamicOrigins,
      revokeOriginPermission: store3.revokeOriginPermission,
      withSiteLock: store3.withSiteLock,
    },
  })
  t.after(() => broker3.close())
  assert.deepEqual(
    await broker3.admin.request("sites.allow", {
      origin: "https://dup-safe.example:8443",
      rollbackPermissionOnFailure: true,
    }),
    { origin: "https://dup-safe.example:8443", added: true },
  )
  await assert.rejects(
    broker3.admin.request("sites.allow", {
      origin: "https://dup-safe.example:8443",
      rollbackPermissionOnFailure: true,
    }),
    { code: "INTERNAL" },
  )
  assert.equal(held3.has("https://dup-safe.example/*"), true)
  assert.deepEqual((await broker3.admin.request("sites.list", {})).dynamicOrigins, ["https://dup-safe.example:8443"])

  // 4. When revert write fails AND Chrome host permission remains held (preexisting or shared across ports/profiles),
  //    live state stays consistent with durable storage rather than hiding an entry until restart.
  const data4: Record<string, unknown> = {}
  const held4 = new Set<string>(["https://preexisting-revert.example/*"])
  let saveCalls4 = 0
  let markSave4!: () => void
  const waitSave4 = new Promise<void>((resolve) => {
    markSave4 = resolve
  })
  let releaseSave4!: () => void
  const saveGate4 = new Promise<void>((resolve) => {
    releaseSave4 = resolve
  })
  let markRevertFailed4!: () => void
  const waitRevertFailed4 = new Promise<void>((resolve) => {
    markRevertFailed4 = resolve
  })
  const storage4 = {
    async get(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(list.map((key) => [key, data4[key]]))
    },
    async set(items: Record<string, unknown>) {
      saveCalls4++
      if (saveCalls4 === 1) {
        Object.assign(data4, items)
        markSave4()
        await saveGate4
        return
      }
      if (saveCalls4 === 2) {
        markRevertFailed4()
        throw new Error("Simulated revert failure on preexisting host")
      }
      Object.assign(data4, items)
    },
  }
  const store4 = createDynamicOriginStore(
    storage4,
    {
      async remove({ origins }) {
        for (const pattern of origins) held4.delete(pattern)
        return true
      },
    },
    { profileScope: "regular", staticMatches: [] },
  )
  const broker4 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held4.has(hostPattern(origin)),
      loadDynamicOrigins: store4.loadDynamicOrigins,
      saveDynamicOrigins: store4.saveDynamicOrigins,
      revokeOriginPermission: store4.revokeOriginPermission,
      withSiteLock: store4.withSiteLock,
    },
  })
  t.after(() => broker4.close())
  const controller4 = new AbortController()
  const pending4 = broker4.admin.request(
    "sites.allow",
    { origin: "https://preexisting-revert.example:8443" },
    { signal: controller4.signal },
  )
  await waitSave4
  controller4.abort()
  await assert.rejects(pending4, { code: "CANCELLED" })
  await new Promise((resolve) => setTimeout(resolve, 10))
  releaseSave4()
  await waitRevertFailed4
  await new Promise((resolve) => setTimeout(resolve, 10))
  const live4 = (await broker4.admin.request("sites.list", {})).dynamicOrigins
  const restarted4 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held4.has(hostPattern(origin)),
      loadDynamicOrigins: store4.loadDynamicOrigins,
      saveDynamicOrigins: store4.saveDynamicOrigins,
      revokeOriginPermission: store4.revokeOriginPermission,
      withSiteLock: store4.withSiteLock,
    },
  })
  t.after(() => restarted4.close())
  assert.deepEqual(live4, ["https://preexisting-revert.example:8443"])
  assert.deepEqual((await restarted4.admin.request("sites.list", {})).dynamicOrigins, live4)

  // 5. Cross-profile re-grant after failed revert write: `clearDynamicOrigins` (storage.remove) erases the
  //    cancelled entry on disk so a sibling profile re-granting the same host cannot resurrect `:8443` on restart.
  const data5: Record<string, unknown> = {}
  const held5 = new Set<string>(["https://regrant-safe.example/*"])
  let saveCalls5 = 0
  let markSave5!: () => void
  const waitSave5 = new Promise<void>((resolve) => {
    markSave5 = resolve
  })
  let releaseSave5!: () => void
  const saveGate5 = new Promise<void>((resolve) => {
    releaseSave5 = resolve
  })
  let markRemoved5!: () => void
  const waitRemoved5 = new Promise<void>((resolve) => {
    markRemoved5 = resolve
  })
  const storage5 = {
    async get(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(list.map((key) => [key, data5[key]]))
    },
    async set(items: Record<string, unknown>) {
      if (Object.hasOwn(items, DYNAMIC_ORIGINS_STORAGE_KEYS[0])) {
        saveCalls5++
        if (saveCalls5 === 1) {
          Object.assign(data5, items)
          markSave5()
          await saveGate5
          return
        }
        throw new Error("Simulated regular storage.set failure")
      }
      Object.assign(data5, items)
    },
    async remove(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data5[key]
    },
  }
  const permissions5 = {
    async remove({ origins }: { origins: string[] }) {
      for (const pattern of origins) held5.delete(pattern)
      markRemoved5()
      return true
    },
  }
  const regularStore5 = createDynamicOriginStore(storage5, permissions5, {
    profileScope: "regular",
    staticMatches: [],
  })
  const privateStore5 = createDynamicOriginStore(storage5, permissions5, {
    profileScope: "private",
    staticMatches: [],
  })
  const regular5 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held5.has(hostPattern(origin)),
      loadDynamicOrigins: regularStore5.loadDynamicOrigins,
      saveDynamicOrigins: regularStore5.saveDynamicOrigins,
      clearDynamicOrigins: regularStore5.clearDynamicOrigins,
      revokeOriginPermission: regularStore5.revokeOriginPermission,
      withSiteLock: regularStore5.withSiteLock,
    },
  })
  const private5 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held5.has(hostPattern(origin)),
      loadDynamicOrigins: privateStore5.loadDynamicOrigins,
      saveDynamicOrigins: privateStore5.saveDynamicOrigins,
      clearDynamicOrigins: privateStore5.clearDynamicOrigins,
      revokeOriginPermission: privateStore5.revokeOriginPermission,
      withSiteLock: privateStore5.withSiteLock,
    },
  })
  t.after(() => {
    regular5.close()
    private5.close()
  })
  const controller5 = new AbortController()
  const pending5 = regular5.admin.request(
    "sites.allow",
    { origin: "https://regrant-safe.example:8443", rollbackPermissionOnFailure: true },
    { signal: controller5.signal },
  )
  await waitSave5
  controller5.abort()
  await assert.rejects(pending5, { code: "CANCELLED" })
  await new Promise((resolve) => setTimeout(resolve, 10))
  releaseSave5()
  await waitRemoved5
  assert.equal(held5.has("https://regrant-safe.example/*"), false)
  assert.equal(data5[DYNAMIC_ORIGINS_STORAGE_KEYS[0]], undefined)

  // Incognito later re-grants the same host for :9443; restarting regular must NOT resurrect cancelled :8443.
  held5.add("https://regrant-safe.example/*")
  assert.deepEqual(
    await private5.admin.request("sites.allow", {
      origin: "https://regrant-safe.example:9443",
      rollbackPermissionOnFailure: true,
    }),
    { origin: "https://regrant-safe.example:9443", added: true },
  )
  const restartedRegular5 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => held5.has(hostPattern(origin)),
      loadDynamicOrigins: regularStore5.loadDynamicOrigins,
      saveDynamicOrigins: regularStore5.saveDynamicOrigins,
      clearDynamicOrigins: regularStore5.clearDynamicOrigins,
      revokeOriginPermission: regularStore5.revokeOriginPermission,
      withSiteLock: regularStore5.withSiteLock,
    },
  })
  t.after(() => restartedRegular5.close())
  assert.deepEqual((await restartedRegular5.admin.request("sites.list", {})).dynamicOrigins, [])
})
