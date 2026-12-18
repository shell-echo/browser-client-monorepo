import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import {
  BrowserAgentToolError,
  createLangChainBrowserAgentTools,
  createMcpBrowserAgentTools,
  editorCapabilities,
  editorLimits,
  editorOrigin,
  invokeBrowserAgentTool,
  isBrowserNavigationUrl,
  normalizedOriginPattern,
} from "../../packages/browser-agent/src/index.mts"
import { createBroker } from "../../packages/extension-sdk/src/broker.mts"
import { BridgeError, createClient, type ClientDiagnosticEvent } from "../../packages/extension-sdk/src/client.mts"
import { boundedJson } from "../../packages/extension-sdk/src/protocol.mts"
import { classifyBridgeError, createBrowserAgentClient } from "../../packages/extension-sdk/src/high-level.mts"
import {
  createPagePrivacyPolicy,
  type PageDocumentLike,
  type PageElementLike,
} from "../../packages/extension-sdk/src/page-policy.mts"
import {
  createMemoryBridgeHarness,
  createMemoryPortPair,
  verifyEditorAdapterCompliance,
} from "../../packages/extension-sdk/src/testing.mts"

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

test("classifyBridgeError maps protocol error codes to machine-readable recovery categories", () => {
  assert.deepEqual(classifyBridgeError(new BridgeError("NOT_AUTHORIZED", "Denied")), {
    category: "authorization",
    code: "NOT_AUTHORIZED",
    message: "Denied",
    retryable: false,
    requiresReread: false,
    requiresApproval: true,
  })
  assert.deepEqual(classifyBridgeError(new BridgeError("EDITOR_WRITE_DECLINED", "Declined")), {
    category: "confirmation",
    code: "EDITOR_WRITE_DECLINED",
    message: "Declined",
    retryable: false,
    requiresReread: false,
    requiresApproval: true,
  })
  assert.equal(classifyBridgeError(new BridgeError("REVISION_CONFLICT", "Stale")).requiresReread, true)
  assert.equal(classifyBridgeError(new BridgeError("EDITOR_RESULT_UNKNOWN", "Unknown")).category, "unknown_outcome")
  assert.equal(classifyBridgeError(new BridgeError("EDITOR_RESULT_UNKNOWN", "Unknown")).retryable, false)
  assert.equal(classifyBridgeError(new BridgeError("RATE_LIMITED", "Slow down")).retryable, true)
  assert.equal(classifyBridgeError(new BridgeError("SENSITIVE_FIELD", "Blocked")).category, "environment")
  assert.equal(classifyBridgeError(new BridgeError("INVALID_INPUT", "Bad")).category, "input")
  assert.equal(classifyBridgeError(new Error("boom")).category, "unknown")
})

test("high-level client ensures access, reads page/workspace and cleans up cancelled waits", async (t) => {
  const harness = createMemoryBridgeHarness({ workspaceName: "Alpha" })
  t.after(() => harness.close())
  harness.attachAgent({
    read: () => ({ title: "High-level Page", url: `${harness.origin}/app`, selection: "hello" }),
  })
  const agent = createBrowserAgentClient(harness.client())

  // Cancel while waiting for approval cleans up subscription without leaking.
  const abort = new AbortController()
  const waitingCancel = agent.access.waitFor(["page.read"], { signal: abort.signal })
  abort.abort()
  await assert.rejects(waitingCancel, { code: "CANCELLED" })
  assert.equal(agent.diagnostics().subscriptions, 0)

  // ensure() requests access and resolves once UI approves.
  const ensurePromise = agent.access.ensure(["workspace.read", "page.read"], { timeoutMs: 2000 })
  let pendingId: string | undefined
  for (let attempt = 0; !pendingId && attempt < 30; attempt++) {
    const pending = await harness.admin.request("access.pending", {})
    pendingId = pending.requests[0]?.id
    if (!pendingId) await delay(5)
  }
  assert(pendingId)
  await harness.admin.request("access.decide", { id: pendingId, allow: true })
  const granted = await ensurePromise
  assert(granted.includes("workspace.read") && granted.includes("page.read"))
  assert.equal(agent.diagnostics().subscriptions, 0)

  // Calling ensure() again when already granted resolves immediately without leaking timers/subscriptions.
  assert.deepEqual(await agent.access.ensure(["workspace.read"]), ["workspace.read"])
  assert.equal(agent.diagnostics().subscriptions, 0)

  assert.deepEqual(await agent.workspace.get(), { name: "Alpha" })
  assert.deepEqual(await agent.page.read(), {
    title: "High-level Page",
    url: `${harness.origin}/app`,
    selection: "hello",
  })
})

test("high-level editor handle tracks unknown outcomes and reconciles before subsequent writes", async (t) => {
  let draft = "old"
  const descriptor = {
    id: "hl-editor",
    version: 1,
    origins: ["http://127.0.0.1:3000"],
    capabilities: editorCapabilities,
    maxInputChars: editorLimits.inputChars,
    maxOutputChars: editorLimits.outputChars,
  }
  const revisionOf = (salt: string, instanceId: string, text: string) =>
    sha256(JSON.stringify([salt, "revision", instanceId, text]))
  const selectionOf = (salt: string, revision: string, start: number, end: number, selected: string) =>
    sha256(JSON.stringify([salt, "selection", revision, start, end, selected]))

  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      editor: {
        descriptors: [descriptor],
        async invoke(operation) {
          const { salt, reference } = operation
          const rev = revisionOf(salt, reference.instanceId, draft)
          const sel = selectionOf(salt, rev, draft.length, draft.length, "")
          if ("phase" in operation) {
            if (operation.phase === "check")
              return { start: draft.length, end: draft.length, revision: rev, selectionFingerprint: sel }
            const after = `${draft}${operation.write.text}`
            const nextRev = revisionOf(salt, reference.instanceId, after)
            const nextSel = selectionOf(salt, nextRev, after.length, after.length, "")
            return {
              before: draft,
              start: draft.length,
              end: draft.length,
              nextRevision: nextRev,
              nextSelection: nextSel,
            }
          }
          if (operation.method === "editor.state.read") {
            return {
              reference,
              adapter: descriptor,
              ready: true,
              editable: true,
              focused: true,
              selectionAvailable: true,
              contentAvailable: true,
              revision: rev,
              updatedAt: Date.now(),
            }
          }
          if (operation.method === "editor.selection.read") {
            return {
              reference,
              text: "",
              fingerprint: sel,
              documentRevision: rev,
              truncated: false,
              start: { offset: draft.length },
              end: { offset: draft.length },
            }
          }
          return {
            reference,
            text: draft,
            fingerprint: sel,
            revision: rev,
            truncated: false,
            length: draft.length,
          }
        },
      },
    },
  })
  t.after(() => harness.close())
  harness.attachAgent({
    read: () => ({ title: "Editor", url: `${harness.origin}/`, selection: "" }),
    editorIdentity: () => ({ id: descriptor.id, version: descriptor.version, instance: "inst-1" }),
    editorCommit: (operation) => {
      draft = `${draft}${operation.write.text}`
      return {
        reference: operation.reference,
        accepted: true,
        action: operation.write.action,
        previousRevision: operation.write.revision,
        revision: operation.commit.nextRevision,
        selectionFingerprint: operation.commit.nextSelection,
        length: operation.write.text.length,
      }
    },
  })

  const agent = createBrowserAgentClient(harness.client())
  await harness.approve(agent.raw, [...editorCapabilities])
  const editor = await agent.editor.discover()
  const selection = await editor.readSelection()
  assert.equal(selection.documentRevision, editor.getState().revision)
  assert.equal(editor.needsReconcile(), false)

  // Abort an in-flight write proposal -> handle enters unknown-outcome state.
  const cancel = new AbortController()
  const abortedWrite = editor.proposeReplace(
    { text: "!", expectedRevision: selection.documentRevision, expectedSelectionFingerprint: selection.fingerprint },
    { signal: cancel.signal },
  )
  let approvalId: string | undefined
  for (let attempt = 0; !approvalId && attempt < 30; attempt++) {
    approvalId = (await harness.admin.request("editor.write.pending", {})).writes[0]?.id
    if (!approvalId) await delay(5)
  }
  assert(approvalId)
  cancel.abort()
  await assert.rejects(abortedWrite, { code: "CANCELLED" })
  assert.equal(editor.needsReconcile(), true)

  // Blocked until reconcile() rereads state.
  await assert.rejects(editor.proposeReplace({ text: "!", expectedRevision: selection.documentRevision }), {
    code: "EDITOR_RESULT_UNKNOWN",
  })
  const reconciled = await editor.reconcile()
  assert.equal(editor.needsReconcile(), false)
  assert.equal(reconciled.revision, selection.documentRevision)

  // Now a fresh proposal succeeds after UI confirmation.
  const writePromise = editor.proposeReplace({ text: "!", expectedRevision: reconciled.revision })
  let nextApprovalId: string | undefined
  for (let attempt = 0; !nextApprovalId && attempt < 30; attempt++) {
    nextApprovalId = (await harness.admin.request("editor.write.pending", {})).writes[0]?.id
    if (!nextApprovalId) await delay(5)
  }
  assert(nextApprovalId)
  await harness.admin.request("editor.write.decide", { id: nextApprovalId, allow: true })
  const result = await writePromise
  assert.equal(result.accepted, true)
  assert.equal(draft, "old!")
})

test("client diagnostics and redacted onDiagnostic events track state, epoch and request outcomes", async (t) => {
  const harness = createMemoryBridgeHarness({ workspaceName: "Diag" })
  t.after(() => harness.close())
  const events: ClientDiagnosticEvent[] = []
  const sdk = createClient({
    connect: () => {
      const pair = createMemoryPortPair()
      harness.broker.attach(pair.server, harness.uiSender, false)
      return pair.client
    },
    onDiagnostic: (event) => {
      events.push(event)
    },
  })
  t.after(() => sdk.close())

  assert.deepEqual(await sdk.request("workspace.get", {}), { name: "Diag" })
  await assert.rejects(sdk.request("access.decide", { id: "missing-grant", allow: true }), { code: "EXPIRED" })

  const diag = sdk.diagnostics()
  assert.equal(diag.state, "connected")
  assert.equal(diag.workerEpochChanges, 1)
  assert(diag.completedRequests >= 2) // bridge.info + workspace.get
  assert.equal(diag.failedRequests, 1)
  assert.equal(diag.unknownEditorCount, 0)
  assert(events.some((e) => e.type === "state" && e.to === "connected"))
  assert(events.some((e) => e.type === "epoch" && e.changes === 1))
  assert(events.some((e) => e.type === "request" && e.method === "workspace.get" && e.status === "ok"))
  assert(
    events.some((e) => e.type === "request" && e.method === "access.decide" && e.status === "error" && e.code === "EXPIRED"),
  )
  // Verify no sensitive fields appear in any diagnostic event.
  assert.equal(JSON.stringify(events).includes("Diag"), false)
})

test("grant replacement during initial authorizeOrigin rejects old scroll and navigate requests (P1-A)", async (t) => {
  let agentCalls = 0
  let navigateCalls = 0
  let pauseAuth = false
  let releaseAuth!: () => void
  let authGate = Promise.resolve()
  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async () => {
        if (pauseAuth) await authGate
        return true
      },
      navigatePage: async () => {
        navigateCalls++
      },
    },
  })
  t.after(() => harness.close())
  harness.attachAgent({
    read: () => ({ title: "P", url: `${harness.origin}/`, selection: "" }),
    action: (act) => {
      agentCalls++
      return { accepted: true, action: act.action }
    },
  })
  const site = harness.client()
  await harness.approve(site, ["page.scroll", "page.navigate"])
  // Repeat approve fast path works (P3-B).
  assert.equal((await harness.approve(site, ["page.scroll"])).status, "granted")

  // Pause initial authorizeOrigin during scroll, replace grant with same capability, then release.
  pauseAuth = true
  authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve
  })
  const scrollPromise = site.request("page.scroll", { deltaX: 0, deltaY: 120 })
  await delay(10)
  // Replace grant via a second approval containing page.scroll + page.navigate + page.read.
  pauseAuth = false
  const replacement = await site.request("access.request", { capabilities: ["page.scroll", "page.navigate", "page.read"] })
  await harness.admin.request("access.decide", { id: replacement.id, allow: true })
  releaseAuth()
  await assert.rejects(scrollPromise, { code: "NOT_AUTHORIZED" })
  assert.equal(agentCalls, 0)

  // Same check for page.navigate during initial authorizeOrigin.
  pauseAuth = true
  authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve
  })
  const navPromise = site.request("page.navigate", { url: `${harness.origin}/next`, confirm: true })
  await delay(10)
  pauseAuth = false
  const replacement2 = await site.request("access.request", { capabilities: ["page.navigate", "workspace.read"] })
  await harness.admin.request("access.decide", { id: replacement2.id, allow: true })
  releaseAuth()
  await assert.rejects(navPromise, { code: "NOT_AUTHORIZED" })
  assert.equal(navigateCalls, 0)
})

test("late-arriving editor read and mutable params cannot bypass unknown-outcome guard (P1-B)", async (t) => {
  const pair = createMemoryPortPair()
  const reference = {
    adapterId: "seq-editor",
    adapterVersion: 1,
    tabId: 7,
    documentId: "document-one",
    origin: "http://127.0.0.1:3000",
    instanceId: "inst-1",
  }
  const descriptor = {
    id: reference.adapterId,
    version: reference.adapterVersion,
    origins: [reference.origin],
    capabilities: editorCapabilities,
    maxInputChars: editorLimits.inputChars,
    maxOutputChars: editorLimits.outputChars,
  }
  const rev = "a".repeat(64)
  let pendingReadReply: (() => void) | undefined
  pair.server.onMessage.addListener((raw) => {
    const msg = raw as { kind?: string; id?: string; method?: string }
    if (msg.kind !== "request" || !msg.id) return
    if (msg.method === "bridge.info") {
      pair.server.postMessage({
        v: 1,
        kind: "result",
        id: msg.id,
        value: { version: 1, epoch: "epoch-1", instance: "a".repeat(32), context: "web" },
      })
    } else if (msg.method === "editor.content.read") {
      const id = msg.id
      pendingReadReply = () => {
        pair.server.postMessage({
          v: 1,
          kind: "result",
          id,
          value: { reference, text: "abc", fingerprint: rev, revision: rev, truncated: false, length: 3 },
        })
      }
    } else if (msg.method === "editor.content.replace") {
      pair.server.postMessage({
        v: 1,
        kind: "error",
        id: msg.id,
        code: "EDITOR_RESULT_UNKNOWN",
        message: "Uncertain outcome",
      })
    } else if (msg.method === "editor.state.read") {
      pair.server.postMessage({
        v: 1,
        kind: "result",
        id: msg.id,
        value: {
          reference,
          adapter: descriptor,
          ready: true,
          editable: true,
          focused: true,
          selectionAvailable: true,
          contentAvailable: true,
          revision: rev,
          updatedAt: Date.now(),
        },
      })
    }
  })

  const sdk = createClient({ connect: () => pair.client })
  t.after(() => sdk.close())

  // 1. Start a read BEFORE the unknown write.
  const staleRead = sdk.request("editor.content.read", { reference })
  for (let attempt = 0; !pendingReadReply && attempt < 30; attempt++) await delay(5)
  assert(pendingReadReply)

  // 2. Write fails with EDITOR_RESULT_UNKNOWN.
  const writeInput = {
    reference: { ...reference },
    content: { format: "text" as const, value: "x" },
    expectedRevision: rev,
    confirm: true as const,
  }
  await assert.rejects(sdk.request("editor.content.replace", writeInput), { code: "EDITOR_RESULT_UNKNOWN" })
  assert.equal(sdk.isEditorOutcomeUnknown(reference), true)

  // 3. Deliver the earlier read response — it MUST NOT clear the unknown-outcome guard.
  pendingReadReply()
  await staleRead
  assert.equal(sdk.isEditorOutcomeUnknown(reference), true)
  await assert.rejects(sdk.request("editor.content.replace", writeInput), { code: "EDITOR_RESULT_UNKNOWN" })

  // 4. Mutating params.reference while disconnected/connecting cannot swap an unlocked ref to a locked ref.
  let holdHandshake = false
  let releaseHandshake: (() => void) | undefined
  const sentInstances: string[] = []
  const mutPair = createMemoryPortPair()
  mutPair.server.onMessage.addListener((raw) => {
    const msg = raw as { kind?: string; id?: string; method?: string; params?: { reference?: { instanceId?: string } } }
    if (msg.kind !== "request" || !msg.id) return
    if (msg.method === "bridge.info") {
      const reply = () =>
        mutPair.server.postMessage({
          v: 1,
          kind: "result",
          id: msg.id,
          value: { version: 1, epoch: "epoch-2", instance: "a".repeat(32), context: "web" },
        })
      if (holdHandshake) releaseHandshake = reply
      else reply()
    } else if (msg.method === "editor.content.replace") {
      sentInstances.push(String(msg.params?.reference?.instanceId ?? ""))
      mutPair.server.postMessage({
        v: 1,
        kind: "error",
        id: msg.id,
        code: "EDITOR_RESULT_UNKNOWN",
        message: "Uncertain",
      })
    }
  })
  const mutSdk = createClient({ connect: () => mutPair.client })
  t.after(() => mutSdk.close())
  await assert.rejects(mutSdk.request("editor.content.replace", writeInput), { code: "EDITOR_RESULT_UNKNOWN" })
  // Now disconnect and start a new write targeting "other", mutating it to "inst-1" mid-handshake.
  mutPair.server.disconnect()
  await delay(5)
  holdHandshake = true
  const mutPair2 = createMemoryPortPair()
  mutPair2.server.onMessage.addListener((raw) => {
    const msg = raw as { kind?: string; id?: string; method?: string; params?: { reference?: { instanceId?: string } } }
    if (msg.kind !== "request" || !msg.id) return
    if (msg.method === "bridge.info") {
      releaseHandshake = () =>
        mutPair2.server.postMessage({
          v: 1,
          kind: "result",
          id: msg.id,
          value: { version: 1, epoch: "epoch-3", instance: "a".repeat(32), context: "web" },
        })
    } else if (msg.method === "editor.content.replace") {
      sentInstances.push(String(msg.params?.reference?.instanceId ?? ""))
      mutPair2.server.postMessage({
        v: 1,
        kind: "error",
        id: msg.id,
        code: "EDITOR_RESULT_UNKNOWN",
        message: "Uncertain",
      })
    }
  })
  const mutSdk2 = createClient({ connect: () => mutPair2.client })
  t.after(() => mutSdk2.close())
  const mutableWrite = {
    reference: { ...reference, instanceId: "other" },
    content: { format: "text" as const, value: "x" },
    expectedRevision: rev,
    confirm: true as const,
  }
  const secondWrite = mutSdk2.request("editor.content.replace", mutableWrite)
  for (let attempt = 0; !releaseHandshake && attempt < 30; attempt++) await delay(5)
  mutableWrite.reference.instanceId = "inst-1"
  releaseHandshake!()
  await assert.rejects(secondWrite, { code: "EDITOR_RESULT_UNKNOWN" })
  assert.deepEqual(sentInstances, ["inst-1", "other"])

  // 5. A fresh read started AFTER the unknown outcome clears the guard.
  await sdk.request("editor.state.read", { reference })
  assert.equal(sdk.isEditorOutcomeUnknown(reference), false)
})

test("selection spanning an intermediate sensitive node is suppressed and high-impact ancestor/regex flags work (P1-C, P2-F)", () => {
  const makeEl = (
    tagName: string,
    opts: { attrs?: Record<string, string>; textContent?: string; parents?: PageElementLike[] } = {},
  ): PageElementLike => {
    const attrs = opts.attrs ?? {}
    const self: PageElementLike = {
      tagName,
      textContent: opts.textContent ?? "",
      hasAttribute: (n) => Object.hasOwn(attrs, n),
      getAttribute: (n) => (Object.hasOwn(attrs, n) ? attrs[n] : null),
      closest(selector) {
        for (const el of [self, ...(opts.parents ?? [])]) {
          if (selector === "[data-browser-client-sensitive]" && el.hasAttribute("data-browser-client-sensitive")) return el
          if (selector === "[data-browser-client-high-impact]" && el.hasAttribute("data-browser-client-high-impact")) return el
        }
        return null
      },
    }
    return self
  }
  const policy = createPagePrivacyPolicy({ extraHighImpactPattern: /发布/g })
  const before = makeEl("p", { textContent: "start" })
  const secret = makeEl("span", { attrs: { "data-browser-client-sensitive": "" }, textContent: "SECRET" })
  const after = makeEl("p", { textContent: "end" })
  const doc: PageDocumentLike = {
    activeElement: null,
    querySelector: (sel) => (sel === "[data-browser-client-sensitive]" ? secret : null),
    querySelectorAll: (sel) => (sel === "[data-browser-client-sensitive]" ? [secret] : []),
  }
  assert.equal(
    policy.readSafeSelection(doc, {
      anchorNode: { nodeType: 3, parentElement: before },
      focusNode: { nodeType: 3, parentElement: after },
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (node) => node === secret }),
      toString: () => "start SECRET end",
    }),
    "",
  )
  // High-impact ancestor marker + stateful global regex do not drift.
  const highImpactParent = makeEl("div", { attrs: { "data-browser-client-high-impact": "" } })
  const childIcon = makeEl("span", { parents: [highImpactParent] })
  assert.equal(policy.requiresConfirmation(childIcon), true)
  const publishBtn = makeEl("button", { textContent: "立即发布" })
  assert.equal(policy.requiresConfirmation(publishBtn), true)
  assert.equal(policy.requiresConfirmation(publishBtn), true)

  // Custom isSensitiveElement hook covers non-form elements for both screenshot suppression and selection.
  const customPolicy = createPagePrivacyPolicy({
    isSensitiveElement: (el) => el.getAttribute("class") === "private",
  })
  const customSecretSpan = makeEl("span", { attrs: { class: "private" }, textContent: "SECRET" })
  const customDoc: PageDocumentLike = {
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "*" ? [before, customSecretSpan, after] : []),
  }
  assert.equal(customPolicy.isSensitiveElement(customSecretSpan), true)
  assert.equal(customPolicy.hasSensitiveContent(customDoc), true)
  assert.equal(
    customPolicy.readSafeSelection(customDoc, {
      anchorNode: { nodeType: 3, parentElement: before },
      focusNode: { nodeType: 3, parentElement: after },
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (node) => node === customSecretSpan }),
      toString: () => "start SECRET end",
    }),
    "",
  )
  // Missing Range API fails closed when a custom sensitive node is present.
  assert.equal(
    customPolicy.readSafeSelection(customDoc, {
      anchorNode: { nodeType: 3, parentElement: before },
      focusNode: { nodeType: 3, parentElement: after },
      toString: () => "start SECRET end",
    }),
    "",
  )
  // Inherited contenteditable child inherits sensitive metadata from its editing host (P2-F).
  const editableHost: PageElementLike = {
    tagName: "div",
    id: "password",
    textContent: "SECRET",
    isContentEditable: true,
    hasAttribute: (n) => n === "contenteditable" || n === "id",
    getAttribute: (n) => (n === "contenteditable" ? "plaintext-only" : n === "id" ? "password" : null),
    closest: (sel) => (sel.includes("contenteditable") ? editableHost : null),
  }
  const editableChild: PageElementLike = {
    tagName: "span",
    textContent: "SECRET",
    isContentEditable: true,
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: (sel) => (sel.includes("contenteditable") ? editableHost : null),
  }
  assert.equal(policy.isSensitiveElement(editableHost), true)
  assert.equal(policy.isSensitiveElement(editableChild), true)
})

test("access.ensure handles timeout and client close without unhandledRejection or hang (P2-A)", async (t) => {
  const harness = createMemoryBridgeHarness()
  t.after(() => harness.close())
  const agent = createBrowserAgentClient(harness.client())
  let unhandled: unknown
  const onUnhandled = (reason: unknown) => {
    unhandled = reason
  }
  process.on("unhandledRejection", onUnhandled)
  t.after(() => process.off("unhandledRejection", onUnhandled))

  await assert.rejects(agent.access.ensure(["page.read"], { timeoutMs: 15 }), { code: "TIMEOUT" })
  await delay(30)
  assert.equal(unhandled, undefined)

  // Closing the client while ensure() is pending rejects immediately with CLOSED.
  const pendingEnsure = agent.access.ensure(["page.read"])
  await delay(10)
  agent.close()
  await assert.rejects(pendingEnsure, { code: "CLOSED" })
})

test("classifyBridgeError accounts for write and side-effect action contexts (P2-B)", () => {
  const writeDisconnect = classifyBridgeError(new BridgeError("DISCONNECTED", "Closed"), { operation: "write" })
  assert.equal(writeDisconnect.category, "unknown_outcome")
  assert.equal(writeDisconnect.retryable, false)
  assert.equal(writeDisconnect.requiresReread, true)

  const actionDisconnect = classifyBridgeError(new BridgeError("DISCONNECTED", "Closed"), { method: "page.click" })
  assert.equal(actionDisconnect.retryable, false)
  assert.equal(actionDisconnect.requiresReread, true)
})

test("multiple large escaped editor approvals stay within bridge limits and expose fullText via editor.write.detail (P2-C)", async (t) => {
  const descriptor = {
    id: "big-editor",
    version: 1,
    origins: ["http://127.0.0.1:3000"],
    capabilities: editorCapabilities,
    maxInputChars: editorLimits.inputChars,
    maxOutputChars: editorLimits.outputChars,
  }
  const revisionOf = (salt: string, instanceId: string, text: string) =>
    sha256(JSON.stringify([salt, "revision", instanceId, text]))
  const selectionOf = (salt: string, revision: string) => sha256(JSON.stringify([salt, "selection", revision, 0, 0, ""]))

  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      editor: {
        descriptors: [descriptor],
        async invoke(operation) {
          const { salt, reference } = operation
          const rev = revisionOf(salt, reference.instanceId, "")
          const sel = selectionOf(salt, rev)
          if ("phase" in operation) {
            if (operation.phase === "check") return { start: 0, end: 0, revision: rev, selectionFingerprint: sel }
            return { before: "", start: 0, end: 0, nextRevision: rev, nextSelection: sel }
          }
          return {
            reference,
            adapter: descriptor,
            ready: true,
            editable: true,
            focused: true,
            selectionAvailable: true,
            contentAvailable: true,
            revision: rev,
            updatedAt: Date.now(),
          }
        },
      },
    },
  })
  t.after(() => harness.close())
  harness.attachAgent({
    read: () => ({ title: "B", url: `${harness.origin}/`, selection: "" }),
    editorIdentity: () => ({ id: descriptor.id, version: descriptor.version, instance: "inst-1" }),
  })
  const site = harness.client()
  await harness.approve(site, [...editorCapabilities])
  const state = await site.request("editor.state.read", {})

  // Queue 6 max-length heavily-escaped payloads (would exceed 128 KiB if fullText were embedded in pending list).
  const heavyText = "\x01".repeat(editorLimits.inputChars)
  const pendingWrites: Array<Promise<unknown>> = []
  let list: { writes: Array<{ id: string; fullText?: string; preview: string; length: number }> } = { writes: [] }
  for (let count = 1; count <= 6; count++) {
    pendingWrites.push(
      site.request("editor.content.insert", {
        reference: state.reference,
        content: { format: "text", value: heavyText },
        confirm: true,
      }),
    )
    for (let attempt = 0; list.writes.length < count && attempt < 40; attempt++) {
      list = await harness.admin.request("editor.write.pending", {})
      if (list.writes.length < count) await delay(5)
    }
    assert.equal(list.writes.length, count)
  }
  assert.equal(list.writes[0].fullText, undefined)
  const detail = await harness.admin.request("editor.write.detail", { id: list.writes[0].id })
  assert.equal(detail.fullText, heavyText)
  // Non-UI Web clients cannot read editor.write.detail.
  await assert.rejects(site.request("editor.write.detail", { id: list.writes[0].id }), { code: "FORBIDDEN" })
  for (const w of list.writes) await harness.admin.request("editor.write.decide", { id: w.id, allow: false })
  for (const p of pendingWrites) await assert.rejects(p, { code: "CONFIRMATION_REQUIRED" })
})

test("onDiagnostic sanitizes arbitrary error codes to UNKNOWN and isolates async rejections (P2-D)", async (t) => {
  const pair = createMemoryPortPair()
  pair.server.onMessage.addListener((raw) => {
    const msg = raw as { kind?: string; id?: string; method?: string }
    if (msg.kind === "request" && msg.method === "bridge.info") {
      pair.server.postMessage({
        v: 1,
        kind: "result",
        id: msg.id,
        value: { version: 1, epoch: "epoch-1", instance: "a".repeat(32), context: "web" },
      })
    } else if (msg.kind === "request" && msg.method === "page.read") {
      pair.server.postMessage({
        v: 1,
        kind: "error",
        id: msg.id,
        code: "https://secret.example/token=leak",
        message: "Custom failure",
      })
    }
  })
  const events: ClientDiagnosticEvent[] = []
  const sdk = createClient({
    connect: () => pair.client,
    onDiagnostic: async (event) => {
      events.push(event)
      throw new Error("async observer error")
    },
  })
  t.after(() => sdk.close())
  await assert.rejects(sdk.request("page.read", {}))
  const errEvent = events.find((e) => e.type === "request" && e.method === "page.read" && e.status === "error")
  assert(errEvent && errEvent.type === "request")
  assert.equal(errEvent.code, "UNKNOWN")
  assert.equal(JSON.stringify(events).includes("secret.example"), false)
})

test("verifyEditorAdapterCompliance rejects non-boolean isTarget return values (P3-A)", () => {
  assert.throws(
    () =>
      verifyEditorAdapterCompliance({
        descriptor: {
          id: "bad-target",
          version: 1,
          origins: ["http://127.0.0.1:3000"],
          capabilities: ["editor.state.read"],
          maxInputChars: editorLimits.inputChars,
          maxOutputChars: editorLimits.outputChars,
        },
        mainWorldMethods: [{ name: "editor.state.read", inputSchema: { type: "object" }, outputSchema: { type: "object" } }],
        identity: () => null,
        isTarget: (() => "yes") as unknown as (el: Element | null) => boolean,
        mainWorld: async () => ({}),
      }),
    /must return a boolean/,
  )
})

test("cross-audit regressions: privacy policy isSensitiveDocument, shadow DOM, ancestors, and high-impact controls", () => {
  const pwd: PageElementLike = {
    tagName: "INPUT",
    type: "password",
    textContent: "",
    hasAttribute: () => false,
    getAttribute: (name) => (name === "type" ? "password" : null),
    closest: (selector) => (selector.includes("input") ? pwd : null),
  }
  const plain: PageElementLike = {
    tagName: "P",
    textContent: "Private Balance",
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  }
  const docWithPwd: PageDocumentLike = {
    activeElement: null,
    querySelector: (selector) => (selector.includes("input") ? pwd : null),
    querySelectorAll: (selector) => (selector.includes("input") ? [pwd] : [pwd, plain]),
  }
  const policyDoc = createPagePrivacyPolicy({ isSensitiveDocument: () => true })
  const sel = {
    anchorNode: { nodeType: 3, parentElement: plain },
    focusNode: { nodeType: 3, parentElement: plain },
    rangeCount: 1,
    getRangeAt: () => ({ intersectsNode: () => false }),
    toString: () => "Private Balance",
  }
  assert.equal(policyDoc.readSafeSelection(docWithPwd, sel), "")

  // Open Shadow DOM sensitive field triggers screenshot suppression.
  const shadowHost: PageElementLike = {
    tagName: "PAYMENT-CARD",
    textContent: "",
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    shadowRoot: {
      querySelector: () => null,
      querySelectorAll: (selector) => (selector.includes("input") || selector === "*" ? [pwd] : []),
    },
  }
  const shadowDoc: PageDocumentLike = {
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === "*" ? [shadowHost] : []),
  }
  assert.equal(createPagePrivacyPolicy().hasSensitiveContent(shadowDoc), true)

  // Custom sensitive container propagates to descendant inputs, placeholder triggers default sensitivity,
  // and file/image/form-attribute controls require confirmation.
  const secretSection: PageElementLike = {
    tagName: "SECTION",
    textContent: "",
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  }
  const nestedInput: PageElementLike = {
    tagName: "INPUT",
    type: "text",
    textContent: "",
    parentElement: secretSection,
    hasAttribute: () => false,
    getAttribute: (name) => (name === "type" ? "text" : null),
    closest: (selector) => (selector.includes("input") ? nestedInput : null),
  }
  const customPolicy = createPagePrivacyPolicy({ isSensitiveElement: (el) => el === secretSection })
  assert.equal(customPolicy.isSensitiveElement(nestedInput), true)

  const placeholderInput: PageElementLike = {
    tagName: "INPUT",
    type: "text",
    textContent: "",
    hasAttribute: () => false,
    getAttribute: (name) => (name === "placeholder" ? "Enter CVV" : null),
    closest: (selector) => (selector.includes("input") ? placeholderInput : null),
  }
  assert.equal(createPagePrivacyPolicy().isSensitiveElement(placeholderInput), true)

  const fileInput: PageElementLike = {
    tagName: "INPUT",
    type: "file",
    textContent: "",
    hasAttribute: () => false,
    getAttribute: (name) => (name === "type" ? "file" : null),
    closest: () => null,
  }
  const formAttrBtn: PageElementLike = {
    tagName: "BUTTON",
    textContent: "Continue",
    hasAttribute: (name) => name === "form",
    getAttribute: (name) => (name === "form" ? "checkout" : null),
    closest: () => null,
  }
  assert.equal(createPagePrivacyPolicy().requiresConfirmation(fileInput), true)
  assert.equal(createPagePrivacyPolicy().requiresConfirmation(formAttrBtn), true)
})

test("cross-audit regressions: broker isolates UI control plane, enforces server-side unknown editor guard, and bounds JSON", async (t) => {
  assert.equal(boundedJson(Array.from({ length: 100 }, () => "a".repeat(2000))), false)
  assert.equal(boundedJson({ ["k".repeat(140_000)]: "x" }), false)

  const extensionId = "a".repeat(32)
  const broker = createBroker({
    instance: extensionId,
    policy: { extensionId, origins: ["http://127.0.0.1:3000"], incognito: false },
    loadGrants: async () => undefined,
    saveGrants: async () => {},
    workspace: async () => "W",
    setWorkspace: async () => {},
    activeTab: async () => 1,
    preparePage: async () => "doc-1",
    authorizeOrigin: async () => true,
  })
  t.after(() => broker.close())
  for (let i = 0; i < 64; i++) {
    const pair = createMemoryPortPair()
    broker.attach(
      pair.server,
      {
        url: "http://127.0.0.1:3000/",
        origin: "http://127.0.0.1:3000",
        documentId: `doc-${i}`,
        documentLifecycle: "active",
        frameId: 0,
        tab: { id: i + 1, incognito: false },
      },
      true,
    )
  }
  const uiPair = createMemoryPortPair()
  broker.attach(uiPair.server, { id: extensionId, url: `chrome-extension://${extensionId}/options.html` }, false)
  assert.equal(uiPair.stopped(), false, "UI control plane must remain connectable even at 64 non-UI sessions")

  // Broker enforces unknown-outcome reread even if a second client connects to the same document.
  const digest = (salt: string, parts: (string | number)[]) => sha256(JSON.stringify([salt, ...parts]))
  const descriptor = {
    id: "server-guard",
    version: 1,
    origins: ["http://127.0.0.1:3000"],
    capabilities: ["editor.state.read", "editor.content.insert"] as const,
    maxInputChars: 1000,
    maxOutputChars: 1000,
  }
  let docText = "hello"
  let commits = 0
  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      editor: {
        descriptors: [descriptor],
        async invoke(op) {
          const rev = digest(op.salt, ["revision", op.reference.instanceId, docText])
          const sel = digest(op.salt, ["selection", rev, docText.length, docText.length, ""])
          if ("method" in op && op.method === "editor.state.read") {
            return {
              reference: op.reference,
              adapter: descriptor,
              ready: true,
              editable: true,
              focused: true,
              selectionAvailable: true,
              contentAvailable: true,
              revision: rev,
              updatedAt: Date.now(),
            }
          }
          if ("phase" in op && op.phase === "check") {
            return { revision: rev, selectionFingerprint: sel, start: docText.length, end: docText.length }
          }
          if ("phase" in op && op.phase === "prepare") {
            const after = docText + op.write.text
            const nextRevision = digest(op.salt, ["revision", op.reference.instanceId, after])
            const nextSelection = digest(op.salt, ["selection", nextRevision, after.length, after.length, ""])
            return { before: docText, start: docText.length, end: docText.length, nextRevision, nextSelection }
          }
          throw new Error("unexpected op")
        },
      },
    },
  })
  t.after(() => harness.close())
  harness.attachAgent({
    read: () => ({ title: "T", url: "http://127.0.0.1:3000/", selection: "" }),
    editorIdentity: () => ({ id: "server-guard", version: 1, instance: "inst1" }),
    editorCommit(op) {
      commits++
      if (commits === 1) throw new Error("ambiguous runtime crash")
      docText = op.commit.before + op.write.text
      return {
        reference: op.reference,
        accepted: true,
        action: "insert",
        previousRevision: op.write.revision,
        revision: op.commit.nextRevision,
        selectionFingerprint: op.commit.nextSelection,
        length: op.write.text.length,
      }
    },
  })
  const c1 = harness.client()
  await harness.approve(c1, ["editor.state.read", "editor.content.insert"])
  const state = await c1.request("editor.state.read", {})
  const approveNextWrite = async () => {
    for (let i = 0; i < 40; i++) {
      const { writes } = await harness.admin.request("editor.write.pending", {})
      if (writes.length > 0) {
        await harness.admin.request("editor.write.decide", { id: writes[0].id, allow: true })
        return
      }
      await delay(15)
    }
  }
  const firstWrite = c1.request("editor.content.insert", {
    reference: state.reference,
    content: { format: "text", value: "!" },
    confirm: true,
  })
  await approveNextWrite()
  await assert.rejects(firstWrite, { code: "EDITOR_RESULT_UNKNOWN" })

  // A brand-new client on the same document is also blocked by the broker until a fresh reread occurs.
  const c2 = harness.client()
  await assert.rejects(
    c2.request("editor.content.insert", {
      reference: state.reference,
      content: { format: "text", value: "?" },
      confirm: true,
    }),
    { code: "EDITOR_RESULT_UNKNOWN" },
  )
  await c2.request("editor.state.read", { reference: state.reference })
  const recoveredWrite = c2.request("editor.content.insert", {
    reference: state.reference,
    content: { format: "text", value: "?" },
    confirm: true,
  })
  await approveNextWrite()
  assert.equal((await recoveredWrite).accepted, true)
})

test("cross-audit regressions: idempotent unsubscribe, cached snapshot replay, error classification, and tool contracts", async (t) => {
  const harness = createMemoryBridgeHarness({ workspaceName: "Alpha" })
  t.after(() => harness.close())
  const raw = harness.client()
  await harness.approve(raw, ["workspace.read", "page.read"])
  const unsubA = raw.subscribe("workspace", () => {})
  unsubA()
  const unsubB = raw.subscribe("workspace", () => {})
  unsubA() // Idempotent second call must not delete B's subscription.
  assert.equal(raw.diagnostics().subscriptions, 1)
  unsubB()

  const agent = createBrowserAgentClient(harness.client())
  await harness.approve(agent.raw, ["page.read"])
  const stopSub = agent.access.subscribe(() => {})
  await delay(150)
  const granted = await agent.access.waitFor(["page.read"], { timeoutMs: 200 })
  assert(granted.includes("page.read"))
  stopSub()
  await assert.rejects(agent.access.waitFor(["page.read"], { timeoutMs: Number.NaN }), { code: "INVALID_INPUT" })

  // Error classification covers previously missing codes, BrowserAgentToolError, and non-editor mutating commands.
  assert.equal(classifyBridgeError(new BridgeError("PAGE_CHANGED", "changed")).requiresReread, true)
  assert.equal(classifyBridgeError(new BridgeError("ADAPTER_VERSION_UNSUPPORTED", "ver")).category, "environment")
  assert.equal(classifyBridgeError(new BrowserAgentToolError("INVALID_INPUT", "bad")).category, "input")
  assert.equal(classifyBridgeError(new BridgeError("DISCONNECTED", "closed"), { method: "workspace.set" }).retryable, false)

  // IPv6 canonical RFC 5952 origins, URL hardening, LangChain async rejection, schema isolation, and compliance checks.
  assert.equal(normalizedOriginPattern.includes("(?!"), false)
  assert.equal(editorOrigin("http://[2001:db8::1:0:0:1]"), true)
  assert.equal(new RegExp(normalizedOriginPattern).test("http://[2001:db8::1:0:0:1]"), true)
  assert.equal(isBrowserNavigationUrl("https://@example.com/"), false)
  assert.equal(isBrowserNavigationUrl("https://example.com:0/"), false)
  assert.equal(isBrowserNavigationUrl(" https://example.com/"), false)
  const scrollTool = createLangChainBrowserAgentTools(async () => ({})).find((item) => item.name === "browser_page_scroll")!
  const promise = scrollTool.invoke({ deltaX: 0, deltaY: 0 })
  await assert.rejects(promise, (err: unknown) => err instanceof BrowserAgentToolError && err.code === "INVALID_INPUT")
  assert.deepEqual(
    await invokeBrowserAgentTool(async (m, p) => ({ m, p }), "browser_editor_state_read", { reference: undefined }),
    { m: "editor.state.read", p: {} },
  )
  const mcpA = createMcpBrowserAgentTools()
  const mcpB = createMcpBrowserAgentTools()
  mcpA[0].inputSchema.properties.injected = { type: "string" }
  assert.equal(mcpB[0].inputSchema.properties.injected, undefined)

  // Compliance helper rejects wrong identity, isTarget(null) === true, bound mainWorld, bad inputSchema, and non-string errors.
  const baseAdapter = {
    descriptor: {
      id: "compliance-check",
      version: 1,
      origins: ["http://127.0.0.1:3000"],
      capabilities: ["editor.state.read"] as const,
      maxInputChars: 100,
      maxOutputChars: 100,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    identity: () => ({ id: "compliance-check", version: 1, instance: "inst" }),
    isTarget: () => false,
    mainWorld: async () => ({}),
  }
  assert.throws(() =>
    verifyEditorAdapterCompliance({ ...baseAdapter, identity: () => ({ id: "wrong", version: 1, instance: "inst" }) }),
  )
  assert.throws(() => verifyEditorAdapterCompliance({ ...baseAdapter, isTarget: () => true }), /must return false/)
  assert.throws(() => verifyEditorAdapterCompliance({ ...baseAdapter, mainWorld: (() => ({})).bind(null) }), /serializable/)
  assert.throws(
    () =>
      verifyEditorAdapterCompliance({
        ...baseAdapter,
        mainWorldMethods: [{ name: "editor.state.read", inputSchema: { type: "string" }, outputSchema: { type: "object" } }],
      }),
    /inputSchema/,
  )
  assert.throws(
    () =>
      verifyEditorAdapterCompliance({
        ...baseAdapter,
        errors: { BAD: 123 } as unknown as Record<string, string>,
      }),
    /Invalid editor adapter registry/,
  )
})
