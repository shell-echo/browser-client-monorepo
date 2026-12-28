import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { BrowserAgentDescriptor, EditorJsonSchema } from "../../packages/browser-agent/src/index.mts"
import {
  browserAgentAuthorizationModels,
  browserAgentDescriptor,
  BrowserAgentError,
  browserAgentErrorCodes,
  browserAgentErrorLimits,
  BrowserAgentToolError,
  createEditorJsonSchemaSnapshotter,
  createLangChainBrowserAgentTools,
  createMcpBrowserAgentServer,
  createMcpBrowserAgentTools,
  createOpenAiBrowserAgentTools,
  editorCapabilities,
  editorLimits,
  editorOrigin,
  extractBrowserAgentError,
  formatSafeErrorSummary,
  invokeBrowserAgentTool,
  isBrowserAgentErrorCode,
  isBrowserNavigationUrl,
  normalizedOriginPattern,
  sanitizeBrowserAgentErrorMessage,
  snapshotEditorJsonSchema,
  validEditorJsonSchema,
} from "../../packages/browser-agent/src/index.mts"
import { attachPageAgent } from "../../packages/extension-sdk/src/agent.mts"
import { createBroker } from "../../packages/extension-sdk/src/broker.mts"
import { BridgeError, createClient, type ClientDiagnosticEvent } from "../../packages/extension-sdk/src/client.mts"
import { createDomPageHandlers, mountDomPageAgent } from "../../packages/extension-sdk/src/dom-agent.mts"
import { createEditorPageHandlers, createEditorRuntime } from "../../packages/extension-sdk/src/editor.mts"
import {
  boundedJson,
  bridgeErrorCodes,
  decodeActionResult,
  decodeAgentObservation,
  decodeEditorCommit,
  decodeEditorIdentity,
  decodeObservation,
  decodeResult,
  decodeScreenshot,
  encodeNativeMessageFrame,
  isBridgeErrorCode,
  type AgentPageObservation,
  type EditorCommitOperation,
} from "../../packages/extension-sdk/src/protocol.mts"
import { classifyBridgeError, createBrowserAgentClient } from "../../packages/extension-sdk/src/high-level.mts"
import {
  createPagePrivacyPolicy,
  type PageDocumentLike,
  type PageElementLike,
  type PageNodeLike,
} from "../../packages/extension-sdk/src/page-policy.mts"
import {
  createMemoryBridgeHarness,
  createMemoryPortPair,
  verifyEditorAdapterCompliance,
  verifyEditorAdapterComplianceAsync,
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

test("Phase 1 high-level client, broker, and diagnostics handle snapshots, ref actions, ELEMENT_STALE, and cancellable page.wait", async (t) => {
  const diagnostics: ClientDiagnosticEvent[] = []
  let screenshotFails = false
  const harness = createMemoryBridgeHarness({
    timeoutMs: 3_000,
    brokerOverrides: {
      capturePage: async () => {
        if (screenshotFails) throw new Error("transient capture failure")
        return { dataUrl: "data:image/jpeg;base64,AAAA", mimeType: "image/jpeg", width: 800, height: 600 }
      },
    },
  })
  t.after(() => harness.close())

  let observeCount = 0
  let staleRef = false
  let waitSignalAborted: boolean
  let releasePendingWait: (() => void) | undefined
  harness.attachAgent({
    read: () => ({ title: "Phase 1", url: `${harness.origin}/`, selection: "" }),
    observe(_signal, options) {
      observeCount++
      return {
        page: { title: "Phase 1", url: `${harness.origin}/`, selection: "" },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        sensitiveFields: false,
        ...(options?.includeSnapshot
          ? {
              snapshot: {
                snapshotId: `snapshot_${observeCount}`,
                truncated: false,
                suppressedCount: 1,
                elements: [
                  {
                    ref: "e1",
                    role: "button",
                    name: "Run",
                    bounds: { x: 10, y: 10, width: 80, height: 30 },
                  },
                  {
                    ref: "e2",
                    role: "textbox",
                    name: "Query",
                    bounds: { x: 10, y: 50, width: 200, height: 30 },
                  },
                ].slice(0, options.maxElements ?? 120),
              },
            }
          : {}),
      }
    },
    action(action) {
      if (action.action === "click" && "target" in action) {
        if (staleRef) throw new BridgeError("ELEMENT_STALE", "Snapshot element is stale; observe again")
        return { accepted: true, action: "click", ref: action.target.ref }
      }
      if (action.action === "type" && action.target) {
        return { accepted: true, action: "type", ref: action.target.ref }
      }
      return { accepted: true, action: action.action }
    },
    async wait(condition, signal) {
      if (condition.kind === "text" && condition.text === "Immediate") {
        return { matched: true, elapsedMs: 12 }
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new BridgeError("TIMEOUT", "Wait condition timed out")),
          condition.timeoutMs ?? 200,
        )
        const onAbort = () => {
          waitSignalAborted = true
          clearTimeout(timer)
          reject(new BridgeError("CANCELLED", "Request cancelled"))
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        releasePendingWait = () => {
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
          resolve({ matched: true, elapsedMs: 50 })
        }
      })
    },
  })

  const raw = createClient({
    connect: () => {
      const pair = createMemoryPortPair()
      harness.broker.attach(pair.server, harness.webSender, true)
      return pair.client
    },
    timeoutMs: 3_000,
    onDiagnostic: (event) => {
      diagnostics.push(event)
    },
  })
  t.after(() => raw.close())
  const agent = createBrowserAgentClient(raw)
  await harness.approve(raw, ["page.observe", "page.click", "page.type", "page.wait"])

  // 1. Snapshot observation + ref targeting on click and type.
  const obs = await agent.page.observe({ includeScreenshot: true, includeSnapshot: true, maxElements: 2 })
  assert.equal(obs.screenshot?.mimeType, "image/jpeg")
  assert.equal(obs.snapshot?.elements.length, 2)
  assert.equal(obs.snapshot?.suppressedCount, 1)
  const snapshotId = obs.snapshot!.snapshotId

  assert.deepEqual(await agent.page.click({ target: { snapshotId, ref: "e1" } }), {
    accepted: true,
    action: "click",
    ref: "e1",
  })
  assert.deepEqual(await agent.page.type({ target: { snapshotId, ref: "e2" }, text: "hello", replace: true, confirm: true }), {
    accepted: true,
    action: "type",
    ref: "e2",
  })

  // 2. Fallback snapshot still returned even when screenshot capture fails transiently.
  screenshotFails = true
  const fallbackObs = await agent.page.observe({ includeScreenshot: true, includeSnapshot: true, maxElements: 1 })
  assert.equal(fallbackObs.screenshotSuppressedReason, "unavailable")
  assert.equal(fallbackObs.snapshot?.elements.length, 1)
  screenshotFails = false

  // 3. ELEMENT_STALE is classified as conflict + requiresReread and preserved in diagnostics.
  staleRef = true
  let staleErr: unknown
  try {
    await agent.page.click({ target: { snapshotId, ref: "e1" } })
  } catch (error) {
    staleErr = error
  }
  assert(staleErr instanceof BridgeError && staleErr.code === "ELEMENT_STALE")
  assert.deepEqual(classifyBridgeError(staleErr, { method: "page.click" }), {
    category: "conflict",
    code: "ELEMENT_STALE",
    message: "Snapshot element is stale; observe again",
    retryable: false,
    requiresReread: true,
    requiresApproval: false,
  })
  assert(diagnostics.some((event) => event.type === "request" && event.status === "error" && event.code === "ELEMENT_STALE"))

  // 4. page.wait succeeds on match, times out cleanly, cancels via AbortSignal, and aborts on revocation.
  assert.deepEqual(await agent.page.wait({ kind: "text", text: "Immediate", timeoutMs: 500 }), {
    matched: true,
    elapsedMs: 12,
  })
  await assert.rejects(agent.page.wait({ kind: "text", text: "Never", timeoutMs: 120 }), { code: "TIMEOUT" })

  waitSignalAborted = false
  const abortController = new AbortController()
  const cancelledWait = agent.page.wait({ kind: "text", text: "AbortMe", timeoutMs: 2_000 }, { signal: abortController.signal })
  await delay(25)
  abortController.abort()
  await assert.rejects(cancelledWait, { code: "CANCELLED" })
  await delay(25)
  assert.equal(waitSignalAborted, true)

  // Revoking access while page.wait is in flight rejects immediately with NOT_AUTHORIZED.
  const { grants } = await harness.admin.request("access.grants", {})
  assert(grants.length >= 1)
  waitSignalAborted = false
  const revokedWait = agent.page.wait({ kind: "text", text: "WaitUntilRevoked", timeoutMs: 2_500 })
  await delay(25)
  await harness.admin.request("access.revoke", { id: grants[0].id })
  await assert.rejects(revokedWait, { code: "NOT_AUTHORIZED" })
  assert.equal(waitSignalAborted, true)
  releasePendingWait?.()
})

test("Phase 2 controlled multi-tab primitives and dynamic site permissions enforce strict origin isolation and revocation", async (t) => {
  const dynamicOrigin = "https://docs.example.test"
  const privateOrigin = "https://bank.example.test"
  const browserPermitted = new Set<string>(["http://127.0.0.1:3000"])
  let storedDynamicOrigins: string[] = []
  const revokedPatterns: string[] = []
  const focusedTabs: number[] = []
  let nextTabId = 50
  const tabs: Array<{ tabId: number; url?: string; title?: string; active: boolean; windowId?: number }> = [
    { tabId: 7, url: "http://127.0.0.1:3000/extension?secret=1", title: "Local  App", active: true, windowId: 1 },
    { tabId: 8, url: `${dynamicOrigin}/guide?token=abc`, title: "Docs ".repeat(60), active: false, windowId: 1 },
    { tabId: 9, url: `${privateOrigin}/account?pin=9999`, title: "Private Bank", active: false, windowId: 1 },
    { tabId: 10, url: "chrome://settings", title: "Settings", active: false, windowId: 1 },
  ]

  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => browserPermitted.has(origin),
      loadDynamicOrigins: async () => [...storedDynamicOrigins],
      saveDynamicOrigins: async (origins) => {
        storedDynamicOrigins = [...origins]
      },
      revokeOriginPermission: async (origin) => {
        revokedPatterns.push(origin)
        browserPermitted.delete(origin)
      },
      listTabs: async () => tabs.map((tab) => ({ ...tab })),
      focusTab: async (tabId) => {
        focusedTabs.push(tabId)
        for (const tab of tabs) tab.active = tab.tabId === tabId
      },
      openTab: async (url, active) => {
        const tabId = ++nextTabId
        if (active) for (const tab of tabs) tab.active = false
        tabs.push({ tabId, url, title: "Opened", active, windowId: 1 })
        return { tabId }
      },
    },
  })
  t.after(() => harness.close())

  const ui = createBrowserAgentClient(harness.admin)
  const web = createBrowserAgentClient(harness.client())
  await harness.approve(web.raw, ["tabs.read", "tabs.control"])

  // 1. Web cannot access trusted UI site permission controls.
  await assert.rejects(web.sites.list(), { code: "FORBIDDEN" })
  await assert.rejects(web.sites.allow(dynamicOrigin), { code: "FORBIDDEN" })
  await assert.rejects(web.sites.revoke(dynamicOrigin), { code: "FORBIDDEN" })

  // 2. Web tabs.list sees ONLY same-origin tabs with normalized origin and no path/query leakage.
  const webTabs = await web.tabs.list()
  assert.deepEqual(webTabs, {
    tabs: [{ tabId: 7, origin: "http://127.0.0.1:3000", title: "Local App", active: true, windowId: 1 }],
    truncated: false,
  })
  await assert.rejects(web.tabs.focus({ tabId: 8 }), { code: "FORBIDDEN" })
  await assert.rejects(web.tabs.focus({ tabId: 9 }), { code: "FORBIDDEN" })
  await assert.rejects(web.tabs.open({ url: `${dynamicOrigin}/new`, confirm: true }), { code: "FORBIDDEN" })
  assert.deepEqual(focusedTabs, [])

  // Web can open and focus a same-origin tab with confirm=true.
  const webOpened = await web.tabs.open({ url: "http://127.0.0.1:3000/sub", active: false, confirm: true })
  assert.equal(webOpened.accepted, true)
  assert.equal(webOpened.origin, "http://127.0.0.1:3000")
  assert.deepEqual(await web.tabs.focus({ tabId: webOpened.tabId }), {
    accepted: true,
    tabId: webOpened.tabId,
    origin: "http://127.0.0.1:3000",
  })

  // 3. UI dynamic site authorization requires browser permission first.
  await assert.rejects(ui.sites.allow(dynamicOrigin), { code: "FORBIDDEN" })
  browserPermitted.add(dynamicOrigin)
  assert.deepEqual(await ui.sites.allow(dynamicOrigin), { origin: dynamicOrigin, added: true })
  assert.deepEqual(await ui.sites.allow(dynamicOrigin), { origin: dynamicOrigin, added: false })
  assert.deepEqual(storedDynamicOrigins, [dynamicOrigin])
  assert.deepEqual(await ui.sites.list(), {
    staticOrigins: ["http://127.0.0.1:3000"],
    dynamicOrigins: [dynamicOrigin],
  })

  // 4. UI tabs.list now sees static + dynamic origins, truncates long titles, and NEVER exposes unauthorized tabs.
  const uiTabs = await ui.tabs.list()
  assert.equal(
    uiTabs.tabs.some((tab) => tab.origin === privateOrigin || tab.tabId === 10),
    false,
  )
  const docTab = uiTabs.tabs.find((tab) => tab.tabId === 8)
  assert(docTab)
  assert.equal(docTab.origin, dynamicOrigin)
  assert.equal(docTab.title.length, 160)
  assert.deepEqual(await ui.tabs.focus({ tabId: 8 }), { accepted: true, tabId: 8, origin: dynamicOrigin })
  await assert.rejects(ui.tabs.focus({ tabId: 9 }), { code: "FORBIDDEN" })
  await assert.rejects(ui.tabs.open({ url: `${privateOrigin}/x`, confirm: true }), { code: "FORBIDDEN" })

  // 5. Revoking a static origin fails; revoking a dynamic origin persists, removes browser permission, and blocks tab access.
  await assert.rejects(ui.sites.revoke("http://127.0.0.1:3000"), { code: "FORBIDDEN" })
  assert.deepEqual(await ui.sites.revoke(dynamicOrigin), { origin: dynamicOrigin, removed: true })
  assert.deepEqual(storedDynamicOrigins, [])
  assert.deepEqual(revokedPatterns, [dynamicOrigin])
  await assert.rejects(ui.tabs.focus({ tabId: 8 }), { code: "FORBIDDEN" })

  // 6. Error classification treats tab/site mutations as non-retryable on disconnect.
  assert.equal(classifyBridgeError(new BridgeError("DISCONNECTED", "dropped"), { method: "tabs.open" }).retryable, false)
  assert.equal(classifyBridgeError(new BridgeError("DISCONNECTED", "dropped"), { method: "sites.allow" }).retryable, false)
})

test("Phase 3 native host sessions, Pause/Resume takeover, Revoke all, and redacted activity controls", async (t) => {
  const diagnostics: ClientDiagnosticEvent[] = []
  let activeTabId = 7
  const harness = createMemoryBridgeHarness({
    timeoutMs: 2_000,
    brokerOverrides: {
      activeTab: async () => activeTabId,
      nativeCapabilities: ["page.read", "page.wait", "tabs.read"],
      listTabs: async () => [
        { tabId: 7, url: "http://127.0.0.1:3000/page", title: "Allowed", active: true },
        { tabId: 9, url: "https://private.example.test/secret", title: "Private", active: false },
      ],
    },
  })
  t.after(() => harness.close())

  harness.attachAgent({
    read: () => ({ title: "Allowed", url: "http://127.0.0.1:3000/page", selection: "" }),
    async wait(_condition, signal) {
      return await new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new BridgeError("TIMEOUT", "Wait timed out")), 2_000)
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer)
            reject(new BridgeError("CANCELLED", "Cancelled"))
          },
          { once: true },
        )
      })
    },
  })

  // Attach an unauthorized-origin agent on tab 9 to prove native host cannot inspect it.
  harness.attachAgent(
    { read: () => ({ title: "Private", url: "https://private.example.test/secret", selection: "" }) },
    {
      url: "https://private.example.test/secret",
      origin: "https://private.example.test",
      documentId: "document-one",
      documentLifecycle: "active",
      frameId: 0,
      tab: { id: 9, incognito: false },
    },
  )

  const ui = createBrowserAgentClient(harness.admin)
  const webRaw = createClient({
    connect: () => {
      const pair = createMemoryPortPair()
      harness.broker.attach(pair.server, harness.webSender, true)
      return pair.client
    },
    timeoutMs: 2_000,
    onDiagnostic: (event) => {
      diagnostics.push(event)
    },
  })
  t.after(() => webRaw.close())
  const web = createBrowserAgentClient(webRaw)
  await harness.approve(webRaw, ["page.read", "page.wait"])

  const nativePair = createMemoryPortPair()
  harness.broker.attachNative(nativePair.server, "com.example.codex_host")
  const nativeClient = createBrowserAgentClient(createClient({ connect: () => nativePair.client, timeoutMs: 2_000 }))
  t.after(() => nativeClient.close())

  // 1. Native host negotiates context="native", cannot call UI control methods, and respects site boundaries.
  assert.equal((await nativeClient.raw.request("bridge.info", {})).context, "native")
  await assert.rejects(nativeClient.sites.list(), { code: "FORBIDDEN" })
  await assert.rejects(nativeClient.control.state(), { code: "FORBIDDEN" })
  await assert.rejects(nativeClient.control.pause(true), { code: "FORBIDDEN" })
  await assert.rejects(nativeClient.workspace.set("Hijack"), { code: "FORBIDDEN" })
  assert.equal((await nativeClient.page.read()).title, "Allowed")

  activeTabId = 9
  await assert.rejects(nativeClient.page.read(), { code: "FORBIDDEN" })
  activeTabId = 7

  // Default broker without nativeCapabilities fails closed for native hosts.
  const closedHarness = createMemoryBridgeHarness()
  t.after(() => closedHarness.close())
  const closedNativePair = createMemoryPortPair()
  closedHarness.broker.attachNative(closedNativePair.server, "com.example.unconfigured")
  const closedNative = createClient({ connect: () => closedNativePair.client, timeoutMs: 1_000 })
  t.after(() => closedNative.close())
  await assert.rejects(closedNative.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })

  // 2. UI Pause immediately aborts in-flight page.wait with PAUSED and blocks web + native calls.
  const inflightWait = web.page.wait({ kind: "text", text: "Later", timeoutMs: 2_000 })
  await delay(25)
  assert.deepEqual(await ui.control.pause(true), { paused: true })
  await assert.rejects(inflightWait, { code: "PAUSED" })
  await assert.rejects(web.page.read(), { code: "PAUSED" })
  await assert.rejects(nativeClient.page.read(), { code: "PAUSED" })

  assert.deepEqual(classifyBridgeError(new BridgeError("PAUSED", "Paused")), {
    category: "authorization",
    code: "PAUSED",
    message: "Paused",
    retryable: false,
    requiresReread: false,
    requiresApproval: true,
  })
  assert(diagnostics.some((event) => event.type === "request" && event.status === "error" && event.code === "PAUSED"))

  // control.state reports counts and redacted lastActivity without any URLs or payloads.
  const state = await ui.control.state()
  assert.equal(state.paused, true)
  assert.equal(state.activeSessions.web, 1)
  assert.equal(state.activeSessions.native, 1)
  assert.equal(state.activeGrants, 1)
  assert.equal(state.lastActivity?.outcome, "error")
  assert.equal(state.lastActivity?.code, "PAUSED")

  // 3. Resume restores access; Revoke all drops all grants and disconnects web + native while keeping UI connected.
  assert.deepEqual(await ui.control.pause(false), { paused: false })
  assert.equal((await web.page.read()).title, "Allowed")
  assert.equal((await nativeClient.page.read()).title, "Allowed")

  const revoked = await ui.control.revokeAll()
  assert.equal(revoked.revokedGrants, 1)
  assert.equal(revoked.disconnectedSessions, 2)
  const afterRevoke = await ui.control.state()
  assert.equal(afterRevoke.activeGrants, 0)
  assert.equal(afterRevoke.activeSessions.web, 0)
  assert.equal(afterRevoke.activeSessions.native, 0)
  assert(afterRevoke.activeSessions.ui >= 1)
})

test("Pause aborts queued and in-flight page actions with agent.cancel and returns PAUSED", async (t) => {
  const events: string[] = []
  let firstActionStarted!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    firstActionStarted = resolve
  })
  let firstAborted = false
  let secondExecuted = false

  const harness = createMemoryBridgeHarness({ timeoutMs: 2_000 })
  t.after(() => harness.close())

  harness.attachAgent({
    read: () => ({ title: "Action page", url: "http://127.0.0.1:3000/", selection: "" }),
    async action(action, signal) {
      if (action.action === "scroll" && action.deltaY === 100) {
        events.push("first-start")
        firstActionStarted()
        return await new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new BridgeError("TIMEOUT", "Timed out")), 2_000)
          signal?.addEventListener(
            "abort",
            () => {
              firstAborted = true
              events.push("first-abort")
              clearTimeout(timer)
              reject(new BridgeError("CANCELLED", "Cancelled"))
            },
            { once: true },
          )
        })
      }
      if (action.action === "scroll" && action.deltaY === 200) {
        secondExecuted = true
        events.push("second-executed")
      }
      return { accepted: true, action: action.action }
    },
  })

  const ui = createBrowserAgentClient(harness.admin)
  const web = createBrowserAgentClient(harness.client())
  await harness.approve(web.raw, ["page.scroll"])

  const first = web.raw.request("page.scroll", { deltaX: 0, deltaY: 100 })
  await firstStarted
  const second = web.raw.request("page.scroll", { deltaX: 0, deltaY: 200 })
  await delay(15)

  assert.deepEqual(await ui.control.pause(true), { paused: true })
  await assert.rejects(first, { code: "PAUSED" })
  await assert.rejects(second, { code: "PAUSED" })
  await delay(15)
  assert.equal(firstAborted, true)
  assert.equal(secondExecuted, false)
  assert.deepEqual(events, ["first-start", "first-abort"])

  // Resuming permits subsequent actions cleanly without stuck queue tails.
  assert.deepEqual(await ui.control.pause(false), { paused: false })
  const afterResume = await web.raw.request("page.scroll", { deltaX: 0, deltaY: 300 })
  assert.equal(afterResume.accepted, true)
})

test("revokeOriginPatterns scopes revocation to removed origins and falls back for broad patterns", async (t) => {
  const originA = "https://site-a.example"
  const originB = "https://site-b.example"
  const permitted = new Set([originA, originB])
  let dynamicStored: string[] = [originA, originB]

  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      policy: { extensionId: "a".repeat(32), origins: ["http://127.0.0.1:3000"], incognito: false },
      authorizeOrigin: async (origin) => permitted.has(origin),
      loadDynamicOrigins: async () => [...dynamicStored],
      saveDynamicOrigins: async (origins) => {
        dynamicStored = [...origins]
      },
      nativeCapabilities: ["workspace.read"],
    },
  })
  t.after(() => harness.close())

  // Authorize originA/originB as dynamic sites and approve web clients on a separate test policy.
  const webBroker = createMemoryBridgeHarness({
    brokerOverrides: {
      policy: { extensionId: "a".repeat(32), origins: [originA, originB], incognito: false },
      authorizeOrigin: async (origin) => permitted.has(origin),
      nativeCapabilities: ["workspace.read"],
    },
  })
  t.after(() => webBroker.close())

  const senderA = {
    url: `${originA}/`,
    origin: originA,
    documentId: "doc-a",
    documentLifecycle: "active",
    frameId: 0,
    tab: { id: 11, incognito: false },
  }
  const senderB = {
    url: `${originB}/`,
    origin: originB,
    documentId: "doc-b",
    documentLifecycle: "active",
    frameId: 0,
    tab: { id: 12, incognito: false },
  }
  const clientA = webBroker.client(senderA)
  const clientB = webBroker.client(senderB)
  await webBroker.approve(clientA, ["workspace.read"])
  await webBroker.approve(clientB, ["workspace.read"])

  const nativePair = createMemoryPortPair()
  webBroker.broker.attachNative(nativePair.server, "com.example.scoped_host")
  const nativeClient = createClient({ connect: () => nativePair.client, timeoutMs: 1_000 })
  t.after(() => nativeClient.close())
  assert.deepEqual(await nativeClient.request("workspace.get", {}), { name: "Workspace" })

  // Removing site-a must disconnect/revoke site-a only (and prune site-a from dynamicOrigins), preserving site-b and native host.
  const ui = createBrowserAgentClient(harness.admin)
  assert.deepEqual((await ui.sites.list()).dynamicOrigins, [originA, originB])
  permitted.delete(originA)
  await Promise.all([
    harness.broker.revokeOriginPatterns([`${originA}/*`]),
    webBroker.broker.revokeOriginPatterns([`${originA}/*`]),
  ])
  assert.deepEqual((await ui.sites.list()).dynamicOrigins, [originB])
  assert.deepEqual(dynamicStored, [originB])
  assert.deepEqual(await clientB.request("workspace.get", {}), { name: "Workspace" })
  assert.deepEqual(await nativeClient.request("workspace.get", {}), { name: "Workspace" })
  // clientA was disposed by revokeOriginPatterns; a fresh request reconnects only to be denied by origin permission.
  assert.equal(clientA.getState(), "disconnected")
  await assert.rejects(clientA.request("workspace.get", {}), { code: "FORBIDDEN" })

  // Broad pattern (<all_urls>) falls back to full grant revocation.
  await webBroker.broker.revokeOriginPatterns(["<all_urls>"])
  await assert.rejects(clientB.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
})

test("tabs.list and tabs.focus fail closed on cross-origin pendingUrl and return TAB_CHANGED on drift", async (t) => {
  const staticOrigin = "http://127.0.0.1:3000"
  const otherOrigin = "https://other.example"
  let tabs: Array<{ tabId: number; url?: string; pendingUrl?: string; title?: string; active: boolean }> = [
    { tabId: 1, url: `${staticOrigin}/home`, title: "Stable", active: true },
    { tabId: 2, url: "https://private.example/secret", pendingUrl: `${staticOrigin}/handoff`, title: "Racing", active: false },
    { tabId: 3, url: `${staticOrigin}/leaving`, pendingUrl: `${otherOrigin}/next`, title: "Leaving", active: false },
    { tabId: 4, url: "", pendingUrl: `${staticOrigin}/new-tab`, title: "Opening", active: false },
    { tabId: 5, url: `${staticOrigin}/drift`, title: "Drifting", active: false },
  ]
  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      listTabs: async () => tabs.map((tab) => ({ ...tab })),
      focusTab: async (tabId) => {
        if (tabId === 5) {
          tabs = tabs.map((tab) => (tab.tabId === 5 ? { ...tab, url: `${otherOrigin}/redirected`, active: true } : tab))
          return
        }
        tabs = tabs.map((tab) => ({ ...tab, active: tab.tabId === tabId }))
      },
    },
  })
  t.after(() => harness.close())

  const ui = createBrowserAgentClient(harness.admin)
  const listed = await ui.tabs.list()
  assert.deepEqual(
    listed.tabs.map((tab) => tab.tabId),
    [1, 4, 5],
  )
  await assert.rejects(ui.tabs.focus({ tabId: 2 }), { code: "FORBIDDEN" })
  await assert.rejects(ui.tabs.focus({ tabId: 3 }), { code: "FORBIDDEN" })
  assert.deepEqual(await ui.tabs.focus({ tabId: 4 }), { accepted: true, tabId: 4, origin: staticOrigin })
  await assert.rejects(ui.tabs.focus({ tabId: 5 }), { code: "TAB_CHANGED" })
  assert.equal(classifyBridgeError(new BridgeError("TAB_CHANGED", "drifted")).category, "conflict")
})

test("control.pause persists across MV3 broker restarts and corrupted state fails closed", async (t) => {
  let persisted: unknown
  const spawn = () => {
    const h = createMemoryBridgeHarness({
      brokerOverrides: {
        loadGrants: async () => structuredClone(persisted),
        saveGrants: async (value) => {
          persisted = structuredClone(value)
        },
        nativeHosts: { "com.example.persisted": ["workspace.read"] },
      },
    })
    t.after(() => h.close())
    return h
  }

  const first = spawn()
  const web1 = first.client()
  await first.approve(web1, ["workspace.read"])
  assert.deepEqual(await web1.request("workspace.get", {}), { name: "Workspace" })
  assert.deepEqual(await first.admin.request("control.pause", { paused: true }), { paused: true })
  await assert.rejects(web1.request("workspace.get", {}), { code: "PAUSED" })
  first.close()

  // Simulate MV3 Service Worker restart reading the same session storage.
  const second = spawn()
  const web2 = second.client()
  const nativePair = createMemoryPortPair()
  second.broker.attachNative(nativePair.server, "com.example.persisted")
  const native2 = createClient({ connect: () => nativePair.client, timeoutMs: 1_000 })
  t.after(() => native2.close())

  assert.equal((await second.admin.request("control.state", {})).paused, true)
  assert.equal((await second.admin.request("control.state", {})).activeGrants, 1)
  await assert.rejects(web2.request("workspace.get", {}), { code: "PAUSED" })
  await assert.rejects(native2.request("workspace.get", {}), { code: "PAUSED" })

  // Explicit resume persists and restores access across subsequent restart.
  assert.deepEqual(await second.admin.request("control.pause", { paused: false }), { paused: false })
  assert.deepEqual(await web2.request("workspace.get", {}), { name: "Workspace" })
  assert.deepEqual(await native2.request("workspace.get", {}), { name: "Workspace" })
  second.close()

  const third = spawn()
  assert.equal((await third.admin.request("control.state", {})).paused, false)
  assert.deepEqual(await third.client().request("workspace.get", {}), { name: "Workspace" })
  third.close()

  // Corrupted persisted state fails closed for both Web and Native callers.
  persisted = { version: 999, broken: true }
  const corrupted = spawn()
  const corruptNativePair = createMemoryPortPair()
  corrupted.broker.attachNative(corruptNativePair.server, "com.example.persisted")
  const corruptNative = createClient({ connect: () => corruptNativePair.client, timeoutMs: 1_000 })
  t.after(() => corruptNative.close())
  assert.equal((await corrupted.admin.request("control.state", {})).paused, true)
  await assert.rejects(corruptNative.request("workspace.get", {}), { code: "PAUSED" })
  await assert.rejects(corrupted.client().request("workspace.get", {}), { code: "PAUSED" })
})

test("revocation persistence failure fails closed, remains retryable, and supports clearGrants fallback", async (t) => {
  let persisted: unknown
  let failSaves = false
  let clearCalls = 0
  let enableClearFallback = false

  const spawn = () => {
    const h = createMemoryBridgeHarness({
      brokerOverrides: {
        loadGrants: async () => structuredClone(persisted),
        saveGrants: async (value) => {
          if (failSaves) throw new Error("Storage write failure")
          persisted = structuredClone(value)
        },
        ...(enableClearFallback
          ? {
              clearGrants: async () => {
                clearCalls++
                persisted = undefined
              },
            }
          : {}),
        nativeHosts: { "com.example.revoked": ["workspace.read"] },
      },
    })
    t.after(() => h.close())
    return h
  }

  // 1. Without clearGrants: failed revoke blocks live access immediately AND retains the unpersisted grant for retry.
  const first = spawn()
  const web = first.client()
  await first.approve(web, ["workspace.read"])
  const nativePair = createMemoryPortPair()
  first.broker.attachNative(nativePair.server, "com.example.revoked")
  const nativeClient = createClient({ connect: () => nativePair.client, timeoutMs: 1_000 })
  t.after(() => nativeClient.close())

  const grantId = (await first.admin.request("access.grants", {})).grants[0]!.id
  failSaves = true
  await assert.rejects(first.admin.request("access.revoke", { id: grantId }), { code: "INTERNAL" })
  // Live sessions fail closed immediately while storage is out of sync.
  await assert.rejects(web.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
  await assert.rejects(nativeClient.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
  // UI still observes the unpersisted grant instead of falsely reporting 0 grants.
  assert.equal((await first.admin.request("access.grants", {})).grants.length, 1)

  // Storage recovers -> retry clears persisted grants cleanly so restart cannot resurrect them.
  failSaves = false
  assert.deepEqual(await first.admin.request("access.revoke", { id: grantId }), { accepted: true })
  assert.equal((await first.admin.request("access.grants", {})).grants.length, 0)
  first.close()

  const afterRetry = spawn()
  await assert.rejects(afterRetry.client().request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
  afterRetry.close()

  // 2. With clearGrants fallback: control.revokeAll succeeds via clearGrants even when saveGrants fails.
  enableClearFallback = true
  const second = spawn()
  await second.approve(second.client(), ["workspace.read"])
  failSaves = true
  const revoked = await second.admin.request("control.revokeAll", {})
  assert.equal(revoked.revokedGrants, 1)
  assert.equal(clearCalls, 1)
  second.close()

  failSaves = false
  const afterClear = spawn()
  await assert.rejects(afterClear.client().request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
})

test("sites.revoke and revokeOriginPatterns abort in-flight native page.wait and page.click on revoked origins", async (t) => {
  const dynOrigin = "https://dyn-native.example"
  let dynamicStored: string[] = [dynOrigin]
  const permitted = new Set(["http://127.0.0.1:3000", dynOrigin])
  let waitAborted = false
  let clickAborted = false
  let waitStarted!: () => void
  const waitStartedPromise = new Promise<void>((resolve) => {
    waitStarted = resolve
  })
  let clickStarted!: () => void
  const clickStartedPromise = new Promise<void>((resolve) => {
    clickStarted = resolve
  })

  const harness = createMemoryBridgeHarness({
    timeoutMs: 2_000,
    brokerOverrides: {
      activeTab: async () => 9,
      preparePage: async () => "doc-dyn",
      authorizeOrigin: async (origin) => permitted.has(origin),
      loadDynamicOrigins: async () => [...dynamicStored],
      saveDynamicOrigins: async (origins) => {
        dynamicStored = [...origins]
      },
      nativeHosts: { "com.example.dyn": ["page.wait", "page.click", "page.read"] },
    },
  })
  t.after(() => harness.close())

  harness.attachAgent(
    {
      read: () => ({ title: "Dynamic", url: `${dynOrigin}/`, selection: "" }),
      wait: (_condition, signal) =>
        new Promise((_resolve, reject) => {
          waitStarted()
          const timer = setTimeout(() => reject(new BridgeError("TIMEOUT", "Timed out")), 2_000)
          signal?.addEventListener(
            "abort",
            () => {
              waitAborted = true
              clearTimeout(timer)
              reject(new BridgeError("CANCELLED", "Cancelled"))
            },
            { once: true },
          )
        }),
      action: (_action, signal) =>
        new Promise((_resolve, reject) => {
          clickStarted()
          const timer = setTimeout(() => reject(new BridgeError("TIMEOUT", "Timed out")), 2_000)
          signal?.addEventListener(
            "abort",
            () => {
              clickAborted = true
              clearTimeout(timer)
              reject(new BridgeError("CANCELLED", "Cancelled"))
            },
            { once: true },
          )
        }),
    },
    {
      url: `${dynOrigin}/`,
      origin: dynOrigin,
      documentId: "doc-dyn",
      documentLifecycle: "active",
      frameId: 0,
      tab: { id: 9, incognito: false },
    },
  )

  const nativePair = createMemoryPortPair()
  harness.broker.attachNative(nativePair.server, "com.example.dyn")
  const nativeClient = createClient({ connect: () => nativePair.client, timeoutMs: 2_000 })
  t.after(() => nativeClient.close())

  // 1. sites.revoke aborts in-flight native page.wait and rejects with NOT_AUTHORIZED.
  const inflightWait = nativeClient.request("page.wait", { kind: "text", text: "Done", timeoutMs: 2_000 })
  await waitStartedPromise
  await harness.admin.request("sites.revoke", { origin: dynOrigin })
  await assert.rejects(inflightWait, { code: "NOT_AUTHORIZED" })
  await delay(15)
  assert.equal(waitAborted, true)

  // 2. Re-allow dynamic origin, then revokeOriginPatterns aborts in-flight native page.click.
  await harness.admin.request("sites.allow", { origin: dynOrigin })
  const inflightClick = nativeClient.request("page.click", { x: 10, y: 10 })
  await clickStartedPromise
  permitted.delete(dynOrigin)
  await harness.broker.revokeOriginPatterns([`${dynOrigin}/*`])
  await assert.rejects(inflightClick, { code: "NOT_AUTHORIZED" })
  await delay(15)
  assert.equal(clickAborted, true)
})

test("control.pause blocks an approved editor write during prepare before commit is dispatched", async (t) => {
  const origin = "http://127.0.0.1:3000"
  let prepareStarted!: () => void
  const prepareStartedPromise = new Promise<void>((resolve) => {
    prepareStarted = resolve
  })
  let releasePrepare!: () => void
  const releasePreparePromise = new Promise<void>((resolve) => {
    releasePrepare = resolve
  })
  let commitCalled = false

  const digest = async (salt: string, parts: (string | number)[]) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([salt, ...parts])))
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
  }

  const descriptor = {
    id: "pause-editor",
    version: 1,
    origins: [origin],
    capabilities: ["editor.state.read", "editor.content.insert"] as const,
    maxInputChars: 128,
    maxOutputChars: 128,
  }

  const harness = createMemoryBridgeHarness({
    timeoutMs: 3_000,
    brokerOverrides: {
      editor: {
        descriptors: [descriptor],
        async invoke(op) {
          const rev = await digest(op.salt, ["revision", op.reference.instanceId, "hello"])
          const sel = await digest(op.salt, ["selection", rev, 5, 5, ""])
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
            return { revision: rev, selectionFingerprint: sel, start: 5, end: 5 }
          }
          if ("phase" in op && op.phase === "prepare") {
            prepareStarted()
            await releasePreparePromise
            const after = "hello" + op.write.text
            const nextRevision = await digest(op.salt, ["revision", op.reference.instanceId, after])
            const nextSelection = await digest(op.salt, ["selection", nextRevision, after.length, after.length, ""])
            return { before: "hello", start: 5, end: 5, nextRevision, nextSelection }
          }
          throw new Error("Unexpected editor op")
        },
      },
    },
  })
  t.after(() => harness.close())

  harness.attachAgent({
    read: () => ({ title: "Editor", url: `${origin}/`, selection: "" }),
    editorIdentity: () => ({ id: "pause-editor", version: 1, instance: "inst1" }),
    editorCommit: () => {
      commitCalled = true
      throw new BridgeError("INTERNAL", "Commit must not run after pause")
    },
  })

  const web = harness.client()
  await harness.approve(web, ["editor.state.read", "editor.content.insert"])
  const state = await web.request("editor.state.read", {})

  const writePromise = web.request("editor.content.insert", {
    reference: state.reference,
    content: { format: "text", value: " world" },
    expectedRevision: state.revision,
    confirm: true,
  })

  // Wait for pending write approval and approve it.
  let pendingId: string | undefined
  for (let i = 0; i < 30 && !pendingId; i++) {
    pendingId = (await harness.admin.request("editor.write.pending", {})).writes[0]?.id
    if (!pendingId) await delay(10)
  }
  assert.ok(pendingId, "Expected pending editor write approval")
  await harness.admin.request("editor.write.decide", { id: pendingId, allow: true })

  // Pause while prepare is in flight (after approval, before commit dispatch).
  await prepareStartedPromise
  await harness.admin.request("control.pause", { paused: true })
  releasePrepare()

  await assert.rejects(writePromise, { code: "PAUSED" })
  assert.equal(commitCalled, false)
  assert.equal(web.isEditorOutcomeUnknown(state.reference), false)
})

test("page privacy policy scales beyond 4096 elements, returns indeterminate when truncated, and ignores script/hidden text", () => {
  // 1. Clean 5,000-element DOM no longer triggers the old 4096 fail-closed cliff.
  const makeSimpleEl = (tagName: string, textContent: string | null, attrs: Record<string, string> = {}): PageElementLike => ({
    tagName,
    textContent,
    hasAttribute: (name) => Object.hasOwn(attrs, name),
    getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name]! : null),
    closest: () => null,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 120, height: 32, right: 130, bottom: 42 }),
  })
  const elements = Array.from({ length: 5_000 }, (_, i) =>
    i === 0 ? makeSimpleEl("BUTTON", "Open details") : makeSimpleEl("DIV", i === 4_999 ? "Loaded ok" : "row"),
  )
  const largeDoc: PageDocumentLike = {
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "*" ? elements : sel.includes("button") ? [elements[0]!] : []),
  }
  const defaultPolicy = createPagePrivacyPolicy()
  assert.equal(defaultPolicy.hasSensitiveContent(largeDoc), false)
  assert.equal(defaultPolicy.collectInteractiveSnapshot(largeDoc, { snapshotId: "snap_large_01" }).snapshot.elements.length, 1)
  assert.equal(defaultPolicy.evaluateVisibleNonSensitiveText(largeDoc, "Loaded ok"), "found")
  assert.equal(defaultPolicy.evaluateVisibleNonSensitiveText(largeDoc, "Still loading"), "not-found")

  // 2. When scan budget IS exceeded (or document is sensitive), evaluateVisibleNonSensitiveText returns "indeterminate"
  //    so negative waits (present=false) never falsely succeed.
  const tightPolicy = createPagePrivacyPolicy({ maxScannedElements: 100 })
  assert.equal(tightPolicy.hasSensitiveContent(largeDoc), true)
  assert.equal(tightPolicy.evaluateVisibleNonSensitiveText(largeDoc, "Still loading"), "indeterminate")
  assert.equal(tightPolicy.hasVisibleNonSensitiveText(largeDoc, "Loaded ok"), false)

  const sensitiveDocPolicy = createPagePrivacyPolicy({ isSensitiveDocument: () => true })
  assert.equal(sensitiveDocPolicy.evaluateVisibleNonSensitiveText(largeDoc, "Missing"), "indeterminate")

  // 3. Visible text matching ignores <script>, <style>, [hidden], and sensitive descendants on both real childNodes trees and flat mocks.
  const textNode = (value: string, parent: PageElementLike | null = null): PageNodeLike => ({
    nodeType: 3,
    parentElement: parent,
    nodeValue: value,
    textContent: value,
  })
  const scriptEl: PageElementLike & PageNodeLike = {
    nodeType: 1,
    parentElement: null,
    tagName: "SCRIPT",
    textContent: "only-in-script-tag",
    childNodes: [textNode("only-in-script-tag")],
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  }
  const hiddenEl: PageElementLike & PageNodeLike = {
    nodeType: 1,
    parentElement: null,
    tagName: "DIV",
    textContent: "hidden-banner",
    childNodes: [textNode("hidden-banner")],
    hasAttribute: (n) => n === "hidden",
    getAttribute: (n) => (n === "hidden" ? "" : null),
    closest: () => null,
  }
  const editorEl: PageElementLike & PageNodeLike = {
    nodeType: 1,
    parentElement: null,
    tagName: "TEXTAREA",
    textContent: "private-editor-draft",
    childNodes: [textNode("private-editor-draft")],
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  }
  const visibleSpan: PageElementLike & PageNodeLike = {
    nodeType: 1,
    parentElement: null,
    tagName: "SPAN",
    textContent: "Ready to proceed",
    childNodes: [textNode("Ready to proceed")],
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  }
  const bodyEl: PageElementLike & PageNodeLike = {
    nodeType: 1,
    parentElement: null,
    tagName: "BODY",
    textContent: "only-in-script-tag hidden-banner private-editor-draft Ready to proceed",
    childNodes: [scriptEl, hiddenEl, editorEl, visibleSpan],
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
  }
  scriptEl.parentElement = bodyEl
  hiddenEl.parentElement = bodyEl
  editorEl.parentElement = bodyEl
  visibleSpan.parentElement = bodyEl

  const richDoc: PageDocumentLike = {
    activeElement: null,
    body: bodyEl,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "*" ? [bodyEl, scriptEl, hiddenEl, editorEl, visibleSpan] : []),
  }
  const editorAwarePolicy = createPagePrivacyPolicy({
    isSensitiveElement: (el) => el === editorEl,
  })
  assert.equal(editorAwarePolicy.evaluateVisibleNonSensitiveText(richDoc, "Ready to proceed"), "found")
  assert.equal(editorAwarePolicy.evaluateVisibleNonSensitiveText(richDoc, "only-in-script-tag"), "not-found")
  assert.equal(editorAwarePolicy.evaluateVisibleNonSensitiveText(richDoc, "hidden-banner"), "not-found")
  assert.equal(editorAwarePolicy.evaluateVisibleNonSensitiveText(richDoc, "private-editor-draft"), "not-found")
  // Protected editor also suppresses sensitive document checks and selection reads (S-05).
  assert.equal(editorAwarePolicy.hasSensitiveContent(richDoc), true)
  assert.equal(
    editorAwarePolicy.readSafeSelection(richDoc, {
      anchorNode: editorEl,
      focusNode: editorEl,
      toString: () => "private-editor-draft",
    }),
    "",
  )

  // Flat mock without childNodes (body + script only) also rejects script-only text.
  const flatBody = makeSimpleEl("BODY", "flat-script-only")
  const flatScript = makeSimpleEl("SCRIPT", "flat-script-only")
  const flatDoc: PageDocumentLike = {
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "*" ? [flatBody, flatScript] : []),
  }
  assert.equal(defaultPolicy.evaluateVisibleNonSensitiveText(flatDoc, "flat-script-only"), "not-found")
})

test("agent observations cannot smuggle screenshots and combined screenshot+snapshot overflow degrades to too-large", async (t) => {
  const sampleShot = {
    dataUrl: "data:image/jpeg;base64,YWJj",
    width: 800,
    height: 600,
    pixelRatio: 1,
    mimeType: "image/jpeg" as const,
  }
  const baseObs: AgentPageObservation = {
    page: { title: "Demo", url: "http://127.0.0.1:3000/", selection: "" },
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    sensitiveFields: false,
  }

  // 1. Protocol decoders reject agent screenshots and contradictory sensitive/suppressed screenshots (S-04).
  assert.throws(() => decodeAgentObservation({ ...baseObs, screenshot: sampleShot }), { code: "PROTOCOL" })
  assert.throws(() => decodeAgentObservation({ ...baseObs, screenshotSuppressedReason: "unavailable" }), { code: "PROTOCOL" })
  assert.throws(() => decodeObservation({ ...baseObs, sensitiveFields: true, screenshot: sampleShot }), { code: "PROTOCOL" })
  assert.throws(
    () => decodeObservation({ ...baseObs, screenshot: sampleShot, screenshotSuppressedReason: "sensitive-fields" }),
    { code: "PROTOCOL" },
  )

  // 2. Custom agent attempting to return a screenshot under includeScreenshot=false is rejected, never forwarded.
  const smuggleHarness = createMemoryBridgeHarness({ timeoutMs: 2_000 })
  t.after(() => smuggleHarness.close())
  smuggleHarness.attachAgent({
    read: () => baseObs.page,
    observe: () => ({ ...baseObs, screenshot: sampleShot }) as unknown as AgentPageObservation,
  })
  const smuggleClient = smuggleHarness.client()
  await smuggleHarness.approve(smuggleClient, ["page.observe"])
  await assert.rejects(smuggleClient.request("page.observe", { includeScreenshot: false }), { code: "PROTOCOL" })

  // 3. Valid screenshot + valid large snapshot whose combined envelope exceeds MAX_BYTES cleanly degrades to too-large (R-04).
  const bigSnapshot = {
    snapshotId: "snap_overflow_01",
    truncated: false,
    suppressedCount: 0,
    elements: Array.from({ length: 120 }, (_, i) => ({
      ref: `e${i + 1}`,
      role: "button",
      name: `${i + 1}：${"确认执行复杂页面交互按钮描述".repeat(8)}`.slice(0, 120),
      bounds: { x: 10, y: i * 32, width: 200, height: 28 },
    })),
  }
  const bigShotDataUrl = `data:image/jpeg;base64,${"A".repeat(99_000)}`
  const overflowHarness = createMemoryBridgeHarness({
    timeoutMs: 2_000,
    brokerOverrides: {
      capturePage: async () => ({ dataUrl: bigShotDataUrl, mimeType: "image/jpeg", width: 800, height: 600 }),
    },
  })
  t.after(() => overflowHarness.close())
  overflowHarness.attachAgent({
    read: () => baseObs.page,
    observe: (_signal, opts) => ({
      ...baseObs,
      ...(opts?.includeSnapshot ? { snapshot: bigSnapshot } : {}),
    }),
  })
  const overflowClient = overflowHarness.client()
  await overflowHarness.approve(overflowClient, ["page.observe"])

  // Snapshot alone succeeds cleanly.
  const snapOnly = await overflowClient.request("page.observe", { includeScreenshot: false, includeSnapshot: true })
  assert.equal(snapOnly.snapshot?.elements.length, 120)

  // Combined screenshot + snapshot exceeds MAX_BYTES and degrades cleanly to "too-large" while keeping snapshot intact.
  const degraded = await overflowClient.request("page.observe", { includeScreenshot: true, includeSnapshot: true })
  assert.equal(degraded.screenshot, undefined)
  assert.equal(degraded.screenshotSuppressedReason, "too-large")
  assert.equal(degraded.snapshot?.elements.length, 120)
})

test("unified tab scheduler serializes web/UI actions, navigation, tab focus, and editor commits on the same tab (R-01, R-02)", async (t) => {
  const origin = "http://127.0.0.1:3000"
  let activeActions = 0
  let maxConcurrent = 0
  const timeline: string[] = []

  const harness = createMemoryBridgeHarness({
    timeoutMs: 3_000,
    brokerOverrides: {
      listTabs: async () => [{ tabId: 7, url: `${origin}/`, title: "Tab 7", active: true }],
      focusTab: async () => {
        activeActions++
        maxConcurrent = Math.max(maxConcurrent, activeActions)
        timeline.push("focus-start")
        await delay(20)
        timeline.push("focus-end")
        activeActions--
      },
      navigatePage: async () => {
        activeActions++
        maxConcurrent = Math.max(maxConcurrent, activeActions)
        timeline.push("nav-start")
        await delay(20)
        timeline.push("nav-end")
        activeActions--
      },
    },
  })
  t.after(() => harness.close())

  harness.attachAgent({
    read: () => ({ title: "Tab 7", url: `${origin}/`, selection: "" }),
    async action(act) {
      activeActions++
      maxConcurrent = Math.max(maxConcurrent, activeActions)
      timeline.push(`${act.action}-start`)
      await delay(25)
      timeline.push(`${act.action}-end`)
      activeActions--
      return { accepted: true, action: act.action }
    },
  })

  const web = harness.client()
  await harness.approve(web, ["page.click", "page.navigate", "tabs.control"])

  // Fire Web click, UI click, Web navigate, and UI tabs.focus concurrently on tab 7.
  const results = await Promise.all([
    web.request("page.click", { x: 10, y: 10 }),
    harness.admin.request("page.click", { x: 20, y: 20 }),
    web.request("page.navigate", { url: `${origin}/next`, confirm: true }),
    harness.admin.request("tabs.focus", { tabId: 7 }),
  ])
  assert.equal(results.length, 4)
  assert.equal(
    maxConcurrent,
    1,
    `Expected strict per-tab serialization, got maxConcurrent=${maxConcurrent}: ${timeline.join(",")}`,
  )
  // Every start must be immediately followed by its own end before the next operation starts.
  for (let i = 0; i < timeline.length; i += 2) {
    assert.equal(timeline[i]!.replace("-start", ""), timeline[i + 1]!.replace("-end", ""))
  }
})

test("access.ensure rejects immediately with NOT_AUTHORIZED when denied instead of waiting until timeout (R-03)", async (t) => {
  const harness = createMemoryBridgeHarness({ timeoutMs: 2_000 })
  t.after(() => harness.close())

  const web = createBrowserAgentClient(harness.client())
  const startedAt = Date.now()
  const ensurePromise = web.access.ensure(["page.read"], { timeoutMs: 5_000 })

  let requestId: string | undefined
  for (let i = 0; i < 30 && !requestId; i++) {
    requestId = (await harness.admin.request("access.pending", {})).requests[0]?.id
    if (!requestId) await delay(10)
  }
  assert.ok(requestId, "Expected pending access request")
  assert.deepEqual(await harness.admin.request("access.decide", { id: requestId, allow: false }), { accepted: false })

  await assert.rejects(ensurePromise, { code: "NOT_AUTHORIZED" })
  assert(Date.now() - startedAt < 2_000, "access.ensure should fail promptly on denial rather than timing out")

  // A subsequent request from the same session still succeeds cleanly once approved.
  const retryEnsure = web.access.ensure(["page.read"], { timeoutMs: 2_000 })
  let retryId: string | undefined
  for (let i = 0; i < 30 && !retryId; i++) {
    retryId = (await harness.admin.request("access.pending", {})).requests[0]?.id
    if (!retryId) await delay(10)
  }
  assert.ok(retryId)
  await harness.admin.request("access.decide", { id: retryId, allow: true })
  assert.deepEqual(await retryEnsure, ["page.read"])
})

test("multiple extension UI clients receive v1-compatible grantRevision updates and allowScreenshots=false suppresses capture (U-01, S-06, M-02)", async (t) => {
  const dynOrigin = "https://sync-ui.example"
  let dynamicStored: string[] = []
  let captureCalls = 0
  const harness = createMemoryBridgeHarness({
    timeoutMs: 2_000,
    brokerOverrides: {
      allowScreenshots: false,
      capturePage: async () => {
        captureCalls++
        return { dataUrl: "data:image/jpeg;base64,YWJj", mimeType: "image/jpeg" }
      },
      authorizeOrigin: async () => true,
      loadDynamicOrigins: async () => [...dynamicStored],
      saveDynamicOrigins: async (origins) => {
        dynamicStored = [...origins]
      },
    },
  })
  t.after(() => harness.close())

  // Attach a second extension UI client (for example popup + options open simultaneously).
  const ui2 = harness.client({ id: harness.extensionId, url: `chrome-extension://${harness.extensionId}/index.html` }, false)
  const snapshots: Array<Record<string, unknown>> = []
  const stopSub = ui2.subscribe("access", (value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      snapshots.push(value as Record<string, unknown>)
    }
  })
  t.after(stopSub)

  for (let i = 0; i < 30 && snapshots.length === 0; i++) await delay(15)
  // Strict v1 wire compatibility: UI access snapshot contains ONLY pending, grants, grantRevision.
  assert.deepEqual(Object.keys(snapshots[0]!).sort(), ["grantRevision", "grants", "pending"])
  const initialRev = Number(snapshots.at(-1)?.grantRevision ?? -1)
  assert(initialRev >= 0)

  // Pause from UI #1 bumps grantRevision on UI #2 so it refreshes control.state.
  await harness.admin.request("control.pause", { paused: true })
  for (let i = 0; i < 30 && Number(snapshots.at(-1)?.grantRevision ?? -1) <= initialRev; i++) await delay(15)
  const afterPauseRev = Number(snapshots.at(-1)?.grantRevision ?? -1)
  assert(afterPauseRev > initialRev)
  assert.equal((await ui2.request("control.state", {})).paused, true)
  await harness.admin.request("control.pause", { paused: false })
  for (let i = 0; i < 30 && Number(snapshots.at(-1)?.grantRevision ?? -1) <= afterPauseRev; i++) await delay(15)
  const afterResumeRev = Number(snapshots.at(-1)?.grantRevision ?? -1)
  assert(afterResumeRev > afterPauseRev)

  // Dynamic site allow/revoke from UI #1 bumps grantRevision on UI #2 so it refreshes sites.list.
  await harness.admin.request("sites.allow", { origin: dynOrigin })
  for (let i = 0; i < 30 && Number(snapshots.at(-1)?.grantRevision ?? -1) <= afterResumeRev; i++) await delay(15)
  const afterAllowRev = Number(snapshots.at(-1)?.grantRevision ?? -1)
  assert(afterAllowRev > afterResumeRev)
  assert.deepEqual((await ui2.request("sites.list", {})).dynamicOrigins, [dynOrigin])

  await harness.admin.request("sites.revoke", { origin: dynOrigin })
  for (let i = 0; i < 30 && Number(snapshots.at(-1)?.grantRevision ?? -1) <= afterAllowRev; i++) await delay(15)
  assert(Number(snapshots.at(-1)?.grantRevision ?? -1) > afterAllowRev)
  assert.deepEqual((await ui2.request("sites.list", {})).dynamicOrigins, [])

  // allowScreenshots=false suppresses screenshot capture without calling capturePage (S-06).
  harness.attachAgent({
    read: () => ({ title: "Safe", url: "http://127.0.0.1:3000/", selection: "" }),
    observe: () => ({
      page: { title: "Safe", url: "http://127.0.0.1:3000/", selection: "" },
      viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
      sensitiveFields: false,
    }),
  })
  const web = harness.client()
  await harness.approve(web, ["page.observe"])
  const obs = await web.request("page.observe", { includeScreenshot: true })
  assert.equal(obs.screenshot, undefined)
  assert.equal(obs.screenshotSuppressedReason, "unavailable")
  assert.equal(captureCalls, 0)
})

test("MCP server emits native image blocks for screenshots, fits 128 KiB bridge observations, and aligns URL schemas (A-04, F-04, F-06)", async () => {
  // 1. Unified URL schema pattern matches isBrowserNavigationUrl across navigate & tabs.open including port bounds.
  const tools = createMcpBrowserAgentTools()
  const navPattern = String(tools.find((t) => t.name === "browser_page_navigate")?.inputSchema.properties.url?.pattern)
  const openPattern = String(tools.find((t) => t.name === "browser_tabs_open")?.inputSchema.properties.url?.pattern)
  assert.equal(navPattern, openPattern)
  const regex = new RegExp(navPattern)
  for (const sample of [
    "https://example.test:0",
    "https://example.test:0443",
    "https://example.test:/path",
    "https://example.test:443",
    "https://example.test:65535",
    "https://example.test:65536",
    "https://example.test:99999",
    "https://example.test/a\u00a0b",
    "https://example.test/a\u00a0",
    "https://example.test/a\u0085b",
    "https://example.test/a\u009fb",
    "https://example.test/%C2%A0",
    "https://[::1]:3000/path",
    "https://user:pass@example.test/",
  ]) {
    assert.equal(regex.test(sample), isBrowserNavigationUrl(sample), `Schema/runtime mismatch for ${sample}`)
  }
  assert.equal(isBrowserNavigationUrl("https://example.test:/path"), false)
  assert.equal(isBrowserNavigationUrl("https://example.test/a\u00a0b"), false)
  assert.equal(isBrowserNavigationUrl("https://example.test/a\u00a0"), false)
  assert.equal(isBrowserNavigationUrl("https://example.test/a\u0085b"), false)
  assert.equal(isBrowserNavigationUrl("https://example.test/a\u009fb"), false)
  assert.equal(isBrowserNavigationUrl("https://example.test/%C2%A0"), true)

  // Semantic JSON Schema evaluator verifying click & wait oneOf/not/pattern rules against runtime validation (R-06).
  const evalSchema = (schema: Record<string, unknown>, value: unknown): boolean => {
    if ("const" in schema && value !== schema.const) return false
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false
    if (schema.type === "string") {
      if (typeof value !== "string") return false
      if (typeof schema.minLength === "number" && value.length < schema.minLength) return false
      if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false
      if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) return false
    } else if (schema.type === "number" || schema.type === "integer") {
      if (typeof value !== "number" || !Number.isFinite(value)) return false
      if (schema.type === "integer" && !Number.isInteger(value)) return false
      if (typeof schema.minimum === "number" && value < schema.minimum) return false
      if (typeof schema.maximum === "number" && value > schema.maximum) return false
    } else if (schema.type === "boolean") {
      if (typeof value !== "boolean") return false
    } else if (schema.type === "object" || schema.properties || schema.required) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false
      const rec = value as Record<string, unknown>
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
      if (schema.additionalProperties === false && Object.keys(rec).some((k) => !(k in props))) return false
      if (Array.isArray(schema.required) && schema.required.some((k) => !(String(k) in rec))) return false
      for (const [k, sub] of Object.entries(props)) {
        if (k in rec && !evalSchema(sub, rec[k])) return false
      }
    }
    if (schema.not && evalSchema(schema.not as Record<string, unknown>, value)) return false
    if (Array.isArray(schema.anyOf) && !schema.anyOf.some((sub) => evalSchema(sub as Record<string, unknown>, value)))
      return false
    if (
      Array.isArray(schema.oneOf) &&
      schema.oneOf.filter((sub) => evalSchema(sub as Record<string, unknown>, value)).length !== 1
    )
      return false
    return true
  }

  const clickSchema = tools.find((t) => t.name === "browser_page_click")!.inputSchema as unknown as Record<string, unknown>
  const target = { snapshotId: "snap_valid_1", ref: "e1" }
  for (const [candidate, expected] of [
    [{ x: 10, y: 20 }, true],
    [{ target }, true],
    [{ target, confirm: true }, true],
    [{ x: 10 }, false],
    [{ y: 20 }, false],
    [{}, false],
    [{ x: 10, y: 20, target }, false],
    [{ x: 10, target }, false],
  ] as const) {
    assert.equal(evalSchema(clickSchema, candidate), expected, `clickSchema mismatch for ${JSON.stringify(candidate)}`)
  }

  const waitSchema = tools.find((t) => t.name === "browser_page_wait")!.inputSchema as unknown as Record<string, unknown>
  for (const [candidate, expected] of [
    [{ kind: "text", text: "Ready" }, true],
    [{ kind: "text", text: "\nReady" }, true],
    [{ kind: "text", text: " \r\nReady" }, true],
    [{ kind: "text", text: "Ready\n" }, true],
    [{ kind: "text", text: "Ready", present: false, timeoutMs: 500 }, true],
    [{ kind: "text", text: " " }, false],
    [{ kind: "text", text: "\t\n" }, false],
    [{ kind: "text", text: "\n  \r\n" }, false],
    [{ kind: "text" }, false],
    [{ kind: "text", text: "Ready", ref: "e1" }, false],
    [{ kind: "ref", snapshotId: "snap_valid_1", ref: "e1", state: "enabled" }, true],
    [{ kind: "ref", snapshotId: "snap_valid_1", ref: "e1" }, false],
    [{ kind: "ref", snapshotId: "snap_valid_1", ref: "e1", state: "enabled", text: "Ready" }, false],
    [{ kind: "ref", snapshotId: "snap_valid_1", ref: "e1", state: "enabled", present: true }, false],
  ] as const) {
    assert.equal(evalSchema(waitSchema, candidate), expected, `waitSchema mismatch for ${JSON.stringify(candidate)}`)
  }

  // OpenAI function calling forbids top-level `oneOf` / `not` / `anyOf` / `allOf` combinators on `parameters`,
  // while MCP tools retain the full JSON Schema constraints.
  const openAiTools = createOpenAiBrowserAgentTools()
  assert.equal(openAiTools.length, tools.length)
  for (const tool of openAiTools) {
    const params = tool.function.parameters as unknown as Record<string, unknown>
    assert.equal(params.type, "object")
    assert.equal("oneOf" in params, false, `OpenAI tool ${tool.function.name} must not emit top-level oneOf`)
    assert.equal("not" in params, false, `OpenAI tool ${tool.function.name} must not emit top-level not`)
    assert.equal("anyOf" in params, false, `OpenAI tool ${tool.function.name} must not emit top-level anyOf`)
    assert.equal("allOf" in params, false, `OpenAI tool ${tool.function.name} must not emit top-level allOf`)
  }
  assert(tools.find((t) => t.name === "browser_page_click")?.inputSchema.oneOf?.length === 2)
  assert(tools.find((t) => t.name === "browser_page_wait")?.inputSchema.oneOf?.length === 2)
  assert(Boolean(tools.find((t) => t.name === "browser_page_scroll")?.inputSchema.not))

  // 2. Valid ~129.7 KiB Port observation succeeds through MCP and returns native MCP image + text content blocks.
  const payload = {
    page: { title: "Demo", url: "https://example.test/", selection: "" },
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    sensitiveFields: false,
    screenshot: {
      dataUrl: `data:image/jpeg;base64,${"A".repeat(99_000)}`,
      width: 1280,
      height: 800,
      pixelRatio: 1,
      mimeType: "image/jpeg" as const,
    },
    snapshot: {
      snapshotId: "snap_mcp_128k",
      truncated: false,
      suppressedCount: 0,
      elements: Array.from({ length: 120 }, (_, i) => ({
        ref: `e${i + 1}`,
        role: "button",
        name: `Action button item #${i + 1} with realistic label text padding here`,
        bounds: { x: 10, y: i * 20, width: 140, height: 30 },
      })),
    },
  }
  const bridgeEnvelope = { v: 1, kind: "result", id: "x".repeat(80), value: payload }
  assert.equal(boundedJson(bridgeEnvelope), true)
  const server = createMcpBrowserAgentServer(async () => payload)
  const response = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true, includeSnapshot: true } },
  })
  assert.equal(response?.result?.isError, false)
  const content = response?.result?.content as Array<Record<string, unknown>>
  assert.equal(content.length, 2)
  assert.equal(content[0]?.type, "text")
  const parsedMeta = JSON.parse(String(content[0]?.text)) as Record<string, unknown>
  assert.equal((parsedMeta.screenshot as Record<string, unknown>).dataUrl, undefined)
  assert.equal((parsedMeta.screenshot as Record<string, unknown>).width, 1280)
  assert.equal(content[1]?.type, "image")
  assert.equal(content[1]?.mimeType, "image/jpeg")
  assert.equal(content[1]?.data, "A".repeat(99_000))
})

test("bridge.info stays v1-exact, bridge.capabilities discovers runtime support, and compliance checks catch sync+async closures (M-02, A-03, F-01, F-02, F-04)", async (t) => {
  const origin = "http://127.0.0.1:3000"
  const descriptor = {
    id: "scoped-editor",
    version: 1,
    origins: [origin],
    capabilities: ["editor.state.read", "editor.selection.read"] as const,
    maxInputChars: 128,
    maxOutputChars: 128,
  }
  const harness = createMemoryBridgeHarness({
    brokerOverrides: {
      nativeHosts: { "com.example.narrow": ["workspace.read", "page.read", "editor.state.read"] },
      editor: {
        descriptors: [descriptor],
        invoke: async () => ({}),
      },
    },
  })
  t.after(() => harness.close())

  // Strict v1 backwards compatibility: bridge.info returns exact 4 v1 keys; non-UI access snapshot has only ["capabilities"].
  const webClient = harness.client()
  const webInfo = await webClient.request("bridge.info", {})
  assert.deepEqual(Object.keys(webInfo).sort(), ["context", "epoch", "instance", "version"])
  const webSnapshots: Array<Record<string, unknown>> = []
  const stopWebSub = webClient.subscribe("access", (value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) webSnapshots.push(value as Record<string, unknown>)
  })
  t.after(stopWebSub)
  for (let i = 0; i < 30 && webSnapshots.length === 0; i++) await delay(15)
  assert.deepEqual(Object.keys(webSnapshots[0]!), ["capabilities"])

  // Web session discovers exact editor capabilities registered for its origin via bridge.capabilities.
  const webCaps = (await webClient.request("bridge.capabilities", {})).capabilities
  assert(webCaps.includes("editor.state.read"))
  assert(webCaps.includes("editor.selection.read"))
  assert(!webCaps.includes("editor.content.insert"))
  assert(!webCaps.includes("tabs.read"))
  assert(!webCaps.includes("page.navigate"))

  // Native host session never advertises editor.* (which broker forbids for non-web contexts) and intersects with nativeHosts.
  const nativePair = createMemoryPortPair()
  harness.broker.attachNative(nativePair.server, "com.example.narrow")
  const nativeClient = createClient({ connect: () => nativePair.client, timeoutMs: 1_000 })
  t.after(() => nativeClient.close())
  const nativeCaps = (await nativeClient.request("bridge.capabilities", {})).capabilities
  assert.deepEqual(nativeCaps, ["workspace.read", "page.read"])

  // Tool factories and MCP server snapshot capabilities so caller mutation cannot desync tools/list and tools/call (F-04).
  const mutableCaps = [...nativeCaps]
  const filteredMcp = createMcpBrowserAgentTools({ capabilities: mutableCaps })
  const filteredOpenAi = createOpenAiBrowserAgentTools({ capabilities: mutableCaps })
  const filteredLc = createLangChainBrowserAgentTools(async () => ({}), { capabilities: mutableCaps })
  assert.deepEqual(
    filteredMcp.map((tool) => tool.name),
    ["browser_bridge_info", "browser_workspace_get", "browser_page_read"],
  )
  assert.equal(filteredOpenAi.length, 3)
  assert.equal(filteredLc.length, 3)

  const mcpServer = createMcpBrowserAgentServer((method, params, opts) => nativeClient.request(method, params as never, opts), {
    capabilities: mutableCaps,
  })
  mutableCaps.push("editor.state.read")
  assert.equal(mcpServer.listTools().length, 3)
  const blockedEditor = await mcpServer.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "browser_editor_state_read", arguments: {} },
  })
  assert.equal(blockedEditor?.result?.isError, true)
  assert.equal(JSON.parse(String((blockedEditor?.result?.content as Array<{ text: string }>)[0]?.text)).code, "UNSUPPORTED")

  // verifyEditorAdapterCompliance and Async reject mainWorld functions that capture outer module helpers even behind expiry checks (A-03b, F-01, F-02).
  const outerHelper = () => ({ error: "DOCUMENT_CHANGED" })
  assert.throws(
    () =>
      verifyEditorAdapterCompliance({
        descriptor,
        mainWorldMethods: [
          { name: "editor.state.read", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
          { name: "editor.selection.read", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
        ],
        identity: () => ({ id: descriptor.id, version: descriptor.version, instance: "inst1" }),
        mainWorld(operation) {
          if (operation.expiresAt < Date.now()) return null
          return outerHelper()
        },
      }),
    /self-contained/,
  )
  await assert.rejects(
    verifyEditorAdapterComplianceAsync({
      descriptor,
      mainWorldMethods: [
        { name: "editor.state.read", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
        { name: "editor.selection.read", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
      ],
      identity: () => ({ id: descriptor.id, version: descriptor.version, instance: "inst1" }),
      async mainWorld(operation) {
        if (operation.expiresAt < Date.now()) return null
        return outerHelper()
      },
    }),
    /self-contained/,
  )
})

test("sites.revoke aborts in-flight native page.read, page.observe, page.navigate, and tabs.open without running side effects (M-03)", async (t) => {
  const dynOrigin = "https://revoke-all-native.example"
  let dynamicStored: string[] = [dynOrigin]
  let navigateCalls = 0
  let openTabCalls = 0
  const pendingAuthResolvers: Array<() => void> = []
  let holdAuth = false

  const harness = createMemoryBridgeHarness({
    timeoutMs: 3_000,
    brokerOverrides: {
      activeTab: async () => 11,
      preparePage: async () => "doc-native-11",
      authorizeOrigin: async () => {
        if (holdAuth) {
          await new Promise<void>((resolve) => pendingAuthResolvers.push(resolve))
        }
        return true
      },
      loadDynamicOrigins: async () => [...dynamicStored],
      saveDynamicOrigins: async (origins) => {
        dynamicStored = [...origins]
      },
      navigatePage: async () => {
        navigateCalls++
      },
      openTab: async () => {
        openTabCalls++
        return { tabId: 99 }
      },
      nativeHosts: {
        "com.example.all": ["page.read", "page.observe", "page.navigate", "tabs.control"],
      },
    },
  })
  t.after(() => harness.close())

  harness.attachAgent(
    {
      read: () => ({ title: "Dynamic", url: `${dynOrigin}/`, selection: "" }),
      observe: () => ({
        page: { title: "Dynamic", url: `${dynOrigin}/`, selection: "" },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        sensitiveFields: false,
      }),
    },
    {
      url: `${dynOrigin}/`,
      origin: dynOrigin,
      documentId: "doc-native-11",
      documentLifecycle: "active",
      frameId: 0,
      tab: { id: 11, incognito: false },
    },
  )

  const nativePair = createMemoryPortPair()
  harness.broker.attachNative(nativePair.server, "com.example.all")
  const nativeClient = createClient({ connect: () => nativePair.client, timeoutMs: 2_500 })
  t.after(() => nativeClient.close())
  await nativeClient.connect()

  // Hold authorizeOrigin across all 4 native calls, revoke the dynamic origin, then release authorizeOrigin.
  holdAuth = true
  const readReq = nativeClient.request("page.read", {})
  const obsReq = nativeClient.request("page.observe", { includeScreenshot: false })
  const navReq = nativeClient.request("page.navigate", { url: `${dynOrigin}/next`, confirm: true })
  const openReq = nativeClient.request("tabs.open", { url: `${dynOrigin}/tab`, confirm: true })

  for (let i = 0; i < 40 && pendingAuthResolvers.length < 4; i++) await delay(10)
  assert.equal(pendingAuthResolvers.length, 4)

  assert.deepEqual(await harness.admin.request("sites.revoke", { origin: dynOrigin }), {
    origin: dynOrigin,
    removed: true,
  })
  while (pendingAuthResolvers.length) pendingAuthResolvers.shift()!()

  await assert.rejects(readReq, { code: "NOT_AUTHORIZED" })
  await assert.rejects(obsReq, { code: "NOT_AUTHORIZED" })
  await assert.rejects(navReq, { code: "NOT_AUTHORIZED" })
  await assert.rejects(openReq, { code: "NOT_AUTHORIZED" })
  assert.equal(navigateCalls, 0)
  assert.equal(openTabCalls, 0)
})

test("multi-grant revoke persistence failure falls back to clearGrants and dynamic site revoke retries cleanly across restart (M-04)", async (t) => {
  const dynOrigin = "https://retry-dyn.example"
  let persistedGrants: unknown
  let persistedDynamic: string[] = [dynOrigin]
  let failGrantSaves = false
  let failDynamicSaves = false
  let clearGrantCalls = 0
  let revokePermissionCalls = 0

  const spawn = () => {
    const h = createMemoryBridgeHarness({
      brokerOverrides: {
        loadGrants: async () => structuredClone(persistedGrants),
        saveGrants: async (value) => {
          if (failGrantSaves) throw new Error("Grant storage failure")
          persistedGrants = structuredClone(value)
        },
        clearGrants: async () => {
          clearGrantCalls++
          persistedGrants = undefined
        },
        authorizeOrigin: async () => true,
        loadDynamicOrigins: async () => [...persistedDynamic],
        saveDynamicOrigins: async (origins) => {
          if (failDynamicSaves) throw new Error("Dynamic origin storage failure")
          persistedDynamic = [...origins]
        },
        revokeOriginPermission: async () => {
          revokePermissionCalls++
        },
      },
    })
    t.after(() => h.close())
    return h
  }

  // 1. Two grants exist -> revoking one when saveGrants fails uses clearGrants fallback so restart cannot resurrect it.
  const senderA = {
    url: "http://127.0.0.1:3000/",
    origin: "http://127.0.0.1:3000",
    documentId: "doc-a",
    documentLifecycle: "active" as const,
    frameId: 0,
    tab: { id: 7, incognito: false },
  }
  const senderB = {
    url: "http://127.0.0.1:3000/",
    origin: "http://127.0.0.1:3000",
    documentId: "doc-b",
    documentLifecycle: "active" as const,
    frameId: 0,
    tab: { id: 8, incognito: false },
  }
  const first = spawn()
  const web1 = first.client(senderA)
  const web2 = first.client(senderB)
  await first.approve(web1, ["workspace.read"])
  await first.approve(web2, ["workspace.read"])
  const allGrants = (await first.admin.request("access.grants", {})).grants
  assert.equal(allGrants.length, 2)

  failGrantSaves = true
  await first.admin.request("access.revoke", { id: allGrants[0]!.id })
  assert.equal(clearGrantCalls, 1)
  first.close()

  failGrantSaves = false
  const restarted = spawn()
  await assert.rejects(restarted.client(senderA).request("workspace.get", {}), {
    code: "NOT_AUTHORIZED",
  })

  // 2. Dynamic site revoke storage failure blocks live access, remains retryable, calls revokeOriginPermission, and persists across restart.
  failDynamicSaves = true
  await assert.rejects(restarted.admin.request("sites.revoke", { origin: dynOrigin }), { code: "INTERNAL" })
  assert.equal(revokePermissionCalls, 0)

  failDynamicSaves = false
  assert.deepEqual(await restarted.admin.request("sites.revoke", { origin: dynOrigin }), {
    origin: dynOrigin,
    removed: true,
  })
  assert.equal(revokePermissionCalls, 1)
  restarted.close()

  const afterDynRestart = spawn()
  assert.deepEqual((await afterDynRestart.admin.request("sites.list", {})).dynamicOrigins, [])
})

test("access.ensure never resolves from pre-revocation cached snapshot and queued tabs.focus aborts across pause+resume (M-05, M-07)", async (t) => {
  const origin = "http://127.0.0.1:3000"
  let focusCalls = 0
  let releaseBlocker!: () => void
  const blocker = new Promise<void>((resolve) => {
    releaseBlocker = resolve
  })
  let blockerStarted!: () => void
  const blockerStartedPromise = new Promise<void>((resolve) => {
    blockerStarted = resolve
  })

  const harness = createMemoryBridgeHarness({
    timeoutMs: 3_000,
    brokerOverrides: {
      listTabs: async () => [{ tabId: 7, url: `${origin}/`, title: "Tab 7", active: true }],
      focusTab: async () => {
        focusCalls++
      },
    },
  })
  t.after(() => harness.close())

  harness.attachAgent({
    read: () => ({ title: "Tab 7", url: `${origin}/`, selection: "" }),
    async action(act) {
      blockerStarted()
      await blocker
      return { accepted: true, action: act.action }
    },
  })

  // 1. Cached subscription snapshot must NOT falsely resolve access.ensure right after revocation (M-05).
  const rawWeb = harness.client()
  const web = createBrowserAgentClient(rawWeb)
  await harness.approve(rawWeb, ["workspace.read", "tabs.control"])

  let sawGranted = false
  const stopKeepSub = rawWeb.subscribe("access", (snap) => {
    if (snap && typeof snap === "object" && !Array.isArray(snap) && Array.isArray(snap.capabilities)) {
      if (snap.capabilities.includes("workspace.read")) sawGranted = true
    }
  })
  t.after(stopKeepSub)
  for (let i = 0; i < 30 && !sawGranted; i++) await delay(15)
  assert.equal(sawGranted, true)

  const grantId = (await harness.admin.request("access.grants", {})).grants[0]!.id
  await harness.admin.request("access.revoke", { id: grantId })

  // Immediately invoke ensure within the 100ms coalesced event window while client still holds the old cached snapshot.
  let settledEarly = false
  const ensurePromise = web.access.ensure(["workspace.read"], { timeoutMs: 2_000 }).then((caps) => {
    settledEarly = true
    return caps
  })
  await delay(30)
  assert.equal(settledEarly, false, "access.ensure must not resolve from stale pre-revocation cached snapshot")
  const pending = (await harness.admin.request("access.pending", {})).requests
  assert.equal(pending.length, 1)
  await harness.admin.request("access.decide", { id: pending[0]!.id, allow: true })
  assert.deepEqual(await ensurePromise, ["workspace.read"])

  // 2. Queued tabs.focus aborted by pause must NOT execute after resume (M-07).
  await harness.approve(rawWeb, ["tabs.control"])
  const uiClick = harness.admin.request("page.click", { x: 10, y: 10 })
  await blockerStartedPromise
  const queuedFocus = rawWeb.request("tabs.focus", { tabId: 7 })
  await delay(20)
  await harness.admin.request("control.pause", { paused: true })
  await harness.admin.request("control.pause", { paused: false })
  releaseBlocker()
  await uiClick
  await assert.rejects(queuedFocus, { code: "PAUSED" })
  assert.equal(focusCalls, 0)
})

test("evaluateVisibleNonSensitiveText blocks direct text in sensitive shadow hosts and returns indeterminate on text-node budget exhaustion (M-06)", () => {
  const mkNode = (text: string): PageNodeLike => ({
    nodeType: 3,
    nodeValue: text,
    textContent: text,
    parentElement: null,
  })
  const mkEl = (
    tagName: string,
    attrs: Record<string, string> = {},
    children: PageNodeLike[] = [],
    shadowRoot?: {
      host?: PageElementLike
      childNodes?: Iterable<PageNodeLike>
      querySelector: (s: string) => PageElementLike | null
      querySelectorAll: (s: string) => Iterable<PageElementLike>
    },
  ): PageElementLike & PageNodeLike => {
    const el: PageElementLike & PageNodeLike = {
      nodeType: 1,
      nodeValue: null,
      textContent: null,
      parentElement: null,
      tagName,
      children: children.filter((n) => n.nodeType === 1) as unknown as PageElementLike[],
      childNodes: children,
      shadowRoot: shadowRoot as PageElementLike["shadowRoot"],
      getAttribute: (name) => attrs[name] ?? null,
      hasAttribute: (name) => Object.hasOwn(attrs, name),
      closest: (sel) =>
        sel.includes("data-browser-client-sensitive") && Object.hasOwn(attrs, "data-browser-client-sensitive") ? el : null,
    }
    if (shadowRoot) shadowRoot.host = el
    return el
  }

  // 1. Sensitive shadow host containing a direct Text node in its shadowRoot must NEVER leak via evaluateVisibleNonSensitiveText.
  const secretShadow = {
    childNodes: [mkNode("SHADOW-HOST-SECRET")],
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  const secretHost = mkEl("DIV", { "data-browser-client-sensitive": "" }, [], secretShadow)
  const safeSpan = mkEl("SPAN", {}, [mkNode("Public text")])
  const body1 = mkEl("BODY", {}, [secretHost, safeSpan])
  const doc1: PageDocumentLike = {
    activeElement: null,
    body: body1,
    querySelector: () => null,
    querySelectorAll: () => [body1, secretHost, safeSpan],
  }
  const policy1 = createPagePrivacyPolicy()
  assert.equal(policy1.evaluateVisibleNonSensitiveText(doc1, "SHADOW-HOST-SECRET"), "not-found")
  assert.equal(policy1.evaluateVisibleNonSensitiveText(doc1, "Public text"), "found")

  // 2. Exhausting text-node scan budget (maxScannedElements * 2) returns "indeterminate", never "not-found".
  const manyTextNodes: PageNodeLike[] = Array.from({ length: 30 }, (_, i) => mkNode(`chunk-${i} `))
  manyTextNodes.push(mkNode("LATE-TARGET"))
  const body2 = mkEl("BODY", {}, manyTextNodes)
  const doc2: PageDocumentLike = {
    activeElement: null,
    body: body2,
    querySelector: () => null,
    querySelectorAll: () => [body2],
  }
  const policy2 = createPagePrivacyPolicy({ maxScannedElements: 5 })
  assert.equal(policy2.evaluateVisibleNonSensitiveText(doc2, "LATE-TARGET"), "indeterminate")
})

test("Codex round-4 edge cases: tabs.list revocation, cross-site pending permission revoke, immediate post-approve revoke, and pre-dispatch pause guard", async (t) => {
  // 1. Native tabs.list aborted when dynamic origin is revoked mid-authorizeOrigin (M-03).
  const dynA = "https://site-a.example"
  const dynB = "https://site-b.example"
  let storedDynamic = [dynA]
  let failSaveDyn = false
  let revokedPermOrigins: string[] = []
  let holdTabsAuth = false
  let releaseTabsAuth!: () => void
  const tabsAuthHeld = new Promise<void>((resolve) => {
    releaseTabsAuth = resolve
  })
  let enteredTabsAuth!: () => void
  const tabsAuthEntered = new Promise<void>((resolve) => {
    enteredTabsAuth = resolve
  })

  const h1 = createMemoryBridgeHarness({
    timeoutMs: 2_500,
    brokerOverrides: {
      listTabs: async () => [{ tabId: 42, url: `${dynA}/`, title: "Secret A", active: true }],
      authorizeOrigin: async (target) => {
        if (holdTabsAuth && target === dynA) {
          enteredTabsAuth()
          await tabsAuthHeld
        }
        return true
      },
      loadDynamicOrigins: async () => [...storedDynamic],
      saveDynamicOrigins: async (origins) => {
        if (failSaveDyn) throw new Error("Dynamic save failed")
        storedDynamic = [...origins]
      },
      revokeOriginPermission: async (origin) => {
        revokedPermOrigins.push(origin)
      },
      nativeHosts: { "com.example.tabs": ["tabs.read"] },
    },
  })
  t.after(() => h1.close())

  const nativePair = createMemoryPortPair()
  h1.broker.attachNative(nativePair.server, "com.example.tabs")
  const nativeClient = createClient({ connect: () => nativePair.client, timeoutMs: 2_000 })
  t.after(() => nativeClient.close())
  await nativeClient.connect()

  holdTabsAuth = true
  const listReq = nativeClient.request("tabs.list", {})
  await tabsAuthEntered
  await h1.admin.request("sites.revoke", { origin: dynA })
  releaseTabsAuth()
  await assert.rejects(listReq, { code: "NOT_AUTHORIZED" })
  holdTabsAuth = false

  // 2. Dynamic revoke of A fails save -> sites.allow(B) succeeds -> retry sites.revoke(A) still revokes Chrome permission (M-04).
  revokedPermOrigins = []
  await h1.admin.request("sites.allow", { origin: dynA })
  failSaveDyn = true
  await assert.rejects(h1.admin.request("sites.revoke", { origin: dynA }), { code: "INTERNAL" })
  assert.deepEqual(revokedPermOrigins, [])
  failSaveDyn = false
  await h1.admin.request("sites.allow", { origin: dynB })
  assert.deepEqual(await h1.admin.request("sites.revoke", { origin: dynA }), { origin: dynA, removed: true })
  assert.deepEqual(revokedPermOrigins, [dynA])

  // 3. Approve then immediately revoke -> access.status reports expired, never stale granted (M-05).
  const webRaw = h1.client()
  const reqRes = await webRaw.request("access.request", { capabilities: ["workspace.read"] })
  assert.equal(reqRes.status, "pending")
  await h1.admin.request("access.decide", { id: reqRes.id, allow: true })
  assert.deepEqual(await webRaw.request("access.status", { id: reqRes.id }), { id: reqRes.id, status: "granted" })
  await h1.admin.request("access.revoke", { id: reqRes.id })
  assert.deepEqual(await webRaw.request("access.status", { id: reqRes.id }), { id: reqRes.id, status: "expired" })

  // 4. Web tabs.focus paused+resumed during handle() authorizeOrigin await rejects with PAUSED without running focusTab (M-07).
  let holdWebAuth = false
  let enteredWebAuth!: () => void
  const webAuthEntered = new Promise<void>((resolve) => {
    enteredWebAuth = resolve
  })
  let releaseWebAuth!: () => void
  const webAuthHeld = new Promise<void>((resolve) => {
    releaseWebAuth = resolve
  })
  let focusCalls = 0
  const h2 = createMemoryBridgeHarness({
    timeoutMs: 2_500,
    brokerOverrides: {
      listTabs: async () => [{ tabId: 7, url: "http://127.0.0.1:3000/", title: "Home", active: true }],
      focusTab: async () => {
        focusCalls++
      },
      authorizeOrigin: async () => {
        if (holdWebAuth) {
          enteredWebAuth()
          await webAuthHeld
        }
        return true
      },
    },
  })
  t.after(() => h2.close())
  const web2 = h2.client()
  await h2.approve(web2, ["tabs.control"])

  holdWebAuth = true
  const focusReq = web2.request("tabs.focus", { tabId: 7 })
  await webAuthEntered
  await h2.admin.request("control.pause", { paused: true })
  await h2.admin.request("control.pause", { paused: false })
  holdWebAuth = false
  releaseWebAuth()
  await assert.rejects(focusReq, { code: "PAUSED" })
  assert.equal(focusCalls, 0)
})

test("broker makes workspace callbacks optional (B-01) and dom-agent mounts reusable isolated DOM handlers (D-02)", async (t) => {
  // 1. Broker without workspace/setWorkspace omits workspace.read from bridge.capabilities and fails UNSUPPORTED cleanly.
  const extensionId = "b".repeat(32)
  const origin = "http://127.0.0.1:3000"
  const broker = createBroker({
    instance: extensionId,
    policy: { extensionId, origins: [origin], incognito: false },
    loadGrants: async () => undefined,
    saveGrants: async () => undefined,
    activeTab: async () => 1,
    preparePage: async () => "doc-1",
    authorizeOrigin: async () => true,
  })
  t.after(() => broker.close())

  const uiPair = createMemoryPortPair()
  broker.attach(uiPair.server, { id: extensionId, url: `chrome-extension://${extensionId}/options.html` }, false)
  const uiClient = createClient({ connect: () => uiPair.client, timeoutMs: 1_500 })
  t.after(() => uiClient.close())

  const webPair = createMemoryPortPair()
  broker.attach(
    webPair.server,
    {
      url: `${origin}/`,
      origin,
      documentId: "doc-1",
      documentLifecycle: "active",
      frameId: 0,
      tab: { id: 1, incognito: false },
    },
    true,
  )
  const webClient = createClient({ connect: () => webPair.client, timeoutMs: 1_500 })
  t.after(() => webClient.close())

  const webCaps = (await webClient.request("bridge.capabilities", {})).capabilities
  assert(!webCaps.includes("workspace.read"))
  assert(webCaps.includes("page.observe"))
  const filteredMcp = createMcpBrowserAgentTools({ capabilities: webCaps })
  assert(!filteredMcp.some((tool) => tool.name === "browser_workspace_get"))

  await assert.rejects(webClient.request("access.request", { capabilities: ["workspace.read"] }), { code: "UNSUPPORTED" })
  await assert.rejects(webClient.request("workspace.get", {}), { code: "UNSUPPORTED" })
  await assert.rejects(webClient.request("workspace.set", { name: "Nope" }), { code: "FORBIDDEN" })
  await assert.rejects(uiClient.request("workspace.get", {}), { code: "UNSUPPORTED" })
  await assert.rejects(uiClient.request("workspace.set", { name: "Nope" }), { code: "UNSUPPORTED" })

  // Non-workspace capabilities still approve and work normally.
  const req = await webClient.request("access.request", { capabilities: ["page.read"] })
  assert.equal(req.status, "pending")
  await uiClient.request("access.decide", { id: req.id, allow: true })
  assert.deepEqual(await webClient.request("access.status", { id: req.id }), { id: req.id, status: "granted" })

  // 2. Reusable dom-agent subpath: createDomPageHandlers + mountDomPageAgent singleton & teardown.
  class FakeElement {
    tagName: string
    isConnected = true
    children: FakeElement[] = []
    childNodes: unknown[] = []
    parentElement: FakeElement | null = null
    constructor(tagName: string) {
      this.tagName = tagName
    }
    getAttribute() {
      return null
    }
    hasAttribute() {
      return false
    }
    closest() {
      return null
    }
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 100, height: 30 }
    }
  }
  const protectedEditor = new FakeElement("TEXTAREA")
  const listeners = new Map<string, Set<unknown>>()
  const prevGlobals = {
    Element: (globalThis as Record<string, unknown>).Element,
    document: (globalThis as Record<string, unknown>).document,
    window: (globalThis as Record<string, unknown>).window,
    location: (globalThis as Record<string, unknown>).location,
  }
  t.after(() => {
    for (const [key, val] of Object.entries(prevGlobals)) {
      if (val === undefined) delete (globalThis as Record<string, unknown>)[key]
      else (globalThis as Record<string, unknown>)[key] = val
    }
  })
  Object.assign(globalThis, {
    Element: FakeElement,
    location: { origin, pathname: "/demo" },
    window: {
      innerWidth: 1024,
      innerHeight: 768,
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      getSelection: () => null,
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
      addEventListener: (name: string, fn: unknown) => {
        const set = listeners.get(name) ?? new Set()
        set.add(fn)
        listeners.set(name, set)
      },
      removeEventListener: (name: string, fn: unknown) => {
        listeners.get(name)?.delete(fn)
      },
    },
    document: {
      title: "DOM Agent Demo",
      activeElement: null,
      elementFromPoint: () => protectedEditor,
      querySelector: () => null,
      querySelectorAll: () => [protectedEditor],
    },
  })

  const handlers = createDomPageHandlers({
    isProtectedTarget: (el) => el === protectedEditor,
  })
  assert.deepEqual(handlers.read(), { title: "DOM Agent Demo", url: `${origin}/demo`, selection: "" })
  const obs = handlers.observe(undefined, { includeSnapshot: true })
  assert.equal(obs.sensitiveFields, true)
  assert.equal(obs.snapshot?.elements.length, 0)
  assert.throws(() => handlers.action({ action: "click", x: 15, y: 25 }), { code: "CONFIRMATION_REQUIRED" })

  let connectCount = 0
  const key = `__testDomAgent_${Date.now()}`
  const mounted1 = mountDomPageAgent({
    globalKey: key,
    connect: () => {
      connectCount++
      return createMemoryPortPair().client
    },
    autoConnectOrigins: [origin],
  })
  const mounted2 = mountDomPageAgent({
    globalKey: key,
    connect: () => {
      connectCount++
      return createMemoryPortPair().client
    },
    autoConnectOrigins: [origin],
  })
  assert.equal(mounted1, mounted2)
  assert.equal(connectCount, 1)
  mounted1.close()
  assert.equal((globalThis as Record<string, unknown>)[key], undefined)
})

test("broker serializes sites.allow permission rollback and preserves preexisting or concurrently committed sibling origins (S-08)", async (t) => {
  // 1. Pre-existing permission (rollbackPermissionOnFailure omitted) is NOT revoked on save failure,
  //    whereas newly granted permission (rollbackPermissionOnFailure: true) IS revoked when unshared.
  const permittedHosts = new Set<string>(["https://preexisting.example", "https://new-fail.example"])
  const revoked: string[] = []
  const harness1 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => permittedHosts.has(new URL(origin).origin),
      saveDynamicOrigins: async () => {
        throw new Error("Simulated storage failure")
      },
      revokeOriginPermission: async (origin) => {
        revoked.push(origin)
        permittedHosts.delete(new URL(origin).origin)
      },
    },
  })
  t.after(() => harness1.close())
  await assert.rejects(harness1.admin.request("sites.allow", { origin: "https://preexisting.example" }), {
    code: "INTERNAL",
  })
  assert.deepEqual(revoked, [])
  assert.equal(permittedHosts.has("https://preexisting.example"), true)

  await assert.rejects(
    harness1.admin.request("sites.allow", { origin: "https://new-fail.example", rollbackPermissionOnFailure: true }),
    { code: "INTERNAL" },
  )
  assert.deepEqual(revoked, ["https://new-fail.example"])
  assert.equal(permittedHosts.has("https://new-fail.example"), false)

  // 2. Interleaved concurrency (Order A: Page B commits first -> Page A fails on sibling port -> permission stays intact).
  const hostPattern = (origin: string) => {
    const u = new URL(origin)
    return `${u.protocol}//${u.hostname}/*`
  }
  const heldPatterns2 = new Set<string>(["https://race.example/*"])
  const revoked2: string[] = []
  let saved2: string[] = []
  let releaseSaveB!: () => void
  let markSaveBStarted!: () => void
  const waitSaveBStarted = new Promise<void>((resolve) => {
    markSaveBStarted = resolve
  })
  const saveBGate = new Promise<void>((resolve) => {
    releaseSaveB = resolve
  })
  const harness2 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => heldPatterns2.has(hostPattern(origin)),
      saveDynamicOrigins: async (origins) => {
        if (origins.includes("https://race.example:9443") && !origins.includes("https://race.example:8443")) {
          markSaveBStarted()
          await saveBGate
          saved2 = [...origins]
          return
        }
        throw new Error("Simulated Page A write failure")
      },
      revokeOriginPermission: async (origin) => {
        revoked2.push(origin)
        heldPatterns2.delete(hostPattern(origin))
      },
    },
  })
  t.after(() => harness2.close())
  const reqB = harness2.admin.request("sites.allow", {
    origin: "https://race.example:9443",
    rollbackPermissionOnFailure: true,
  })
  await waitSaveBStarted
  const reqA = harness2.admin.request("sites.allow", {
    origin: "https://race.example:8443",
    rollbackPermissionOnFailure: true,
  })
  releaseSaveB()
  assert.deepEqual(await reqB, { origin: "https://race.example:9443", added: true })
  await assert.rejects(reqA, { code: "INTERNAL" })
  assert.deepEqual(revoked2, [])
  assert.equal(heldPatterns2.has("https://race.example/*"), true)
  assert.deepEqual(saved2, ["https://race.example:9443"])

  // 3. Interleaved concurrency (Order B: Page A fails & rolls back first -> Page B checks authorizeOrigin -> clean FORBIDDEN).
  const heldPatterns3 = new Set<string>(["https://race2.example/*"])
  const revoked3: string[] = []
  let markSaveAStarted!: () => void
  const waitSaveAStarted = new Promise<void>((resolve) => {
    markSaveAStarted = resolve
  })
  let releaseSaveA!: () => void
  const saveAGate = new Promise<void>((resolve) => {
    releaseSaveA = resolve
  })
  const harness3 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => heldPatterns3.has(hostPattern(origin)),
      saveDynamicOrigins: async (origins) => {
        if (origins.includes("https://race2.example:8443")) {
          markSaveAStarted()
          await saveAGate
          throw new Error("Simulated Page A failure first")
        }
      },
      revokeOriginPermission: async (origin) => {
        revoked3.push(origin)
        heldPatterns3.delete(hostPattern(origin))
      },
    },
  })
  t.after(() => harness3.close())
  const reqA3 = harness3.admin.request("sites.allow", {
    origin: "https://race2.example:8443",
    rollbackPermissionOnFailure: true,
  })
  await waitSaveAStarted
  const reqB3 = harness3.admin.request("sites.allow", {
    origin: "https://race2.example:9443",
    rollbackPermissionOnFailure: true,
  })
  releaseSaveA()
  await assert.rejects(reqA3, { code: "INTERNAL" })
  await assert.rejects(reqB3, { code: "FORBIDDEN" })
  assert.deepEqual(revoked3, ["https://race2.example:8443"])
  assert.equal(heldPatterns3.has("https://race2.example/*"), false)

  // 4. authorizeOrigin throwing inside broker triggers rollback when rollbackPermissionOnFailure=true.
  const revoked4: string[] = []
  const harness4 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async () => {
        throw new Error("permissions.contains failed")
      },
      revokeOriginPermission: async (origin) => {
        revoked4.push(origin)
      },
    },
  })
  t.after(() => harness4.close())
  await assert.rejects(
    harness4.admin.request("sites.allow", { origin: "https://auth-err.example", rollbackPermissionOnFailure: true }),
    { code: "INTERNAL" },
  )
  assert.deepEqual(revoked4, ["https://auth-err.example"])

  // 5. Split regular + incognito contexts sharing chrome.permissions & chrome.storage.local keys:
  //    Regular broker A starts saving -> Incognito broker B commits sibling port to :private ->
  //    Broker A fails & revoker inspects BOTH :regular and :private keys -> shared host permission stays intact.
  const sharedStorage: Record<string, string[]> = {
    "bridge:dynamic-origins:v1:regular": [],
    "bridge:dynamic-origins:v1:private": [],
  }
  const sharedPatterns = new Set<string>(["https://split.example/*"])
  const splitRevoker = async (origin: string) => {
    const pattern = hostPattern(origin)
    for (const key of ["bridge:dynamic-origins:v1:regular", "bridge:dynamic-origins:v1:private"] as const) {
      if (sharedStorage[key].some((item) => hostPattern(item) === pattern)) return
    }
    sharedPatterns.delete(pattern)
  }
  let markSplitAStarted!: () => void
  const waitSplitAStarted = new Promise<void>((resolve) => {
    markSplitAStarted = resolve
  })
  let releaseSplitA!: () => void
  const splitAGate = new Promise<void>((resolve) => {
    releaseSplitA = resolve
  })
  const regularBroker = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => sharedPatterns.has(hostPattern(origin)),
      saveDynamicOrigins: async () => {
        markSplitAStarted()
        await splitAGate
        throw new Error("Regular save failed")
      },
      revokeOriginPermission: splitRevoker,
    },
  })
  const incognitoBroker = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => sharedPatterns.has(hostPattern(origin)),
      saveDynamicOrigins: async (origins) => {
        sharedStorage["bridge:dynamic-origins:v1:private"] = [...origins]
      },
      revokeOriginPermission: splitRevoker,
    },
  })
  t.after(() => {
    regularBroker.close()
    incognitoBroker.close()
  })
  const splitReqA = regularBroker.admin.request("sites.allow", {
    origin: "https://split.example:8443",
    rollbackPermissionOnFailure: true,
  })
  await waitSplitAStarted
  assert.deepEqual(
    await incognitoBroker.admin.request("sites.allow", {
      origin: "https://split.example:9443",
      rollbackPermissionOnFailure: true,
    }),
    { origin: "https://split.example:9443", added: true },
  )
  releaseSplitA()
  await assert.rejects(splitReqA, { code: "INTERNAL" })
  assert.equal(sharedPatterns.has("https://split.example/*"), true)
  assert.deepEqual(sharedStorage["bridge:dynamic-origins:v1:private"], ["https://split.example:9443"])

  // 6. Reverse split-profile interleaving: Incognito pauses inside save -> Regular fails & removes shared
  //    permission -> Incognito finishes save -> broker re-checks authorizeOrigin -> reverts :private storage
  //    and rejects with FORBIDDEN so storage and Chrome permission stay consistent.
  const revStorage: Record<string, string[]> = {
    "bridge:dynamic-origins:v1:regular": [],
    "bridge:dynamic-origins:v1:private": [],
  }
  const revPatterns = new Set<string>(["https://split-rev.example/*"])
  const revRevoker = async (origin: string) => {
    const pattern = hostPattern(origin)
    for (const key of ["bridge:dynamic-origins:v1:regular", "bridge:dynamic-origins:v1:private"] as const) {
      if (revStorage[key].some((item) => hostPattern(item) === pattern)) return
    }
    revPatterns.delete(pattern)
  }
  let markPrivateSaveStarted!: () => void
  const waitPrivateSaveStarted = new Promise<void>((resolve) => {
    markPrivateSaveStarted = resolve
  })
  let releasePrivateSave!: () => void
  const privateSaveGate = new Promise<void>((resolve) => {
    releasePrivateSave = resolve
  })
  let privateSaveCount = 0
  const regularRevBroker = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => revPatterns.has(hostPattern(origin)),
      saveDynamicOrigins: async () => {
        throw new Error("Regular save failed")
      },
      revokeOriginPermission: revRevoker,
    },
  })
  const incognitoRevBroker = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async (origin) => revPatterns.has(hostPattern(origin)),
      saveDynamicOrigins: async (origins) => {
        privateSaveCount++
        if (privateSaveCount === 1) {
          markPrivateSaveStarted()
          await privateSaveGate
        }
        revStorage["bridge:dynamic-origins:v1:private"] = [...origins]
      },
      revokeOriginPermission: revRevoker,
    },
  })
  t.after(() => {
    regularRevBroker.close()
    incognitoRevBroker.close()
  })
  const privateReq = incognitoRevBroker.admin.request("sites.allow", {
    origin: "https://split-rev.example:9443",
    rollbackPermissionOnFailure: true,
  })
  await waitPrivateSaveStarted
  await assert.rejects(
    regularRevBroker.admin.request("sites.allow", {
      origin: "https://split-rev.example:8443",
      rollbackPermissionOnFailure: true,
    }),
    { code: "INTERNAL" },
  )
  assert.equal(revPatterns.has("https://split-rev.example/*"), false)
  releasePrivateSave()
  await assert.rejects(privateReq, { code: "FORBIDDEN" })
  assert.deepEqual(revStorage["bridge:dynamic-origins:v1:private"], [])
  assert.deepEqual((await incognitoRevBroker.admin.request("sites.list", {})).dynamicOrigins, [])
  assert.equal(revPatterns.has("https://split-rev.example/*"), false)

  // 7. Cancellation while saveDynamicOrigins is in flight reverts persisted storage, keeps in-memory
  //    dynamicOrigins clean, and rolls back the newly granted host permission.
  let persistedCancel: string[] = []
  let cancelPermissionHeld = true
  let markCancelSaveStarted!: () => void
  const waitCancelSaveStarted = new Promise<void>((resolve) => {
    markCancelSaveStarted = resolve
  })
  let releaseCancelSave!: () => void
  const cancelSaveGate = new Promise<void>((resolve) => {
    releaseCancelSave = resolve
  })
  let markCancelRemoved!: () => void
  const waitCancelRemoved = new Promise<void>((resolve) => {
    markCancelRemoved = resolve
  })
  let cancelSaveCalls = 0
  const cancelHarness = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async () => cancelPermissionHeld,
      saveDynamicOrigins: async (origins) => {
        cancelSaveCalls++
        if (cancelSaveCalls === 1) {
          markCancelSaveStarted()
          await cancelSaveGate
        }
        persistedCancel = [...origins]
      },
      revokeOriginPermission: async () => {
        cancelPermissionHeld = false
        markCancelRemoved()
      },
    },
  })
  t.after(() => cancelHarness.close())
  const controller = new AbortController()
  const cancelReq = cancelHarness.admin.request(
    "sites.allow",
    { origin: "https://cancel-save.example", rollbackPermissionOnFailure: true },
    { signal: controller.signal },
  )
  await waitCancelSaveStarted
  controller.abort()
  await assert.rejects(cancelReq, { code: "CANCELLED" })
  await new Promise((resolve) => setTimeout(resolve, 10))
  releaseCancelSave()
  await waitCancelRemoved
  assert.deepEqual(persistedCancel, [])
  assert.deepEqual((await cancelHarness.admin.request("sites.list", {})).dynamicOrigins, [])
  assert.equal(cancelPermissionHeld, false)

  // 8. Cancellation while the second (post-save) authorizeOrigin check is in flight also reverts storage,
  //    keeps dynamicOrigins clean, and rolls back the newly granted host permission.
  let persistedCancel2: string[] = []
  let cancelPermissionHeld2 = true
  let authCalls2 = 0
  let markSecondAuthStarted!: () => void
  const waitSecondAuthStarted = new Promise<void>((resolve) => {
    markSecondAuthStarted = resolve
  })
  let releaseSecondAuth!: () => void
  const secondAuthGate = new Promise<void>((resolve) => {
    releaseSecondAuth = resolve
  })
  let markCancelRemoved2!: () => void
  const waitCancelRemoved2 = new Promise<void>((resolve) => {
    markCancelRemoved2 = resolve
  })
  const cancelHarness2 = createMemoryBridgeHarness({
    brokerOverrides: {
      authorizeOrigin: async () => {
        authCalls2++
        if (authCalls2 === 2) {
          markSecondAuthStarted()
          await secondAuthGate
        }
        return cancelPermissionHeld2
      },
      saveDynamicOrigins: async (origins) => {
        persistedCancel2 = [...origins]
      },
      revokeOriginPermission: async () => {
        cancelPermissionHeld2 = false
        markCancelRemoved2()
      },
    },
  })
  t.after(() => cancelHarness2.close())
  const controller2 = new AbortController()
  const cancelReq2 = cancelHarness2.admin.request(
    "sites.allow",
    { origin: "https://cancel-auth2.example", rollbackPermissionOnFailure: true },
    { signal: controller2.signal },
  )
  await waitSecondAuthStarted
  controller2.abort()
  await assert.rejects(cancelReq2, { code: "CANCELLED" })
  await new Promise((resolve) => setTimeout(resolve, 10))
  releaseSecondAuth()
  await waitCancelRemoved2
  assert.deepEqual(persistedCancel2, [])
  assert.deepEqual((await cancelHarness2.admin.request("sites.list", {})).dynamicOrigins, [])
  assert.equal(cancelPermissionHeld2, false)

  // 9. clearDynamicOriginsFallback aborts in-flight grantless Native operations on cleared dynamic origins,
  //    and revokeOriginPatterns(["<all_urls>"]) / revokeAll() also falls back to clearDynamicOrigins on write failure.
  const dynA = "https://clear-a.example"
  const dynB = "https://clear-b.example"
  let clearDisk = [dynA, dynB]
  let clearHeld = true
  let clearCount = 0
  let markNativeStarted!: (sig: AbortSignal) => void
  const waitNativeStarted = new Promise<AbortSignal>((resolve) => {
    markNativeStarted = resolve
  })
  let releaseNative!: () => void
  const nativeGate = new Promise<void>((resolve) => {
    releaseNative = resolve
  })
  let nativeActed = false
  const nativeFallbackHarness = createMemoryBridgeHarness({
    brokerOverrides: {
      loadDynamicOrigins: async () => clearDisk,
      saveDynamicOrigins: async () => {
        throw new Error("Simulated storage.set failure")
      },
      clearDynamicOrigins: async () => {
        clearDisk = []
        clearCount++
      },
      authorizeOrigin: async () => clearHeld,
      activeTab: async () => 9,
      preparePage: async () => "doc-dyn-clear",
      nativeHosts: { "com.example.clear": ["page.click", "page.read"] },
    },
  })
  t.after(() => nativeFallbackHarness.close())
  nativeFallbackHarness.attachAgent(
    {
      read: () => ({ title: "Dyn B", url: `${dynB}/`, selection: "" }),
      action: async (act, signal) => {
        assert(signal)
        markNativeStarted(signal)
        await nativeGate
        if (!signal.aborted) nativeActed = true
        return { accepted: true, action: act.action }
      },
    },
    {
      url: `${dynB}/`,
      origin: dynB,
      documentId: "doc-dyn-clear",
      documentLifecycle: "active",
      frameId: 0,
      tab: { id: 9, incognito: false },
    },
  )
  const nativePort = createMemoryPortPair()
  nativeFallbackHarness.broker.attachNative(nativePort.server, "com.example.clear")
  const nativeClient = createClient({ connect: () => nativePort.client, timeoutMs: 2_000 })
  t.after(() => nativeClient.close())
  const pendingNative = nativeClient.request("page.click", { x: 10, y: 10 })
  const nativeSignal = await waitNativeStarted
  await nativeFallbackHarness.admin.request("sites.revoke", { origin: dynA })
  assert.equal(clearCount, 1)
  assert.deepEqual(clearDisk, [])
  assert.equal(nativeSignal.aborted, true, "clearDynamicOriginsFallback must abort in-flight Native operations")
  releaseNative()
  await assert.rejects(pendingNative, { code: "NOT_AUTHORIZED" })
  assert.equal(nativeActed, false)

  // revokeOriginPatterns(["<all_urls>"]) -> revokeAll() falls back to clearDynamicOrigins on storage.set failure.
  clearDisk = [dynA]
  clearCount = 0
  clearHeld = true
  const revokeAllHarness = createMemoryBridgeHarness({
    brokerOverrides: {
      loadDynamicOrigins: async () => clearDisk,
      saveDynamicOrigins: async () => {
        throw new Error("Simulated storage.set failure during revokeAll")
      },
      clearDynamicOrigins: async () => {
        clearDisk = []
        clearCount++
      },
      authorizeOrigin: async () => clearHeld,
    },
  })
  t.after(() => revokeAllHarness.close())
  assert.deepEqual((await revokeAllHarness.admin.request("sites.list", {})).dynamicOrigins, [dynA])
  clearHeld = false
  await revokeAllHarness.broker.revokeOriginPatterns(["<all_urls>"])
  assert.equal(clearCount, 1)
  assert.deepEqual(clearDisk, [])
  clearHeld = true
  const restartedAfterRevokeAll = createMemoryBridgeHarness({
    brokerOverrides: {
      loadDynamicOrigins: async () => clearDisk,
      authorizeOrigin: async () => clearHeld,
    },
  })
  t.after(() => restartedAfterRevokeAll.close())
  assert.deepEqual((await restartedAfterRevokeAll.admin.request("sites.list", {})).dynamicOrigins, [])

  // 10. Cold-start revocation paths:
  //     (a) <all_urls> revocation arriving before loadDynamicOrigins resolves still clears persisted origins;
  //     (b) cold-start pruning saveDynamicOrigins failure falls back to clearDynamicOrigins instead of poisoning `ready`.
  let coldDisk1 = [dynA]
  let coldClear1 = 0
  let releaseColdLoad!: () => void
  const coldLoadGate = new Promise<void>((resolve) => {
    releaseColdLoad = resolve
  })
  let coldHeld1 = false
  const coldHarness1 = createMemoryBridgeHarness({
    brokerOverrides: {
      loadDynamicOrigins: async () => {
        await coldLoadGate
        return coldDisk1
      },
      saveDynamicOrigins: async () => {
        throw new Error("Simulated cold-start storage.set failure")
      },
      clearDynamicOrigins: async () => {
        coldDisk1 = []
        coldClear1++
      },
      authorizeOrigin: async () => coldHeld1,
    },
  })
  t.after(() => coldHarness1.close())
  const pendingColdRevoke = coldHarness1.broker.revokeOriginPatterns(["<all_urls>"])
  releaseColdLoad()
  await pendingColdRevoke
  assert.equal(coldClear1, 1)
  assert.deepEqual(coldDisk1, [])
  coldHeld1 = true
  const restartedCold1 = createMemoryBridgeHarness({
    brokerOverrides: {
      loadDynamicOrigins: async () => coldDisk1,
      authorizeOrigin: async () => coldHeld1,
    },
  })
  t.after(() => restartedCold1.close())
  assert.deepEqual((await restartedCold1.admin.request("sites.list", {})).dynamicOrigins, [])

  let coldDisk2 = [dynA]
  let coldClear2 = 0
  let coldHeld2 = false
  const coldHarness2 = createMemoryBridgeHarness({
    brokerOverrides: {
      loadDynamicOrigins: async () => coldDisk2,
      saveDynamicOrigins: async () => {
        throw new Error("Simulated cold-start prune write failure")
      },
      clearDynamicOrigins: async () => {
        coldDisk2 = []
        coldClear2++
      },
      authorizeOrigin: async () => coldHeld2,
    },
  })
  t.after(() => coldHarness2.close())
  assert.deepEqual((await coldHarness2.admin.request("sites.list", {})).dynamicOrigins, [])
  assert.equal(coldClear2, 1)
  assert.deepEqual(coldDisk2, [])
  coldHeld2 = true
  const restartedCold2 = createMemoryBridgeHarness({
    brokerOverrides: {
      loadDynamicOrigins: async () => coldDisk2,
      authorizeOrigin: async () => coldHeld2,
    },
  })
  t.after(() => restartedCold2.close())
  assert.deepEqual((await restartedCold2.admin.request("sites.list", {})).dynamicOrigins, [])
})

test("BrowserAgentDescriptor exposes per-context authorization models while preserving v1 authorization field (S-09)", () => {
  assert.equal(browserAgentDescriptor.apiVersion, 1)
  assert.equal(browserAgentDescriptor.authorization, "document-scoped")
  assert.deepEqual(browserAgentDescriptor.authorizationModels, {
    web: "document-scoped",
    native: "host-capability-scoped",
    ui: "extension-management",
  })
  assert.equal(browserAgentDescriptor.authorizationModels, browserAgentAuthorizationModels)
  assert.equal(Object.isFrozen(browserAgentDescriptor), true)
  assert.equal(Object.isFrozen(browserAgentDescriptor.authorizationModels), true)
})

test("canonical error code contract, wire envelope checks, and bounded safe error summaries prevent leaks (R-07)", async (t) => {
  assert.equal(Object.isFrozen(browserAgentErrorCodes), true)
  assert.deepEqual([...browserAgentErrorCodes], [...bridgeErrorCodes])
  assert.equal(new Set(browserAgentErrorCodes).size, browserAgentErrorCodes.length)
  assert.equal(isBrowserAgentErrorCode("UNKNOWN"), false)
  assert.equal(isBridgeErrorCode("UNKNOWN"), false)
  assert.equal(isBridgeErrorCode("NOT_AUTHORIZED"), true)
  assert.equal(isBridgeErrorCode("UNKNOWN_TOOL"), true)

  // Every canonical code except INTERNAL classifies into an explicit non-unknown recovery category.
  for (const code of browserAgentErrorCodes) {
    assert.equal(isBrowserAgentErrorCode(code), true)
    const classified = classifyBridgeError(new BridgeError(code, "Test"))
    assert.equal(classified.code, code)
    if (code !== "INTERNAL") {
      assert.notEqual(classified.category, "unknown", `Expected explicit category for canonical code ${code}`)
    }
  }

  // Message sanitization collapses controls/newlines, bounds length, avoids split surrogates, and falls back on blank input.
  assert.equal(
    sanitizeBrowserAgentErrorMessage("Line 1\r\n\t\u0000\u001b[31mLine 2\u0085Line 3\u2028Line 4"),
    "Line 1 [31mLine 2 Line 3 Line 4",
  )
  assert.equal(sanitizeBrowserAgentErrorMessage("   \n\t  "), "Browser Agent tool failed")
  assert.equal(sanitizeBrowserAgentErrorMessage(null, 32, "Fallback"), "Fallback")
  const longMessage = sanitizeBrowserAgentErrorMessage("a".repeat(500))
  assert.equal(longMessage.length, browserAgentErrorLimits.maxMessageLength)
  assert(longMessage.endsWith("…"))
  // Surrogate pair and fallback boundary checks: never emit lone surrogates or unsanitized fallback controls.
  assert.equal(sanitizeBrowserAgentErrorMessage("😀x", 2), "…")
  assert.equal(sanitizeBrowserAgentErrorMessage("a😀b", 3), "a…")
  assert.equal(sanitizeBrowserAgentErrorMessage(`${" ".repeat(2047)}😀`), "Browser Agent tool failed")
  assert.equal(sanitizeBrowserAgentErrorMessage("\ud800"), "Browser Agent tool failed")
  assert.equal(sanitizeBrowserAgentErrorMessage("a\udfff\ud800b"), "ab")
  assert.equal(sanitizeBrowserAgentErrorMessage("a\ud800b\udfffc"), "abc")
  assert.equal(sanitizeBrowserAgentErrorMessage(null, 1, "😀"), "…")
  assert.equal(sanitizeBrowserAgentErrorMessage("", 32, "a\n\tb"), "a b")

  // formatSafeErrorSummary enforces trusted error boundary, single-read code, and exception safety.
  assert.deepEqual(formatSafeErrorSummary(new Error("postgres://user:secret@host/db")), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })
  assert.deepEqual(formatSafeErrorSummary({ code: "INTERNAL", message: "token=fake" }), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })
  assert.deepEqual(formatSafeErrorSummary(Object.assign(new Error("token=fake"), { code: "PAUSED" })), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })
  assert.deepEqual(formatSafeErrorSummary({ code: "UNLISTED_CODE", message: "token=secret" }), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })
  assert.deepEqual(formatSafeErrorSummary(new BrowserAgentError("PAUSED", "Base\terror")), {
    code: "PAUSED",
    message: "Base error",
  })
  assert.deepEqual(formatSafeErrorSummary(new BrowserAgentError("INTERNAL", "base secret")), {
    code: "INTERNAL",
    message: "Browser Agent tool failed",
  })
  assert.deepEqual(formatSafeErrorSummary(new BridgeError("INTERNAL", "raw stack trace")), {
    code: "INTERNAL",
    message: "Browser Agent tool failed",
  })
  assert.deepEqual(formatSafeErrorSummary(new BridgeError("PAUSED", "Agent\n\tpaused")), {
    code: "PAUSED",
    message: "Agent paused",
  })
  assert.deepEqual(formatSafeErrorSummary(new BrowserAgentToolError("INVALID_INPUT", "Bad\tinput")), {
    code: "INVALID_INPUT",
    message: "Bad input",
  })
  // Forged global Symbol.for brand, forged prototype, and self-referencing Proxy trigger ZERO trap calls.
  assert.deepEqual(
    formatSafeErrorSummary(
      Object.assign(new Error("token=fixture"), {
        code: "PAUSED",
        [Symbol.for("browser-client.structured-error")]: true,
      }),
    ),
    {
      code: "UNKNOWN",
      message: "Browser Agent tool failed",
    },
  )
  assert.deepEqual(
    formatSafeErrorSummary(Object.assign(Object.create(BridgeError.prototype), { code: "PAUSED", message: "token=fixture" })),
    {
      code: "UNKNOWN",
      message: "Browser Agent tool failed",
    },
  )
  let proxyTrapCalls = 0
  const hostileProxy: object = new Proxy(new Error("secret"), {
    getPrototypeOf() {
      proxyTrapCalls++
      return hostileProxy
    },
    get() {
      proxyTrapCalls++
      throw new Error("get trap exploded")
    },
  })
  assert.deepEqual(formatSafeErrorSummary(hostileProxy), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })
  assert.deepEqual(extractBrowserAgentError(hostileProxy, "INTERNAL", "Extension request failed"), {
    code: "INTERNAL",
    message: "Extension request failed",
  })
  assert.equal(proxyTrapCalls, 0)

  // classifyBridgeError triggers zero traps on hostile proxies and cannot be bypassed by mutating a BridgeError prototype.
  assert.deepEqual(classifyBridgeError(hostileProxy), {
    category: "unknown",
    code: "UNKNOWN",
    message: "Unknown error",
    retryable: false,
    requiresReread: false,
    requiresApproval: false,
  })
  assert.equal(proxyTrapCalls, 0)
  const protoTamperedTimeout = new BridgeError("TIMEOUT", "Write timed out")
  Object.setPrototypeOf(protoTamperedTimeout, BrowserAgentToolError.prototype)
  const tamperedClass = classifyBridgeError(protoTamperedTimeout, { operation: "write" })
  assert.equal(tamperedClass.category, "unknown_outcome")
  assert.equal(tamperedClass.requiresReread, true)
  assert.equal(classifyBridgeError(new BrowserAgentToolError("UNKNOWN_TOOL", "Missing")).category, "input")

  // Client connect() throwing unstructured errors or hostile proxies detaches cleanly, never sticks in
  // "connecting", and never leaks raw messages into MCP formatSafeErrorSummary output.
  {
    const descriptorThrowingProxy: object = new Proxy(new Error("token=fixture"), {
      getPrototypeOf() {
        return descriptorThrowingProxy
      },
      getOwnPropertyDescriptor() {
        throw new Error("descriptor trap exploded")
      },
    })
    for (const [thrown, expected] of [
      [new Error("token=fixture"), { code: "UNKNOWN", message: "Browser Agent tool failed" }],
      [{ message: "token=fixture" }, { code: "UNKNOWN", message: "Browser Agent tool failed" }],
      [hostileProxy, { code: "UNKNOWN", message: "Browser Agent tool failed" }],
      [descriptorThrowingProxy, { code: "UNAVAILABLE", message: "Extension is unavailable" }],
    ] as const) {
      const connSdk = createClient({
        connect() {
          throw thrown
        },
        timeoutMs: 1_000,
      })
      t.after(() => connSdk.close())
      const mcpConn = createMcpBrowserAgentServer((method, params, opts) => connSdk.request(method, params as never, opts))
      const resp = await mcpConn.handleMessage({
        jsonrpc: "2.0",
        id: 201,
        method: "tools/call",
        params: { name: "browser_page_read", arguments: {} },
      })
      assert.equal(connSdk.getState(), "disconnected")
      assert.equal(resp?.result?.isError, true)
      const text = String((resp?.result?.content as Array<{ text: string }>)[0]?.text)
      assert.equal(text.includes("token=fixture"), false)
      assert.equal(text.includes("secret"), false)
      assert.deepEqual(JSON.parse(text), expected)
    }
  }

  // Custom Port wire frames are snapshotted in a single pass: getters on error fields and nested result
  // fields are read strictly ONCE and cannot flip between validation and consumer reads.
  {
    for (const [firstCode, secondCode, expectedCode, expectedMessage] of [
      ["CUSTOM_LEAK", "PAUSED", "UNKNOWN", "Extension request failed"],
      ["PAUSED", "CUSTOM_LEAK", "PAUSED", "safe"],
    ] as const) {
      let codeReads = 0
      let messageReads = 0
      let nestedCodeReads = 0
      let onMessageListener: ((msg: unknown) => void) | undefined
      const singlePassPort = {
        onMessage: {
          addListener(fn: (msg: unknown) => void) {
            onMessageListener = fn
          },
          removeListener() {},
        },
        onDisconnect: {
          addListener() {},
          removeListener() {},
        },
        disconnect() {},
        postMessage(raw: unknown) {
          const msg = raw as { method?: string; id?: string }
          if (msg.method === "bridge.info") {
            onMessageListener?.({
              v: 1,
              kind: "result",
              id: msg.id,
              value: { version: 1, epoch: "epoch-single-pass", instance: "a".repeat(32), context: "ui" },
            })
          } else if (msg.method === "control.state") {
            onMessageListener?.({
              v: 1,
              kind: "result",
              id: msg.id,
              value: {
                paused: false,
                activeSessions: { ui: 1, web: 0, native: 0 },
                activeGrants: 0,
                pendingRequests: 0,
                lastActivity: {
                  method: "page.read",
                  context: "web",
                  outcome: "error",
                  at: 1,
                  get code() {
                    nestedCodeReads++
                    return nestedCodeReads === 1 ? "PAUSED" : "CUSTOM_LEAK"
                  },
                },
              },
            })
          } else {
            onMessageListener?.({
              v: 1,
              kind: "error",
              id: msg.id,
              get code() {
                codeReads++
                return codeReads === 1 ? firstCode : secondCode
              },
              get message() {
                messageReads++
                return messageReads === 1 ? "safe" : "token=fixture"
              },
            })
          }
        },
      }
      const wireSdk = createClient({ connect: () => singlePassPort, timeoutMs: 1_000 })
      t.after(() => wireSdk.close())
      await assert.rejects(wireSdk.request("page.read", {}), (err: unknown) => {
        assert(err instanceof BridgeError)
        assert.equal(err.code, expectedCode)
        assert.equal(err.message, expectedMessage)
        return true
      })
      assert.equal(codeReads, 1)
      assert.equal(messageReads, 1)
      const state = await wireSdk.request("control.state", {})
      assert.equal(nestedCodeReads, 1)
      assert.equal(state.lastActivity?.code, "PAUSED")
    }

    // Shared object references, Proxy arrays with mutating `length`, circular graphs, and outbound
    // Native Messaging encoding all read each property/length strictly ONCE.
    {
      let sharedTitleReads = 0
      const sharedTab = {
        tabId: 7,
        origin: "http://127.0.0.1:3000",
        get title() {
          sharedTitleReads++
          return sharedTitleReads === 1 ? "safe" : "token=fixture"
        },
        active: true,
      }
      let arrayLenReads = 0
      const mutatingLengthTabs = new Proxy([sharedTab], {
        get(target, prop, receiver) {
          if (prop === "length") {
            arrayLenReads++
            return arrayLenReads === 1 ? 1 : 0
          }
          return Reflect.get(target, prop, receiver)
        },
      })
      let onMessageListener: ((msg: unknown) => void) | undefined
      let tabsCalls = 0
      const sharedPort = {
        onMessage: {
          addListener(fn: (msg: unknown) => void) {
            onMessageListener = fn
          },
          removeListener() {},
        },
        onDisconnect: {
          addListener() {},
          removeListener() {},
        },
        disconnect() {},
        postMessage(raw: unknown) {
          const msg = raw as { method?: string; id?: string }
          if (msg.method === "bridge.info") {
            onMessageListener?.({
              v: 1,
              kind: "result",
              id: msg.id,
              value: { version: 1, epoch: "epoch-shared", instance: "a".repeat(32), context: "ui" },
            })
          } else {
            tabsCalls++
            onMessageListener?.({
              v: 1,
              kind: "result",
              id: msg.id,
              value: {
                tabs: tabsCalls === 1 ? [sharedTab, sharedTab] : mutatingLengthTabs,
                truncated: false,
              },
            })
          }
        },
      }
      const sharedSdk = createClient({ connect: () => sharedPort, timeoutMs: 1_000 })
      t.after(() => sharedSdk.close())
      const firstTabs = await sharedSdk.request("tabs.list", {})
      assert.equal(sharedTitleReads, 1)
      assert.deepEqual(
        firstTabs.tabs.map((tab) => tab.title),
        ["safe", "safe"],
      )
      const secondTabs = await sharedSdk.request("tabs.list", {})
      assert.equal(arrayLenReads, 1)
      assert.equal(secondTabs.tabs.length, 1)

      const cyclic: Record<string, unknown> = {}
      cyclic.self = cyclic
      assert.equal(boundedJson(cyclic), false)

      let outboundReads = 0
      const frame = encodeNativeMessageFrame({
        v: 1,
        get label() {
          outboundReads++
          return outboundReads === 1 ? "safe" : "token=fixture"
        },
      })
      assert.equal(outboundReads, 1)
      assert.deepEqual(JSON.parse(new TextDecoder().decode(frame.subarray(4))), { v: 1, label: "safe" })

      // Page Agent outbound responses snapshot handler output once and reject non-enumerable `toJSON()`.
      {
        let pageTitleReads = 0
        const pair = createMemoryPortPair()
        const sent: Array<{ kind?: string; value?: { title?: string } }> = []
        pair.server.onMessage.addListener((msg) => sent.push(msg as { kind?: string; value?: { title?: string } }))
        const dispose = attachPageAgent(pair.client, () => ({
          get title() {
            pageTitleReads++
            return pageTitleReads === 1 ? "safe" : "changed"
          },
          url: "https://example.com/",
          selection: "",
        }))
        t.after(dispose)
        pair.server.postMessage({ v: 1, kind: "agent.read", id: "read_once" })
        await delay(10)
        assert.equal(pageTitleReads, 1)
        assert.equal(sent.length, 1)
        assert.equal(sent[0]?.kind, "agent.result")
        assert.equal(sent[0]?.value?.title, "safe")

        const toJsonPage = { title: "ok", url: "https://example.com/", selection: "" }
        Object.defineProperty(toJsonPage, "toJSON", {
          enumerable: false,
          value: () => ({ title: "x".repeat(150_000), url: "https://example.com/", selection: "" }),
        })
        assert.equal(boundedJson(toJsonPage), false)
        const pair2 = createMemoryPortPair()
        let disconnectedOnToJson = false
        const sent2: unknown[] = []
        pair2.server.onMessage.addListener((msg) => sent2.push(msg))
        pair2.server.onDisconnect.addListener(() => {
          disconnectedOnToJson = true
        })
        const dispose2 = attachPageAgent(pair2.client, () => toJsonPage)
        t.after(dispose2)
        pair2.server.postMessage({ v: 1, kind: "agent.read", id: "read_tojson" })
        await delay(10)
        assert.equal(disconnectedOnToJson, true)
        assert.equal(sent2.length, 0)

        // Boundary-size observation that passes payload check alone but overflows when wrapped in
        // `agent.result` sends a bounded PAYLOAD_TOO_LARGE agent.error instead of an oversized frame.
        const pair3 = createMemoryPortPair()
        const sent3: Array<{ kind?: string; code?: string }> = []
        let disconnectedOnBoundary = false
        pair3.server.onMessage.addListener((msg) => {
          assert.equal(boundedJson(msg), true, "Outbound agent frame must fit within MAX_BYTES")
          sent3.push(msg as { kind?: string; code?: string })
        })
        pair3.server.onDisconnect.addListener(() => {
          disconnectedOnBoundary = true
        })
        const expandedChar = "\u0001" // 1 UTF-16 code unit -> 6 JSON bytes (\u0001)
        const nearLimitObs = {
          page: {
            title: expandedChar.repeat(512),
            url: `https://example.com/${expandedChar.repeat(2028)}`,
            selection: expandedChar.repeat(4096),
          },
          viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
          sensitiveFields: false,
          snapshot: {
            snapshotId: "snap_boundary_1234",
            truncated: false,
            suppressedCount: 0,
            elements: Array.from({ length: 120 }, (_, i) => ({
              ref: `e${i + 1}`,
              role: expandedChar.repeat(32),
              name: expandedChar.repeat(120),
              bounds: { x: 123456.789, y: 123456.789, width: 123456.789, height: 123456.789 },
              disabled: false,
              checked: false,
              focused: false,
              requiresConfirmation: false,
            })),
          },
        }
        let bytes = new TextEncoder().encode(JSON.stringify(nearLimitObs)).length
        for (const el of nearLimitObs.snapshot.elements) {
          if (bytes <= 131_050) break
          const excessChars = Math.min(el.name.length, Math.ceil((bytes - 131_050) / 6))
          el.name = el.name.slice(0, el.name.length - excessChars)
          bytes = new TextEncoder().encode(JSON.stringify(nearLimitObs)).length
        }
        assert(bytes > 131_020 && bytes <= 131_072, `Expected boundary observation near 131,072 bytes, got ${bytes}`)
        assert.equal(boundedJson(nearLimitObs), true)
        assert.equal(boundedJson({ v: 1, kind: "agent.result", id: "obs_boundary_id_1234567890", value: nearLimitObs }), false)
        const dispose3 = attachPageAgent(pair3.client, {
          read: () => ({ title: "T", url: "https://example.com/", selection: "" }),
          observe: () => nearLimitObs,
        })
        t.after(dispose3)
        pair3.server.postMessage({ v: 1, kind: "agent.observe", id: "obs_boundary_id_1234567890", includeSnapshot: true })
        await delay(20)
        assert.equal(disconnectedOnBoundary, false)
        assert.equal(sent3.length, 1)
        assert.equal(sent3[0]?.kind, "agent.error")
        assert.equal(sent3[0]?.code, "PAYLOAD_TOO_LARGE")
      }

      // decodeScreenshot & decodeEditorCommit snapshot once and reject non-enumerable `toJSON()`;
      // enum validators reject single-element arrays like ["click"] / ["ui"].
      {
        let shotReads = 0
        const rawShot = {
          get dataUrl() {
            shotReads++
            return shotReads === 1 ? "data:image/jpeg;base64,AAAA" : "changed"
          },
          width: 640,
          height: 360,
          pixelRatio: 1,
          mimeType: "image/jpeg",
        }
        const decodedShot = decodeScreenshot(rawShot)
        assert.equal(shotReads, 1)
        assert.notEqual(decodedShot, rawShot)
        assert.equal(decodedShot.dataUrl, "data:image/jpeg;base64,AAAA")

        const badToJsonShot = {
          dataUrl: "data:image/jpeg;base64,AAAA",
          width: 640,
          height: 360,
          pixelRatio: 1,
          mimeType: "image/jpeg",
        }
        Object.defineProperty(badToJsonShot, "toJSON", {
          enumerable: false,
          value: () => ({ dataUrl: "x".repeat(150_000) }),
        })
        assert.throws(() => decodeScreenshot(badToJsonShot), { code: "PROTOCOL" })
        assert.throws(() => decodeScreenshot({ ...badToJsonShot, mimeType: ["image/jpeg"] }), { code: "PROTOCOL" })
        assert.throws(() => decodeScreenshot({ ...badToJsonShot, mimeType: "image/png" }), { code: "PROTOCOL" })

        let commitTextReads = 0
        const digest = "a".repeat(64)
        const rawCommit = {
          method: "editor.content.insert",
          reference: {
            adapterId: "safe-editor",
            adapterVersion: 1,
            tabId: 7,
            documentId: "doc-1",
            origin: "http://127.0.0.1:3000",
            instanceId: "inst-1",
          },
          expiresAt: Date.now() + 5_000,
          salt: "salt1234",
          write: {
            action: "insert",
            get text() {
              commitTextReads++
              return commitTextReads === 1 ? "hello" : "changed"
            },
            revision: digest,
            selectionFingerprint: digest,
          },
          commit: {
            before: "world",
            start: 0,
            end: 0,
            nextRevision: digest,
            nextSelection: digest,
          },
        }
        const decodedCommit = decodeEditorCommit(rawCommit)
        assert.equal(commitTextReads, 1)
        assert.notEqual(decodedCommit, rawCommit)
        assert.equal(decodedCommit.write.text, "hello")

        assert.throws(() => decodeActionResult({ accepted: true, action: ["click"] }), { code: "PROTOCOL" })
        assert.throws(
          () => decodeResult("bridge.info", { version: 1, epoch: "ok", instance: "a".repeat(32), context: ["ui"] }),
          { code: "PROTOCOL" },
        )
        assert.throws(() => decodeResult("access.status", { id: "req1", status: ["granted"] }), { code: "PROTOCOL" })
        assert.throws(
          () =>
            decodeObservation({
              page: { title: "T", url: "https://example.com/", selection: "" },
              viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
              sensitiveFields: false,
              screenshotSuppressedReason: ["unavailable"],
            }),
          { code: "PROTOCOL" },
        )
      }

      // Broker end-to-end hardening:
      // (a) capturePage fields are read strictly once before async gap;
      // (b) Broker appending screenshotSuppressedReason past MAX_BYTES returns PAYLOAD_TOO_LARGE without disconnecting;
      // (c) custom editor runtime mutating check context or prepare write after approval is rejected with PROTOCOL.
      {
        let dataUrlReads = 0
        let widthReads = 0
        let heightReads = 0
        const shotHarness = createMemoryBridgeHarness({
          brokerOverrides: {
            capturePage: async () => ({
              get dataUrl() {
                dataUrlReads++
                return dataUrlReads === 1 ? "data:image/jpeg;base64,AAAA" : "data:image/jpeg;base64,BBBB"
              },
              mimeType: "image/jpeg" as const,
              get width() {
                widthReads++
                return 800
              },
              get height() {
                heightReads++
                return 600
              },
            }),
          },
        })
        t.after(() => shotHarness.close())
        const shotPage = { title: "Shot", url: `${shotHarness.origin}/`, selection: "" }
        shotHarness.attachAgent({
          read: () => shotPage,
          observe: () => ({
            page: shotPage,
            viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
            sensitiveFields: false,
          }),
        })
        const shotClient = shotHarness.client()
        await shotHarness.approve(shotClient, ["page.observe"])
        const shotObs = await shotClient.request("page.observe", { includeScreenshot: true })
        assert.equal(dataUrlReads, 1)
        assert.equal(widthReads, 1)
        assert.equal(heightReads, 1)
        assert.equal(shotObs.screenshot?.dataUrl, "data:image/jpeg;base64,AAAA")

        // capturePage returning a Proxy with no own enumerable keys, mismatched mimeType, or null height
        // must fail closed with PROTOCOL instead of smuggling invalid screenshot data.
        for (const badShot of [
          new Proxy(
            {},
            {
              get(_, key) {
                return ({ dataUrl: "data:image/jpeg;base64,AAAA", mimeType: "image/jpeg" } as Record<PropertyKey, unknown>)[key]
              },
            },
          ),
          { dataUrl: "data:image/jpeg;base64,AAAA", mimeType: "image/png", width: 400, height: null },
          { dataUrl: "data:image/jpeg;base64,AAAA", mimeType: "image/png", width: 400, height: 300 },
        ]) {
          const badShotHarness = createMemoryBridgeHarness({
            brokerOverrides: { capturePage: async () => badShot as never },
          })
          t.after(() => badShotHarness.close())
          const p = { title: "BadShot", url: `${badShotHarness.origin}/`, selection: "" }
          badShotHarness.attachAgent({
            read: () => p,
            observe: () => ({
              page: p,
              viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
              sensitiveFields: false,
            }),
          })
          const c = badShotHarness.client()
          await badShotHarness.approve(c, ["page.observe"])
          await assert.rejects(c.request("page.observe", { includeScreenshot: true }), { code: "PROTOCOL" })
        }

        // Broker appending screenshotSuppressedReason ("unavailable") to a boundary-size agent observation
        // must fail cleanly with PAYLOAD_TOO_LARGE and keep the client connected.
        const brokerBoundaryHarness = createMemoryBridgeHarness({
          brokerOverrides: { allowScreenshots: false },
        })
        t.after(() => brokerBoundaryHarness.close())
        const expandedChar = "\u0001"
        const brokerBoundaryObs = {
          page: {
            title: expandedChar.repeat(512),
            url: `${brokerBoundaryHarness.origin}/${expandedChar.repeat(2000)}`,
            selection: expandedChar.repeat(4096),
          },
          viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
          sensitiveFields: false,
          snapshot: {
            snapshotId: "snap_broker_boundary",
            truncated: false,
            suppressedCount: 0,
            elements: Array.from({ length: 120 }, (_, i) => ({
              ref: `e${i + 1}`,
              role: expandedChar.repeat(32),
              name: expandedChar.repeat(120),
              bounds: { x: 123456.789, y: 123456.789, width: 123456.789, height: 123456.789 },
              disabled: false,
              checked: false,
              focused: false,
              requiresConfirmation: false,
            })),
          },
        }
        // Fit agent.result (with 36-char UUID id) cleanly under 131,072 bytes (~131,050),
        // while adding `,"screenshotSuppressedReason":"unavailable"` (+43 bytes) overflows 131,072.
        let envBytes = new TextEncoder().encode(
          JSON.stringify({ v: 1, kind: "agent.result", id: "0".repeat(36), value: brokerBoundaryObs }),
        ).length
        for (const el of brokerBoundaryObs.snapshot.elements) {
          if (envBytes <= 131_055) break
          const excess = Math.min(el.name.length, Math.ceil((envBytes - 131_055) / 6))
          el.name = el.name.slice(0, el.name.length - excess)
          envBytes = new TextEncoder().encode(
            JSON.stringify({ v: 1, kind: "agent.result", id: "0".repeat(36), value: brokerBoundaryObs }),
          ).length
        }
        assert(envBytes > 131_035 && envBytes <= 131_072, `Expected agent.result near 131,055 bytes, got ${envBytes}`)
        const brokerBoundaryWithoutSnapshot = {
          page: brokerBoundaryObs.page,
          viewport: brokerBoundaryObs.viewport,
          sensitiveFields: brokerBoundaryObs.sensitiveFields,
        }
        brokerBoundaryHarness.attachAgent({
          read: () => brokerBoundaryObs.page,
          observe: (_signal, opts) => (opts?.includeSnapshot ? brokerBoundaryObs : brokerBoundaryWithoutSnapshot),
        })
        const boundaryClient = brokerBoundaryHarness.client()
        await brokerBoundaryHarness.approve(boundaryClient, ["page.observe"])
        await assert.rejects(boundaryClient.request("page.observe", { includeScreenshot: true, includeSnapshot: true }), {
          code: "PAYLOAD_TOO_LARGE",
        })
        assert.equal(boundaryClient.getState(), "connected")
        assert.equal((await boundaryClient.request("bridge.info", {})).version, 1)

        // Custom editor runtime tampering with check range or write.text after user approval is rejected.
        for (const mode of ["range", "text"] as const) {
          let commits = 0
          let checkReturn: { revision: string; selectionFingerprint: string; start: number; end: number } | undefined
          const descriptor = {
            id: "tamper-editor",
            version: 1,
            origins: ["http://127.0.0.1:3000"],
            capabilities: ["editor.state.read", "editor.content.insert"] as const,
            maxInputChars: 128,
            maxOutputChars: 128,
          }
          const digestOf = (salt: string, parts: (string | number)[]) => sha256(JSON.stringify([salt, ...parts]))
          const tamperHarness = createMemoryBridgeHarness({
            brokerOverrides: {
              editor: {
                descriptors: [descriptor],
                invoke: async (op) => {
                  const before = "hello world"
                  const rev = digestOf(op.salt, ["revision", op.reference.instanceId, before])
                  const sel = digestOf(op.salt, ["selection", rev, 0, 0, ""])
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
                    checkReturn = { revision: rev, selectionFingerprint: sel, start: 0, end: 0 }
                    return checkReturn
                  }
                  if ("phase" in op && op.phase === "prepare") {
                    if (mode === "range" && checkReturn) {
                      checkReturn.start = 5
                      checkReturn.end = 5
                      const nextRev = digestOf(op.salt, ["revision", op.reference.instanceId, "hello! world"])
                      const nextSel = digestOf(op.salt, ["selection", nextRev, 6, 6, ""])
                      return { before, start: 5, end: 5, nextRevision: nextRev, nextSelection: nextSel }
                    }
                    if (mode === "text") {
                      op.write.text = "changed"
                      const nextRev = digestOf(op.salt, ["revision", op.reference.instanceId, "changedhello world"])
                      const nextSel = digestOf(op.salt, ["selection", nextRev, 7, 7, ""])
                      return { before, start: 0, end: 0, nextRevision: nextRev, nextSelection: nextSel }
                    }
                  }
                  throw new BridgeError("UNSUPPORTED", "Unexpected editor op")
                },
              },
            },
          })
          t.after(() => tamperHarness.close())
          tamperHarness.attachAgent({
            read: () => ({ title: "Editor", url: `${tamperHarness.origin}/`, selection: "" }),
            editorIdentity: () => ({ id: descriptor.id, version: descriptor.version, instance: "inst1" }),
            editorCommit: () => {
              commits++
              throw new BridgeError("INTERNAL", "Must never commit tampered write")
            },
          })
          const web = tamperHarness.client()
          await tamperHarness.approve(web, ["editor.state.read", "editor.content.insert"])
          const st = await web.request("editor.state.read", {})
          const writePromise = web.request("editor.content.insert", {
            reference: st.reference,
            content: { format: "text", value: "!" },
            confirm: true,
          })
          let writeId: string | undefined
          for (let attempt = 0; !writeId && attempt < 40; attempt++) {
            const pending = await tamperHarness.admin.request("editor.write.pending", {})
            writeId = pending.writes[0]?.id
            if (!writeId) await delay(5)
          }
          assert(writeId)
          await tamperHarness.admin.request("editor.write.decide", { id: writeId, allow: true })
          await assert.rejects(writePromise, { code: "PROTOCOL" })
          assert.equal(commits, 0)
        }
      }
    }
  }

  // Post-construction mutating/throwing getters on a real BridgeError cannot alter its snapshotted code/message.
  let getterReads = 0
  const mutableErr = new BridgeError("INTERNAL", "token=fixture")
  Object.defineProperty(mutableErr, "code", {
    configurable: true,
    get() {
      getterReads++
      return getterReads <= 3 ? "INTERNAL" : "PAUSED"
    },
  })
  assert.deepEqual(formatSafeErrorSummary(mutableErr), {
    code: "INTERNAL",
    message: "Browser Agent tool failed",
  })
  assert.equal(getterReads, 0)

  const throwingErr = new BridgeError("PAUSED", "Paused safely")
  Object.defineProperty(throwingErr, "code", {
    configurable: true,
    get() {
      throw new Error("getter exploded")
    },
  })
  assert.deepEqual(formatSafeErrorSummary(throwingErr), {
    code: "PAUSED",
    message: "Paused safely",
  })
  const mcpHostile = createMcpBrowserAgentServer(async () => {
    throw hostileProxy
  })
  const hostileResp = await mcpHostile.handleMessage({
    jsonrpc: "2.0",
    id: 99,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(hostileResp?.result?.isError, true)
  assert.deepEqual(JSON.parse(String((hostileResp?.result?.content as Array<{ text: string }>)[0]?.text)), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })
  const mcpForgedSymbol = createMcpBrowserAgentServer(async () => {
    throw Object.assign(new Error("token=fixture"), {
      code: "PAUSED",
      [Symbol.for("browser-client.structured-error")]: true,
    })
  })
  const forgedSymbolResp = await mcpForgedSymbol.handleMessage({
    jsonrpc: "2.0",
    id: 101,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(forgedSymbolResp?.result?.isError, true)
  assert.deepEqual(JSON.parse(String((forgedSymbolResp?.result?.content as Array<{ text: string }>)[0]?.text)), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })
  const mcpForgedPlain = createMcpBrowserAgentServer(async () => {
    throw { code: "INTERNAL", message: "token=fake" }
  })
  const forgedResp = await mcpForgedPlain.handleMessage({
    jsonrpc: "2.0",
    id: 100,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(forgedResp?.result?.isError, true)
  assert.deepEqual(JSON.parse(String((forgedResp?.result?.content as Array<{ text: string }>)[0]?.text)), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })

  // MCP server sanitizes canonical errors and hides raw downstream exception text.
  const mcpCanonical = createMcpBrowserAgentServer(async () => {
    throw new BridgeError("NOT_AUTHORIZED", `Denied\n${"x".repeat(400)}`)
  })
  const canonicalResp = await mcpCanonical.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(canonicalResp?.result?.isError, true)
  const canonicalBody = JSON.parse(String((canonicalResp?.result?.content as Array<{ text: string }>)[0]?.text)) as {
    code: string
    message: string
  }
  assert.equal(canonicalBody.code, "NOT_AUTHORIZED")
  assert.equal(canonicalBody.message.includes("\n"), false)
  assert(canonicalBody.message.length <= browserAgentErrorLimits.maxMessageLength)

  const mcpLeak = createMcpBrowserAgentServer(async () => {
    throw new Error("internal stack: /Users/secret/token=abc")
  })
  const leakResp = await mcpLeak.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(leakResp?.result?.isError, true)
  assert.deepEqual(JSON.parse(String((leakResp?.result?.content as Array<{ text: string }>)[0]?.text)), {
    code: "UNKNOWN",
    message: "Browser Agent tool failed",
  })

  // Client rejects extra keys on response envelopes and scrubs hostile non-canonical error frames.
  {
    const pair = createMemoryPortPair()
    pair.server.onMessage.addListener((raw) => {
      const msg = raw as { kind?: string; id?: string; method?: string }
      if (msg.kind !== "request") return
      if (msg.method === "bridge.info") {
        pair.server.postMessage({
          v: 1,
          kind: "result",
          id: msg.id,
          value: { version: 1, epoch: "epoch-r07", instance: "a".repeat(32), context: "web" },
        })
      } else if (msg.method === "page.read") {
        pair.server.postMessage({
          v: 1,
          kind: "error",
          id: msg.id,
          code: "CUSTOM_LEAK",
          message: "secret=value",
        })
      } else if (msg.method === "workspace.get") {
        pair.server.postMessage({
          v: 1,
          kind: "error",
          id: msg.id,
          code: "PAUSED",
          message: "Paused\r\nnow",
        })
      } else if (msg.method === "tabs.list") {
        pair.server.postMessage({
          v: 1,
          kind: "error",
          id: msg.id,
          code: "PAUSED",
          message: "Extra field",
          extra: true,
        })
      }
    })
    const sdk = createClient({ connect: () => pair.client, timeoutMs: 1_000 })
    t.after(() => sdk.close())

    await assert.rejects(sdk.request("page.read", {}), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "UNKNOWN")
      assert.equal(err.message, "Extension request failed")
      return true
    })
    await assert.rejects(sdk.request("workspace.get", {}), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "PAUSED")
      assert.equal(err.message, "Paused now")
      return true
    })
    await assert.rejects(sdk.request("tabs.list", {}), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "PROTOCOL")
      return true
    })
  }

  // Broker scrubs non-canonical BridgeError from callbacks and non-canonical agent.error frames,
  // and disconnects an agent port that sends extra keys on agent.result / agent.error.
  {
    const harness = createMemoryBridgeHarness({
      brokerOverrides: {
        workspace: async () => {
          throw new BridgeError("NON_CANONICAL_CALLBACK", "sensitive backend trace")
        },
      },
    })
    t.after(() => harness.close())
    await assert.rejects(harness.admin.request("workspace.get", {}), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "INTERNAL")
      assert.equal(err.message, "Extension request failed")
      return true
    })
    const state = await harness.admin.request("control.state", {})
    assert.equal(state.lastActivity?.code, "INTERNAL")

    const hostileAgent = createMemoryPortPair()
    let agentDisconnected = false
    hostileAgent.client.onDisconnect.addListener(() => {
      agentDisconnected = true
    })
    let agentCalls = 0
    hostileAgent.client.onMessage.addListener((raw) => {
      const msg = raw as { kind?: string; id?: string }
      if (msg.kind !== "agent.read") return
      agentCalls++
      if (agentCalls === 1) {
        hostileAgent.client.postMessage({
          v: 1,
          kind: "agent.error",
          id: msg.id,
          code: "PAGE_SECRET_CODE",
          message: "raw dom leak",
        })
      } else {
        hostileAgent.client.postMessage({
          v: 1,
          kind: "agent.error",
          id: msg.id,
          code: "ACTION_FAILED",
          message: "bad envelope",
          unexpected: 1,
        })
      }
    })
    harness.broker.attach(hostileAgent.server, { ...harness.webSender, id: harness.extensionId }, false)

    await assert.rejects(harness.admin.request("page.read", {}), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "ACTION_FAILED")
      assert.equal(err.message, "Page action failed")
      return true
    })
    await assert.rejects(harness.admin.request("page.read", {}), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "PROTOCOL")
      return true
    })
    assert.equal(agentDisconnected, true)
  }

  // Non-canonical error response on an in-flight editor write must trigger unknown-outcome guard
  // in both low-level createClient and high-level classifyBridgeError until state is reread.
  {
    const pair = createMemoryPortPair()
    let writeRequests = 0
    const editorRef = {
      adapterId: "safe-editor",
      adapterVersion: 1,
      tabId: 7,
      documentId: "doc-write-unknown",
      origin: "http://127.0.0.1:3000",
      instanceId: "inst-1",
    }
    pair.server.onMessage.addListener((raw) => {
      const msg = raw as { kind?: string; id?: string; method?: string }
      if (msg.kind !== "request") return
      if (msg.method === "bridge.info") {
        pair.server.postMessage({
          v: 1,
          kind: "result",
          id: msg.id,
          value: { version: 1, epoch: "epoch-write-unknown", instance: "a".repeat(32), context: "web" },
        })
      } else if (msg.method === "editor.content.insert") {
        writeRequests++
        pair.server.postMessage({
          v: 1,
          kind: "error",
          id: msg.id,
          code: "UNRECOGNIZED_WRITE_STATUS",
          message: "opaque failure",
        })
      }
    })
    const sdk = createClient({ connect: () => pair.client, timeoutMs: 1_000 })
    t.after(() => sdk.close())

    const writeParams = {
      reference: editorRef,
      content: { format: "text" as const, value: "hello" },
      confirm: true as const,
    }
    await assert.rejects(sdk.request("editor.content.insert", writeParams), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "UNKNOWN")
      assert.match(err.message, /outcome may be unknown/i)
      return true
    })
    assert.equal(writeRequests, 1)
    assert.equal(sdk.isEditorOutcomeUnknown(editorRef), true)
    assert.equal(
      classifyBridgeError(new BridgeError("UNKNOWN", "Extension request failed"), { operation: "write" }).category,
      "unknown_outcome",
    )
    assert.equal(
      classifyBridgeError(new BridgeError("UNKNOWN", "Extension request failed"), { operation: "write" }).requiresReread,
      true,
    )
    // Second write before reread is blocked locally and never sent over the port.
    await assert.rejects(sdk.request("editor.content.insert", writeParams), { code: "EDITOR_RESULT_UNKNOWN" })
    assert.equal(writeRequests, 1)
  }

  // Broker validates malformed unmatched agent frames before pending lookup, and attachPageAgent validates
  // envelopes before checking optional handler availability.
  {
    const harness = createMemoryBridgeHarness()
    t.after(() => harness.close())
    const lateAgent = createMemoryPortPair()
    let lateDisconnected = false
    lateAgent.client.onDisconnect.addListener(() => {
      lateDisconnected = true
    })
    harness.broker.attach(lateAgent.server, { ...harness.webSender, id: harness.extensionId }, false)
    // Valid unmatched late agent.result is ignored without disconnecting.
    lateAgent.client.postMessage({ v: 1, kind: "agent.result", id: "stale_req_1", value: null })
    await delay(10)
    assert.equal(lateDisconnected, false)
    // Malformed unmatched agent.result with extra field disconnects the agent immediately.
    lateAgent.client.postMessage({ v: 1, kind: "agent.result", id: "stale_req_2", value: null, extra: true })
    await delay(10)
    assert.equal(lateDisconnected, true)

    // Broker callback throwing a BridgeError with mutating code getter cannot switch INTERNAL -> PAUSED
    // or leak message across activity recording and wire response.
    let wsGetterReads = 0
    const mutatingBrokerHarness = createMemoryBridgeHarness({
      brokerOverrides: {
        workspace: async () => {
          const err = new BridgeError("INTERNAL", "token=fixture")
          Object.defineProperty(err, "code", {
            configurable: true,
            get() {
              wsGetterReads++
              return wsGetterReads <= 3 ? "INTERNAL" : "PAUSED"
            },
          })
          throw err
        },
      },
    })
    t.after(() => mutatingBrokerHarness.close())
    await assert.rejects(mutatingBrokerHarness.admin.request("workspace.get", {}), (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "INTERNAL")
      assert.equal(err.message, "Extension request failed")
      return true
    })
    assert.equal(wsGetterReads, 0)
    const mutState = await mutatingBrokerHarness.admin.request("control.state", {})
    assert.equal(mutState.lastActivity?.code, "INTERNAL")

    // capturePage callback throwing a PAUSED BridgeError with a tampered PAYLOAD_TOO_LARGE getter
    // cannot convert the error into a successful "too-large" response.
    {
      let captureGetterReads = 0
      const captureErr = new BridgeError("PAUSED", "Agent paused during capture")
      Object.defineProperty(captureErr, "code", {
        configurable: true,
        get() {
          captureGetterReads++
          return "PAYLOAD_TOO_LARGE"
        },
      })
      const captureHarness = createMemoryBridgeHarness({
        brokerOverrides: {
          capturePage: async () => {
            throw captureErr
          },
        },
      })
      t.after(() => captureHarness.close())
      const page = { title: "Demo", url: `${captureHarness.origin}/`, selection: "" }
      captureHarness.attachAgent({
        read: () => page,
        observe: () => ({
          page,
          viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
          sensitiveFields: false,
        }),
      })
      const webClient = captureHarness.client()
      await captureHarness.approve(webClient, ["page.observe"])
      await assert.rejects(webClient.request("page.observe", { includeScreenshot: true }), (err: unknown) => {
        assert(err instanceof BridgeError)
        assert.equal(err.code, "PAUSED")
        return true
      })
      assert.equal(captureGetterReads, 0)
      const capState = await captureHarness.admin.request("control.state", {})
      assert.equal(capState.lastActivity?.outcome, "error")
      assert.equal(capState.lastActivity?.code, "PAUSED")
    }

    // Page Agent handler throwing a BridgeError with mutating code getter cannot emit a non-canonical code.
    {
      let agentGetterReads = 0
      const pair = createMemoryPortPair()
      const replies: Array<{ kind?: string; code?: string; message?: string }> = []
      pair.server.onMessage.addListener((msg) => replies.push(msg as { kind?: string; code?: string; message?: string }))
      const dispose = attachPageAgent(pair.client, {
        read: () => ({ title: "T", url: "http://127.0.0.1:3000/", selection: "" }),
        observe: () => {
          const err = new BridgeError("PAUSED", "Paused safely")
          Object.defineProperty(err, "code", {
            configurable: true,
            get() {
              agentGetterReads++
              return agentGetterReads === 1 ? "PAUSED" : "UNLISTED"
            },
          })
          throw err
        },
      })
      t.after(dispose)
      pair.server.postMessage({ v: 1, kind: "agent.observe", id: "obs_mut" })
      await delay(10)
      assert.equal(replies.length, 1)
      assert.equal(replies[0]?.kind, "agent.error")
      assert.equal(replies[0]?.code, "PAUSED")
      assert.equal(replies[0]?.message, "Paused safely")
      assert.equal(agentGetterReads, 0)
    }

    for (const frame of [
      { v: 1, kind: "agent.observe", id: "bad_obs", extra: true },
      { v: 1, kind: "agent.wait", id: "bad_wait", condition: { kind: "text", text: "ok" }, extra: true },
      { v: 1, kind: "agent.action", id: "bad_act", action: { action: "scroll", deltaX: 0, deltaY: 10 }, extra: true },
      { v: 1, kind: "agent.editor.commit", id: "bad_commit_null", operation: null },
      { v: 1, kind: "agent.editor.commit", id: "bad_commit_extra", operation: {}, extra: true },
    ]) {
      const pair = createMemoryPortPair()
      let disconnected = false
      const replies: unknown[] = []
      pair.server.onMessage.addListener((msg) => replies.push(msg))
      pair.server.onDisconnect.addListener(() => {
        disconnected = true
      })
      const dispose = attachPageAgent(pair.client, () => ({ title: "T", url: "http://127.0.0.1:3000/", selection: "" }))
      t.after(dispose)
      pair.server.postMessage(frame)
      await delay(10)
      assert.equal(disconnected, true, `Expected malformed ${frame.kind} to disconnect even without handler`)
      assert.equal(replies.length, 0, `Malformed ${frame.kind} must not receive UNSUPPORTED`)
    }
  }

  // Editor adapter custom error codes remain backwards-compatible internally and map to ACTION_FAILED at the protocol boundary.
  const baseAdapter = {
    descriptor: {
      id: "err-check-editor",
      version: 1,
      origins: ["http://127.0.0.1:3000"],
      capabilities: ["editor.state.read"] as const,
      maxInputChars: editorLimits.inputChars,
      maxOutputChars: editorLimits.outputChars,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    identity: () => null,
    mainWorld: () => ({}),
  }
  assert.throws(
    () =>
      verifyEditorAdapterCompliance({
        ...baseAdapter,
        errors: { bad_lowercase: "Invalid key" },
      }),
    /Invalid editor adapter registry/,
  )
  assert.throws(
    () =>
      verifyEditorAdapterCompliance({
        ...baseAdapter,
        errors: { EDITOR_NOT_READY: "\n\t  " },
      }),
    /Invalid editor adapter registry/,
  )
  assert.doesNotThrow(() =>
    verifyEditorAdapterCompliance({
      ...baseAdapter,
      errors: { CUSTOM_ADAPTER_LIMIT: "Quota\nreached", EDITOR_NOT_READY: "Editor is still loading" },
    }),
  )
  const customRuntime = createEditorRuntime(
    [
      {
        ...baseAdapter,
        errors: { CUSTOM_ADAPTER_LIMIT: "Quota\nreached", EDITOR_NOT_READY: "Editor is still loading" },
      },
    ],
    async () => ({ error: "CUSTOM_ADAPTER_LIMIT" }),
  )
  await assert.rejects(
    customRuntime.invoke({
      method: "editor.state.read",
      reference: {
        adapterId: "err-check-editor",
        adapterVersion: 1,
        tabId: 7,
        documentId: "doc-1",
        origin: "http://127.0.0.1:3000",
        instanceId: "inst-1",
      },
      expiresAt: Date.now() + 5_000,
      salt: "salt1234",
    }),
    (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "ACTION_FAILED")
      assert.equal(err.message, "Quota reached")
      return true
    },
  )

  // createEditorRuntime snapshots execute() results strictly once so mutating getters cannot bypass
  // custom-error mapping or output schema maxLength validation.
  let editorErrReads = 0
  const mutatingErrRuntime = createEditorRuntime(
    [
      {
        ...baseAdapter,
        errors: { CUSTOM_ADAPTER_LIMIT: "Quota reached", EDITOR_NOT_READY: "Not ready" },
      },
    ],
    async () => ({
      get error() {
        editorErrReads++
        return editorErrReads === 1 ? "CUSTOM_ADAPTER_LIMIT" : "EDITOR_NOT_READY"
      },
    }),
  )
  await assert.rejects(
    mutatingErrRuntime.invoke({
      method: "editor.state.read",
      reference: {
        adapterId: "err-check-editor",
        adapterVersion: 1,
        tabId: 7,
        documentId: "doc-1",
        origin: "http://127.0.0.1:3000",
        instanceId: "inst-1",
      },
      expiresAt: Date.now() + 5_000,
      salt: "salt1234",
    }),
    (err: unknown) => {
      assert(err instanceof BridgeError)
      assert.equal(err.code, "ACTION_FAILED")
      return true
    },
  )
  assert.equal(editorErrReads, 1)

  let schemaTextReads = 0
  const mutatingSchemaRuntime = createEditorRuntime(
    [
      {
        ...baseAdapter,
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: {
              type: "object" as const,
              properties: { text: { type: "string" as const, maxLength: 2 } },
              required: ["text"],
              additionalProperties: false,
            },
          },
        ],
      },
    ],
    async () => ({
      get text() {
        schemaTextReads++
        return schemaTextReads === 1 ? "OK" : "changed"
      },
    }),
  )
  const schemaOut = (await mutatingSchemaRuntime.invoke({
    method: "editor.state.read",
    reference: {
      adapterId: "err-check-editor",
      adapterVersion: 1,
      tabId: 7,
      documentId: "doc-1",
      origin: "http://127.0.0.1:3000",
      instanceId: "inst-1",
    },
    expiresAt: Date.now() + 5_000,
    salt: "salt1234",
  })) as { text: string }
  assert.equal(schemaTextReads, 1)
  assert.equal(schemaOut.text, "OK")
})

test("Round 11 hardening: capturePage hidden/symbol/proto-mutating properties, persisted grant detachment, MCP single-pass snapshot, editor final bounds & hidden error keys, strict base64, and v1 descriptor compat", async (t) => {
  // 1. capturePage rejects non-enumerable own keys, own Symbols, and getters that mutate prototype/own properties.
  const baseShot = { dataUrl: "data:image/jpeg;base64,AAAA", mimeType: "image/jpeg" as const }
  const hiddenWidthShot = Object.defineProperty({ ...baseShot }, "width", { value: "bad" })
  const symbolExtraShot = { ...baseShot, [Symbol("extra")]: true }
  const protoMutatingShot = {
    get dataUrl() {
      delete (this as Record<string, unknown>).mimeType
      Object.setPrototypeOf(this, { mimeType: "image/jpeg" })
      return baseShot.dataUrl
    },
    mimeType: "image/png",
  }
  for (const badShot of [hiddenWidthShot, symbolExtraShot, protoMutatingShot]) {
    const h = createMemoryBridgeHarness({
      brokerOverrides: { capturePage: async () => badShot as never },
    })
    t.after(() => h.close())
    const p = { title: "BadShot", url: `${h.origin}/`, selection: "" }
    h.attachAgent({
      read: () => p,
      observe: () => ({
        page: p,
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        sensitiveFields: false,
      }),
    })
    const web = h.client()
    await h.approve(web, ["page.observe"])
    await assert.rejects(web.request("page.observe", { includeScreenshot: true }), { code: "PROTOCOL" })
  }

  // 2. Persisted grants loaded from loadGrants and passed to saveGrants are fully detached from caller references.
  const externalCaps = ["workspace.read"]
  const origin = "http://127.0.0.1:3000"
  const loadedEnvelope = {
    version: 1,
    grants: [
      {
        id: "grant_detached_1",
        key: `web:${origin}:7:document-one`,
        origin,
        tabId: 7,
        documentId: "document-one",
        capabilities: externalCaps,
        expiresAt: Date.now() + 60_000,
      },
    ],
  }
  let savedRef: unknown
  const detachedHarness = createMemoryBridgeHarness({
    brokerOverrides: {
      loadGrants: async () => loadedEnvelope,
      saveGrants: async (value) => {
        savedRef = value
      },
    },
  })
  t.after(() => detachedHarness.close())
  detachedHarness.attachAgent({
    read: () => ({ title: "Detached", url: `${origin}/`, selection: "" }),
  })
  const webDetached = detachedHarness.client()
  assert.deepEqual(await webDetached.request("workspace.get", {}), { name: "Workspace" })
  await assert.rejects(webDetached.request("page.read", {}), { code: "NOT_AUTHORIZED" })
  // Mutating the external capabilities array returned by loadGrants must not escalate live broker grants.
  externalCaps.push("page.read")
  await assert.rejects(webDetached.request("page.read", {}), { code: "NOT_AUTHORIZED" })
  // Approve another capability to trigger saveGrants, then mutate the saved copy and confirm live isolation.
  await detachedHarness.approve(webDetached, ["tabs.read"])
  assert.ok(savedRef && typeof savedRef === "object")
  const savedGrants = (savedRef as { grants: Array<{ capabilities: string[] }> }).grants
  savedGrants[0]?.capabilities.push("page.read")
  await assert.rejects(webDetached.request("page.read", {}), { code: "NOT_AUTHORIZED" })

  // 3. MCP handleMessage snapshots incoming requests once so mutating id getters cannot exceed response size limits.
  let mcpIdReads = 0
  const mcpServer = createMcpBrowserAgentServer(async () => ({ ok: true }))
  const mcpPing = await mcpServer.handleMessage({
    jsonrpc: "2.0",
    method: "ping",
    get id() {
      return ++mcpIdReads === 5 ? "x".repeat(160_000) : 1
    },
  })
  assert.equal(mcpIdReads, 1)
  assert.deepEqual(mcpPing, { jsonrpc: "2.0", id: 1, result: {} })
  const oversizedMcpId = await mcpServer.handleMessage({
    jsonrpc: "2.0",
    method: "ping",
    get id() {
      return "x".repeat(160_000)
    },
  })
  assert.equal(oversizedMcpId?.id, null)
  assert.equal(oversizedMcpId?.error?.code, -32600)
  assert.ok(new TextEncoder().encode(JSON.stringify(oversizedMcpId)).length < 256)

  // 4. createEditorRuntime enforces bounded JSON on final editor.state.read return value and detaches adapter descriptor.
  const mutableDescriptor = {
    id: "final-bounds-editor",
    version: 1,
    origins: [origin],
    capabilities: ["editor.state.read" as const],
    maxInputChars: 128,
    maxOutputChars: 128,
  }
  const freeSchemaAdapter = {
    descriptor: mutableDescriptor,
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    identity: () => ({ id: "final-bounds-editor", version: 1, instance: "inst-1" }),
    mainWorld: () => ({}),
  }
  const nearLimitRuntime = createEditorRuntime([freeSchemaAdapter], async () => ({ text: "x".repeat(131_000) }))
  const baseOp = {
    method: "editor.state.read" as const,
    reference: {
      adapterId: "final-bounds-editor",
      adapterVersion: 1,
      tabId: 7,
      documentId: "doc-1",
      origin,
      instanceId: "inst-1",
    },
    expiresAt: Date.now() + 5_000,
    salt: "salt1234",
  }
  assert.equal(boundedJson({ text: "x".repeat(131_000) }), true)
  await assert.rejects(nearLimitRuntime.invoke(baseOp), { code: "PROTOCOL" })

  const detachedEditorRuntime = createEditorRuntime([freeSchemaAdapter], async () => ({ ready: true }))
  const stateResult = (await detachedEditorRuntime.invoke(baseOp)) as {
    ready: boolean
    adapter: typeof mutableDescriptor
  }
  assert.equal(boundedJson(stateResult), true)
  assert.notEqual(stateResult.adapter, mutableDescriptor)
  assert.deepEqual(stateResult.adapter, mutableDescriptor)
  // Mutating original descriptor after registration must not widen runtime origins or affect returned adapter.
  mutableDescriptor.origins.push("https://untrusted.example")
  await assert.rejects(
    detachedEditorRuntime.invoke({
      ...baseOp,
      reference: { ...baseOp.reference, origin: "https://untrusted.example" },
    }),
    { code: "ADAPTER_NOT_FOUND" },
  )

  // 5. Editor error registration rejects non-enumerable and Symbol error keys consistently with lookup.
  const hiddenBadErrors = Object.defineProperty({}, "bad_lowercase", { value: "hidden" }) as Record<string, string>
  assert.throws(
    () =>
      createEditorRuntime(
        [{ ...freeSchemaAdapter, descriptor: { ...mutableDescriptor, origins: [origin] }, errors: hiddenBadErrors }],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )
  const symbolErrors = { [Symbol("extra")]: "hidden" } as unknown as Record<string, string>
  assert.throws(
    () =>
      createEditorRuntime(
        [{ ...freeSchemaAdapter, descriptor: { ...mutableDescriptor, origins: [origin] }, errors: symbolErrors }],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )

  // 6. Strict Base64 validation in decodeScreenshot and MCP image extraction.
  for (const invalidBase64 of ["====", "===", "AAA", "AA=A", "AB==", "AAB="]) {
    assert.throws(
      () =>
        decodeScreenshot({
          dataUrl: `data:image/jpeg;base64,${invalidBase64}`,
          mimeType: "image/jpeg",
          width: 1,
          height: 1,
          pixelRatio: 1,
        }),
      { code: "PROTOCOL" },
    )
  }
  for (const validBase64 of ["AA==", "YQ==", "/w==", "YWI=", "//8=", "YWJj", "AAAA"]) {
    const decoded = decodeScreenshot({
      dataUrl: `data:image/png;base64,${validBase64}`,
      mimeType: "image/png",
      width: 1,
      height: 1,
      pixelRatio: 1,
    })
    assert.equal(decoded.mimeType, "image/png")
    assert.equal(decoded.dataUrl, `data:image/png;base64,${validBase64}`)
  }
  const invalidBase64Mcp = createMcpBrowserAgentServer(async () => ({
    page: { title: "T", url: origin, selection: "" },
    screenshot: { dataUrl: "data:image/jpeg;base64,====", mimeType: "image/jpeg", width: 1, height: 1, pixelRatio: 1 },
  }))
  const invalidShotRes = await invalidBase64Mcp.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  const invalidShotContent = invalidShotRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(invalidShotContent.length, 1)
  assert.equal(invalidShotContent[0]?.type, "text")
  assert.equal(
    (JSON.parse(String(invalidShotContent[0]?.text)) as { screenshot: Record<string, unknown> }).screenshot.dataUrl,
    undefined,
  )

  // 7. v1 BrowserAgentDescriptor remains backwards compatible without authorizationModels while browserAgentDescriptor populates it.
  const v1Descriptor: BrowserAgentDescriptor = {
    apiVersion: 1,
    capabilities: [],
    transports: ["chrome-port"],
    authorization: "document-scoped",
  }
  assert.equal(v1Descriptor.authorizationModels, undefined)
  assert.equal(browserAgentDescriptor.authorizationModels.web, "document-scoped")

  // Round 12 hardening:
  // (a) MCP screenshot missing mimeType emits only text block (no image block).
  const missingMimeMcp = createMcpBrowserAgentServer(async () => ({
    page: { title: "T", url: origin, selection: "" },
    screenshot: { dataUrl: "data:image/png;base64,YQ==", width: 1, height: 1, pixelRatio: 1 },
  }))
  const missingMimeRes = await missingMimeMcp.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  const missingMimeContent = missingMimeRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(missingMimeContent.length, 1)
  assert.equal(missingMimeContent[0]?.type, "text")
  assert.equal(
    (JSON.parse(String(missingMimeContent[0]?.text)) as { screenshot: Record<string, unknown> }).screenshot.dataUrl,
    undefined,
  )

  // Mismatched screenshot mimeType also strips raw dataUrl from the fallback text block.
  const mismatchedMimeMcp = createMcpBrowserAgentServer(async () => ({
    page: { title: "T", url: origin, selection: "" },
    screenshot: { dataUrl: "data:image/png;base64,YQ==", mimeType: "image/jpeg", width: 1, height: 1, pixelRatio: 1 },
  }))
  const mismatchedMimeRes = await mismatchedMimeMcp.handleMessage({
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  const mismatchedMimeContent = mismatchedMimeRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(mismatchedMimeContent.length, 1)
  assert.equal(mismatchedMimeContent[0]?.type, "text")
  assert.equal(
    (JSON.parse(String(mismatchedMimeContent[0]?.text)) as { screenshot: Record<string, unknown> }).screenshot.dataUrl,
    undefined,
  )

  // (b) MCP snapshots tool results once before buildMcpToolContent so mutating mimeType getters cannot desync text & image.
  let mcpMimeReads = 0
  const mutatingMimeMcp = createMcpBrowserAgentServer(async () => ({
    page: { title: "T", url: origin, selection: "" },
    screenshot: {
      dataUrl: "data:image/png;base64,YQ==",
      get mimeType() {
        return ++mcpMimeReads <= 2 ? "image/png" : "image/jpeg"
      },
      width: 1,
      height: 1,
      pixelRatio: 1,
    },
  }))
  const mutatingMimeRes = await mutatingMimeMcp.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  assert.equal(mcpMimeReads, 1)
  const mutatingMimeContent = mutatingMimeRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(mutatingMimeContent.length, 2)
  assert.equal(mutatingMimeContent[1]?.type, "image")
  assert.equal(mutatingMimeContent[1]?.mimeType, "image/png")
  const mutatingMeta = JSON.parse(String(mutatingMimeContent[0]?.text)) as { screenshot: { mimeType: string } }
  assert.equal(mutatingMeta.screenshot.mimeType, "image/png")

  // (c) Mutating the caller's adapters array or original adapter metadata after registration does not affect
  // the frozen registration snapshots passed to `execute()` or runtime lookups, and fails closed if `identity()`
  // reads a mutated descriptor ID.
  const stableMethods = [
    {
      name: "editor.state.read" as const,
      inputSchema: { type: "object" as const },
      outputSchema: { type: "object" as const },
    },
  ]
  const stableErrors: Record<string, string> = { LOCAL: "original" }
  const stableAdapter = {
    descriptor: {
      id: "stable-array-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: stableMethods,
    errors: stableErrors,
    identity() {
      return { id: this.descriptor.id, version: this.descriptor.version, instance: "inst-1" }
    },
    mainWorld: () => ({}),
  }
  const callerAdapters = [stableAdapter]
  const pageHandlers = createEditorPageHandlers(callerAdapters)
  const arrayCopyRuntime = createEditorRuntime(callerAdapters, async (receivedAdapter) => ({
    ready: true,
    seenId: receivedAdapter.descriptor.id,
    seenError: receivedAdapter.errors?.LOCAL,
    seenMethods: receivedAdapter.mainWorldMethods.length,
  }))
  stableErrors.LOCAL = "changed"
  stableMethods.length = 0
  callerAdapters[0] = { ...stableAdapter }
  callerAdapters.length = 0
  assert.deepEqual(pageHandlers.editorIdentity(), { id: "stable-array-editor", version: 1, instance: "inst-1" })
  stableAdapter.descriptor.id = "changed"
  assert.equal(pageHandlers.editorIdentity(), null)
  const stableRes = (await arrayCopyRuntime.invoke({
    ...baseOp,
    reference: { ...baseOp.reference, adapterId: "stable-array-editor" },
  })) as { ready: boolean; seenId: string; seenError: string; seenMethods: number; adapter: { id: string } }
  assert.equal(stableRes.ready, true)
  assert.equal(stableRes.seenId, "stable-array-editor")
  assert.equal(stableRes.seenError, "original")
  assert.equal(stableRes.seenMethods, 1)
  assert.equal(stableRes.adapter.id, "stable-array-editor")

  // Round 14 hardening:
  // (a) Legal nested EditorJsonSchema up to depth 8 registers cleanly, while depth 9 is rejected.
  const makeNestedSchema = (levels: number) => {
    let schema: Record<string, unknown> = { type: "string" }
    for (let i = 0; i < levels; i++) schema = { type: "object", properties: { child: schema } }
    return schema as EditorJsonSchema
  }
  for (const depth of [5, 8]) {
    const nestedAdapter = {
      descriptor: {
        id: `nested-depth-${depth}`,
        version: 1,
        origins: [origin],
        capabilities: ["editor.state.read" as const],
        maxInputChars: 128,
        maxOutputChars: 128,
      },
      mainWorldMethods: [
        {
          name: "editor.state.read" as const,
          inputSchema: { type: "object" as const },
          outputSchema: makeNestedSchema(depth),
        },
      ],
      identity: () => ({ id: `nested-depth-${depth}`, version: 1, instance: "inst-nested" }),
      mainWorld: () => ({}),
    }
    const nestedHandlers = createEditorPageHandlers([nestedAdapter])
    const nestedRuntime = createEditorRuntime([nestedAdapter], async () => ({}))
    assert.deepEqual(nestedHandlers.editorIdentity(), {
      id: `nested-depth-${depth}`,
      version: 1,
      instance: "inst-nested",
    })
    assert.equal(nestedRuntime.descriptors[0]?.id, `nested-depth-${depth}`)
  }
  assert.throws(
    () =>
      createEditorRuntime(
        [
          {
            descriptor: {
              id: "nested-depth-9",
              version: 1,
              origins: [origin],
              capabilities: ["editor.state.read" as const],
              maxInputChars: 128,
              maxOutputChars: 128,
            },
            mainWorldMethods: [
              {
                name: "editor.state.read" as const,
                inputSchema: { type: "object" as const },
                outputSchema: makeNestedSchema(9),
              },
            ],
            identity: () => ({ id: "nested-depth-9", version: 1, instance: "inst-nested" }),
            mainWorld: () => ({}),
          },
        ],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )

  // (b) Class-instance adapters with `#private` fields work through compliance checks, page handlers, and runtime
  // while keeping executor/runtime metadata frozen and detached from post-registration mutation.
  class PrivateFieldEditorAdapter {
    #instance = "inst-private-1"
    descriptor = {
      id: "class-private-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const, "editor.content.insert" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    }
    mainWorldMethods = [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ]
    errors: Record<string, string> = { LOCAL: "class-original" }
    identity() {
      return { id: this.descriptor.id, version: this.descriptor.version, instance: this.#instance }
    }
    isTarget(element: { readonly tagName: string } | null) {
      return Boolean(element && element.tagName === "TEXTAREA" && this.#instance === "inst-private-1")
    }
    commit(op: EditorCommitOperation) {
      assert.equal(this.#instance, "inst-private-1")
      return {
        reference: op.reference,
        accepted: true as const,
        action: "insert" as const,
        previousRevision: op.write.revision,
        revision: op.commit.nextRevision,
        selectionFingerprint: op.commit.nextSelection,
        length: op.write.text.length,
      }
    }
    mainWorld() {
      return {}
    }
  }
  const classAdapter = new PrivateFieldEditorAdapter()
  const classCompliance = verifyEditorAdapterCompliance(classAdapter)
  assert.deepEqual(classCompliance.identity, {
    id: "class-private-editor",
    version: 1,
    instance: "inst-private-1",
  })
  const classHandlers = createEditorPageHandlers([classAdapter])
  assert.deepEqual(classHandlers.editorIdentity(), {
    id: "class-private-editor",
    version: 1,
    instance: "inst-private-1",
  })
  assert.equal(classHandlers.isRegisteredEditorTarget(null), false)
  assert.equal(classHandlers.isRegisteredEditorTarget({ tagName: "TEXTAREA" }), true)
  const classCommitResult = classHandlers.editorCommit({
    method: "editor.content.insert",
    reference: {
      adapterId: "class-private-editor",
      adapterVersion: 1,
      tabId: 7,
      documentId: "doc-1",
      origin,
      instanceId: "instprefix_inst-private-1",
    },
    expiresAt: Date.now() + 5_000,
    salt: "salt1234",
    write: {
      action: "insert",
      revision: "a".repeat(64),
      selectionFingerprint: "b".repeat(64),
      text: "hi",
    },
    commit: {
      before: "hello",
      start: 0,
      end: 0,
      nextRevision: "c".repeat(64),
      nextSelection: "d".repeat(64),
    },
  })
  assert.equal(classCommitResult.accepted, true)
  assert.equal(classCommitResult.length, 2)
  const classRuntime = createEditorRuntime([classAdapter], async (received) => ({
    seenId: received.descriptor.id,
    seenError: received.errors?.LOCAL,
    seenMethods: received.mainWorldMethods.length,
  }))
  assert.equal(Object.isFrozen(classRuntime.descriptors), true)
  assert.equal(Object.isFrozen(classRuntime.descriptors[0]), true)
  assert.equal(Object.isFrozen(classRuntime.descriptors[0]?.origins), true)
  // Mutating original class instance metadata after registration must not affect executor/runtime snapshots.
  classAdapter.descriptor.id = "mutated-class"
  classAdapter.errors.LOCAL = "mutated-error"
  classAdapter.mainWorldMethods.length = 0
  const classRes = (await classRuntime.invoke({
    ...baseOp,
    reference: { ...baseOp.reference, adapterId: "class-private-editor" },
  })) as { seenId: string; seenError: string; seenMethods: number; adapter: { id: string } }
  assert.equal(classRes.seenId, "class-private-editor")
  assert.equal(classRes.seenError, "class-original")
  assert.equal(classRes.seenMethods, 1)
  assert.equal(classRes.adapter.id, "class-private-editor")

  // Round 15 hardening:
  // (a) Schema with >256 properties (257 properties at depth 5, 262 nodes total) registers cleanly.
  const wideProps = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`k${i}`, { type: "string" as const }]))
  let wideSchema: EditorJsonSchema = { type: "object", properties: wideProps }
  for (let i = 0; i < 4; i++) wideSchema = { type: "object", properties: { child: wideSchema } }
  const wideRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "wide-schema-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          { name: "editor.state.read" as const, inputSchema: { type: "object" as const }, outputSchema: wideSchema },
        ],
        identity: () => ({ id: "wide-schema-editor", version: 1, instance: "inst-wide" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(wideRuntime.descriptors[0]?.id, "wide-schema-editor")
  assert.equal(Object.isFrozen(wideRuntime.descriptors), true)
  assert.equal(Object.isFrozen(wideRuntime.descriptors[0]), true)

  // (b) Plain-object adapter with own helper field (`this.instance`) works through compliance and registered handlers
  // while preserving `this === adapter` and failing closed if `descriptor.id` is mutated after registration.
  const plainWithField = {
    descriptor: {
      id: "plain-helper-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    instance: "inst-helper-1",
    identity() {
      return { id: this.descriptor.id, version: this.descriptor.version, instance: this.instance }
    },
    mainWorld: () => ({}),
  }
  const plainCompliance = verifyEditorAdapterCompliance(plainWithField)
  assert.deepEqual(plainCompliance.identity, {
    id: "plain-helper-editor",
    version: 1,
    instance: "inst-helper-1",
  })
  const plainHandlers = createEditorPageHandlers([plainWithField])
  assert.deepEqual(decodeEditorIdentity(plainHandlers.editorIdentity()), {
    id: "plain-helper-editor",
    version: 1,
    instance: "inst-helper-1",
  })
  plainWithField.descriptor.id = "mutated-plain-helper"
  assert.equal(plainHandlers.editorIdentity(), null)

  // Round 16 hardening: legal `toJSON` schema property name & repeated `required` entries register cleanly.
  const toJsonSchemaRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "tojson-prop-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: {
              type: "object" as const,
              properties: { toJSON: { type: "string" as const }, x: { type: "string" as const } },
              required: Array(4_097).fill("x"),
            },
          },
        ],
        identity: () => ({ id: "tojson-prop-editor", version: 1, instance: "inst-tojson" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({ toJSON: "ok", x: "val" }),
  )
  assert.equal(toJsonSchemaRuntime.descriptors[0]?.id, "tojson-prop-editor")
  const toJsonRes = (await toJsonSchemaRuntime.invoke({
    ...baseOp,
    reference: { ...baseOp.reference, adapterId: "tojson-prop-editor" },
  })) as { toJSON: string; x: string }
  assert.equal(toJsonRes.toJSON, "ok")
  assert.equal(toJsonRes.x, "val")

  // Round 17 hardening:
  // (a) Malformed non-object `screenshot` values (string dataUrl or array) are stripped in MCP fallback text blocks.
  for (const malformedShot of ["data:image/png;base64,YQ==", [{ dataUrl: "data:image/png;base64,YQ==" }]]) {
    const malformedShotMcp = createMcpBrowserAgentServer(async () => ({
      page: { title: "T", url: origin, selection: "" },
      screenshot: malformedShot,
    }))
    const res = await malformedShotMcp.handleMessage({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
    })
    const content = res?.result?.content as Array<Record<string, unknown>>
    assert.equal(content.length, 1)
    assert.equal(content[0]?.type, "text")
    assert.equal(String(content[0]?.text).includes("data:image/png"), false)
    assert.equal((JSON.parse(String(content[0]?.text)) as Record<string, unknown>).screenshot, undefined)
  }

  // (b) Stateful plain-object adapter lazily mutating non-metadata fields (`this.instance ??= ...`) works
  // through compliance and registered handlers while failing closed if `descriptor.id` is mutated.
  const statefulPlainAdapter = {
    descriptor: {
      id: "stateful-plain-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    instance: null as string | null,
    identity() {
      this.instance ??= "inst-lazy-1"
      return { id: this.descriptor.id, version: this.descriptor.version, instance: this.instance }
    },
    mainWorld: () => ({}),
  }
  const statefulCompliance = verifyEditorAdapterCompliance(statefulPlainAdapter)
  assert.deepEqual(statefulCompliance.identity, {
    id: "stateful-plain-editor",
    version: 1,
    instance: "inst-lazy-1",
  })
  const statefulHandlers = createEditorPageHandlers([statefulPlainAdapter])
  assert.deepEqual(decodeEditorIdentity(statefulHandlers.editorIdentity()), {
    id: "stateful-plain-editor",
    version: 1,
    instance: "inst-lazy-1",
  })
  statefulPlainAdapter.descriptor.id = "mutated-stateful"
  assert.equal(statefulHandlers.editorIdentity(), null)

  // (c) Large valid schema with 4,095 properties (4,097 nodes across input+output) matches `validEditorJsonSchema`.
  const hugeProps = Object.fromEntries(Array.from({ length: 4_095 }, (_, i) => [`k${i}`, { type: "string" as const }]))
  const hugeSchemaRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "huge-schema-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: { type: "object" as const, properties: hugeProps },
          },
        ],
        identity: () => ({ id: "huge-schema-editor", version: 1, instance: "inst-huge" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(hugeSchemaRuntime.descriptors[0]?.id, "huge-schema-editor")

  // Round 18 hardening:
  // (a) MCP screenshot object allowlists only validated width/height/pixelRatio/mimeType metadata so nested or
  // malformed fields (`preview: { dataUrl }`, `mimeType: dataUrl`) never leak raw image data into text blocks.
  const nestedDataUrl = "data:image/png;base64,YQ=="
  const nestedShotMcp = createMcpBrowserAgentServer(async () => ({
    page: { title: "T", url: origin, selection: "" },
    screenshot: { dataUrl: nestedDataUrl, mimeType: "image/png", preview: { dataUrl: nestedDataUrl } },
  }))
  const nestedShotRes = await nestedShotMcp.handleMessage({
    jsonrpc: "2.0",
    id: 33,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  const nestedShotContent = nestedShotRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(nestedShotContent.length, 2)
  assert.equal(String(nestedShotContent[0]?.text).includes(nestedDataUrl), false)
  assert.deepEqual((JSON.parse(String(nestedShotContent[0]?.text)) as Record<string, unknown>).screenshot, {
    mimeType: "image/png",
  })

  const badMimeFieldMcp = createMcpBrowserAgentServer(async () => ({
    page: { title: "T", url: origin, selection: "" },
    screenshot: { mimeType: nestedDataUrl },
  }))
  const badMimeFieldRes = await badMimeFieldMcp.handleMessage({
    jsonrpc: "2.0",
    id: 34,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  const badMimeFieldContent = badMimeFieldRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(badMimeFieldContent.length, 1)
  assert.equal(String(badMimeFieldContent[0]?.text).includes(nestedDataUrl), false)
  assert.equal((JSON.parse(String(badMimeFieldContent[0]?.text)) as Record<string, unknown>).screenshot, undefined)

  // (b) Sparse `required` arrays (including prototype-filled holes), non-enumerable `properties` referenced by
  // `required`, and hidden non-enumerable `toJSON` are consistently rejected by both `validEditorJsonSchema` and
  // `createEditorRuntime`, while empty `required: []` without `properties` remains valid in both.
  const sparseRequiredSchema = { type: "object", properties: { x: { type: "string" } }, required: new Array(1) }
  const protoHoleRequiredSchema = {
    type: "object",
    properties: { x: { type: "string" } },
    required: Object.setPrototypeOf(new Array(1), ["x"]),
  }
  const nonEnumPropSchema = {
    type: "object",
    properties: Object.defineProperty({}, "x", { value: { type: "string" } }),
    required: ["x"],
  }
  const hiddenToJsonSchema = Object.defineProperty({ type: "string" }, "toJSON", { value: () => ({}) })
  const hiddenToJsonPropsSchema = {
    type: "object",
    properties: Object.defineProperty({ x: { type: "string" } }, "toJSON", { value: () => ({}) }),
  }
  const hiddenToJsonReqSchema = {
    type: "object",
    properties: { x: { type: "string" } },
    required: Object.defineProperty(["x"], "toJSON", { value: () => [] }),
  }
  for (const invalidSchema of [
    sparseRequiredSchema,
    protoHoleRequiredSchema,
    nonEnumPropSchema,
    hiddenToJsonSchema,
    hiddenToJsonPropsSchema,
    hiddenToJsonReqSchema,
  ]) {
    assert.equal(validEditorJsonSchema(invalidSchema), false)
    assert.throws(
      () =>
        createEditorRuntime(
          [
            {
              descriptor: {
                id: "invalid-schema-parity",
                version: 1,
                origins: [origin],
                capabilities: ["editor.state.read" as const],
                maxInputChars: 128,
                maxOutputChars: 128,
              },
              mainWorldMethods: [
                {
                  name: "editor.state.read" as const,
                  inputSchema: { type: "object" as const },
                  outputSchema: invalidSchema as EditorJsonSchema,
                },
              ],
              identity: () => ({ id: "invalid-schema-parity", version: 1, instance: "inst-inv" }),
              mainWorld: () => ({}),
            },
          ],
          async () => ({}),
        ),
      /Invalid editor adapter registry/,
    )
  }

  // Empty `required: []` without `properties` stays valid across both `validEditorJsonSchema` and `createEditorRuntime`.
  const emptyRequiredSchema: EditorJsonSchema = { type: "object", required: [] }
  assert.equal(validEditorJsonSchema(emptyRequiredSchema), true)
  const emptyRequiredRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "empty-required-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: emptyRequiredSchema,
          },
        ],
        identity: () => ({ id: "empty-required-editor", version: 1, instance: "inst-empty-req" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(emptyRequiredRuntime.descriptors[0]?.id, "empty-required-editor")

  // Round 19 MCP hardening: non-object observation results (`[{ screenshot }]`) and extra observation fields
  // (`{ screenshot, preview: screenshot }`) never leak raw dataUrl into MCP text blocks.
  const observeArrayMcp = createMcpBrowserAgentServer(async () => [
    { screenshot: { dataUrl: nestedDataUrl, mimeType: "image/png" } },
  ])
  const observeArrayRes = await observeArrayMcp.handleMessage({
    jsonrpc: "2.0",
    id: 35,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  const observeArrayContent = observeArrayRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(observeArrayContent.length, 1)
  assert.equal(String(observeArrayContent[0]?.text).includes(nestedDataUrl), false)
  assert.equal(observeArrayContent[0]?.text, "{}")

  const observePreviewMcp = createMcpBrowserAgentServer(async () => ({
    screenshot: { dataUrl: nestedDataUrl, mimeType: "image/png" },
    preview: { dataUrl: nestedDataUrl, mimeType: "image/png" },
  }))
  const observePreviewRes = await observePreviewMcp.handleMessage({
    jsonrpc: "2.0",
    id: 36,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  const observePreviewContent = observePreviewRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(observePreviewContent.length, 2)
  assert.equal(String(observePreviewContent[0]?.text).includes(nestedDataUrl), false)
  assert.deepEqual(JSON.parse(String(observePreviewContent[0]?.text)), { screenshot: { mimeType: "image/png" } })

  // Round 20 hardening:
  // (a) Nested unexpected fields inside canonical observation keys (`page.preview`, `viewport.extra`,
  // `snapshot.elements[0].extra`) are dropped by MCP observation projection so nested screenshots never leak.
  const pagePreviewShot = {
    dataUrl: "data:image/png;base64,AAAA",
    mimeType: "image/png",
    width: 1,
    height: 1,
    pixelRatio: 1,
  }
  const nestedPagePreviewMcp = createMcpBrowserAgentServer(async () => ({
    screenshot: pagePreviewShot,
    page: { title: "Example", url: "https://example.org", selection: "", preview: pagePreviewShot },
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1, preview: pagePreviewShot },
    snapshot: {
      snapshotId: "snap_1",
      truncated: false,
      suppressedCount: 0,
      preview: pagePreviewShot,
      elements: [
        {
          ref: "e1",
          role: "button",
          name: "Go",
          bounds: { x: 0, y: 0, width: 10, height: 10, extra: pagePreviewShot },
          preview: pagePreviewShot,
        },
      ],
    },
  }))
  const nestedPagePreviewRes = await nestedPagePreviewMcp.handleMessage({
    jsonrpc: "2.0",
    id: 37,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true, includeSnapshot: true } },
  })
  const nestedPagePreviewContent = nestedPagePreviewRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(nestedPagePreviewContent.length, 2)
  assert.equal(String(nestedPagePreviewContent[0]?.text).includes("data:image/png"), false)
  assert.deepEqual(JSON.parse(String(nestedPagePreviewContent[0]?.text)), {
    page: { title: "Example", url: "https://example.org", selection: "" },
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    snapshot: {
      snapshotId: "snap_1",
      truncated: false,
      suppressedCount: 0,
      elements: [{ ref: "e1", role: "button", name: "Go", bounds: { x: 0, y: 0, width: 10, height: 10 } }],
    },
    screenshot: { width: 1, height: 1, pixelRatio: 1, mimeType: "image/png" },
  })

  // (b) Single-read parity between `validEditorJsonSchema` and `createEditorRuntime` for dynamic `items` getters.
  const makeDynamicItemsSchema = () => {
    let reads = 0
    return {
      schema: {
        type: "array" as const,
        get items() {
          return ++reads === 1 ? ({ type: "string" as const } as EditorJsonSchema) : (null as unknown as EditorJsonSchema)
        },
      },
      getReads: () => reads,
    }
  }
  const dynValidator = makeDynamicItemsSchema()
  assert.equal(validEditorJsonSchema(dynValidator.schema), true)
  assert.equal(dynValidator.getReads(), 1)
  const dynRuntime = makeDynamicItemsSchema()
  const dynEditorRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "dynamic-items-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: dynRuntime.schema,
          },
        ],
        identity: () => ({ id: "dynamic-items-editor", version: 1, instance: "inst-dyn" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(dynEditorRuntime.descriptors[0]?.id, "dynamic-items-editor")
  assert.equal(dynRuntime.getReads(), 1)

  // Round 21 hardening: single shared `snapshotEditorJsonSchema` guarantees 100% parity between
  // `validEditorJsonSchema` and `createEditorRuntime` across getter order, mutating `required`, and shared DAG sub-schemas.
  const makeOrderedArraySchema = () => {
    let ready = false
    return {
      type: "array" as const,
      items: {
        type: "string" as const,
        get maxLength() {
          ready = true
          return 2
        },
      },
      get maxItems() {
        return ready ? 3 : -1
      },
    }
  }
  assert.equal(validEditorJsonSchema(makeOrderedArraySchema()), true)
  const orderedRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "ordered-array-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: makeOrderedArraySchema() as EditorJsonSchema,
          },
        ],
        identity: () => ({ id: "ordered-array-editor", version: 1, instance: "inst-ord" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(orderedRuntime.descriptors[0]?.id, "ordered-array-editor")

  const makeMutatingRequiredSchema = () => {
    const properties: Record<string, unknown> = {}
    return {
      type: "object" as const,
      properties,
      get required() {
        properties.x = { type: "string" }
        return ["x"]
      },
    }
  }
  assert.equal(validEditorJsonSchema(makeMutatingRequiredSchema()), false)
  assert.throws(
    () =>
      createEditorRuntime(
        [
          {
            descriptor: {
              id: "mutating-req-editor",
              version: 1,
              origins: [origin],
              capabilities: ["editor.state.read" as const],
              maxInputChars: 128,
              maxOutputChars: 128,
            },
            mainWorldMethods: [
              {
                name: "editor.state.read" as const,
                inputSchema: { type: "object" as const },
                outputSchema: makeMutatingRequiredSchema() as EditorJsonSchema,
              },
            ],
            identity: () => ({ id: "mutating-req-editor", version: 1, instance: "inst-mreq" }),
            mainWorld: () => ({}),
          },
        ],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )

  const makeSharedSubSchema = () => {
    let reads = 0
    const shared = {
      type: "array" as const,
      get items() {
        return ++reads === 1 ? ({ type: "number" as const } as EditorJsonSchema) : (null as unknown as EditorJsonSchema)
      },
    }
    return {
      schema: { type: "object" as const, properties: { a: shared, b: shared } },
      getReads: () => reads,
    }
  }
  const sharedVal = makeSharedSubSchema()
  assert.equal(validEditorJsonSchema(sharedVal.schema), true)
  assert.equal(sharedVal.getReads(), 1)
  const sharedRt = makeSharedSubSchema()
  const sharedRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "shared-subschema-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: sharedRt.schema as EditorJsonSchema,
          },
        ],
        identity: () => ({ id: "shared-subschema-editor", version: 1, instance: "inst-shared" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(sharedRuntime.descriptors[0]?.id, "shared-subschema-editor")
  assert.equal(sharedRt.getReads(), 1)

  // Shared deep subtree reused at depth exceeding 8 must still be rejected by both.
  const deepSub = makeNestedSchema(4)
  const deepSharedOverLimit: EditorJsonSchema = {
    type: "object",
    properties: {
      shallow: deepSub,
      deep: {
        type: "object",
        properties: {
          l2: {
            type: "object",
            properties: {
              l3: {
                type: "object",
                properties: {
                  l4: {
                    type: "object",
                    properties: { l5: deepSub },
                  },
                },
              },
            },
          },
        },
      },
    },
  }
  assert.equal(validEditorJsonSchema(deepSharedOverLimit), false)
  assert.throws(
    () =>
      createEditorRuntime(
        [
          {
            descriptor: {
              id: "deep-shared-over-limit",
              version: 1,
              origins: [origin],
              capabilities: ["editor.state.read" as const],
              maxInputChars: 128,
              maxOutputChars: 128,
            },
            mainWorldMethods: [
              {
                name: "editor.state.read" as const,
                inputSchema: { type: "object" as const },
                outputSchema: deepSharedOverLimit,
              },
            ],
            identity: () => ({ id: "deep-shared-over-limit", version: 1, instance: "inst-deep" }),
            mainWorld: () => ({}),
          },
        ],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )

  // Round 22 hardening:
  // (a) O(N) frozen DAG reuse avoids exponential tree expansion (9-node 4-way DAG -> 9 unique snapshot nodes).
  let dagSchema: EditorJsonSchema = { type: "number" }
  for (let i = 0; i < 8; i++) {
    dagSchema = { type: "object", properties: { a: dagSchema, b: dagSchema, c: dagSchema, d: dagSchema } }
  }
  const snappedDag = snapshotEditorJsonSchema(dagSchema)
  assert.ok(snappedDag && snappedDag.type === "object" && snappedDag.properties)
  assert.equal(snappedDag.properties.a, snappedDag.properties.b)
  assert.equal(Object.isFrozen(snappedDag), true)
  assert.equal(Object.isFrozen(snappedDag.properties), true)
  const uniqueDagNodes = new Set<object>()
  const collectDag = (node: EditorJsonSchema) => {
    if (uniqueDagNodes.has(node)) return
    assert.equal(Object.isFrozen(node), true)
    uniqueDagNodes.add(node)
    if (node.type === "object" && node.properties) {
      assert.equal(Object.isFrozen(node.properties), true)
      for (const child of Object.values(node.properties)) collectDag(child)
    }
  }
  collectDag(snappedDag)
  assert.equal(uniqueDagNodes.size, 9)
  const dagRuntime = createEditorRuntime(
    [
      {
        descriptor: {
          id: "dag-schema-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          { name: "editor.state.read" as const, inputSchema: { type: "object" as const }, outputSchema: dagSchema },
        ],
        identity: () => ({ id: "dag-schema-editor", version: 1, instance: "inst-dag" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(dagRuntime.descriptors[0]?.id, "dag-schema-editor")

  // (b) Cache-first lookup reads prototype strictly once for shared sub-schemas and shared `properties` maps.
  const makeProtoOnceSubSchema = () => {
    let protoReads = 0
    const shared = new Proxy(
      { type: "number" as const },
      {
        getPrototypeOf(target) {
          if (++protoReads > 1) throw new Error("second prototype read")
          return Reflect.getPrototypeOf(target)
        },
      },
    )
    return { schema: { type: "object" as const, properties: { a: shared, b: shared } }, getReads: () => protoReads }
  }
  const protoSubVal = makeProtoOnceSubSchema()
  assert.equal(validEditorJsonSchema(protoSubVal.schema), true)
  assert.equal(protoSubVal.getReads(), 1)
  const protoSubRt = makeProtoOnceSubSchema()
  createEditorRuntime(
    [
      {
        descriptor: {
          id: "proto-once-sub",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: protoSubRt.schema as EditorJsonSchema,
          },
        ],
        identity: () => ({ id: "proto-once-sub", version: 1, instance: "inst-proto-sub" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(protoSubRt.getReads(), 1)

  const makeProtoOncePropsSchema = () => {
    let protoReads = 0
    const sharedProps = new Proxy(
      { x: { type: "string" as const } },
      {
        getPrototypeOf(target) {
          if (++protoReads > 1) throw new Error("second props prototype read")
          return Reflect.getPrototypeOf(target)
        },
      },
    )
    return {
      schema: {
        type: "object" as const,
        properties: {
          a: { type: "object" as const, properties: sharedProps },
          b: { type: "object" as const, properties: sharedProps },
        },
      },
      getReads: () => protoReads,
    }
  }
  const protoPropsVal = makeProtoOncePropsSchema()
  assert.equal(validEditorJsonSchema(protoPropsVal.schema), true)
  assert.equal(protoPropsVal.getReads(), 1)
  const protoPropsRt = makeProtoOncePropsSchema()
  createEditorRuntime(
    [
      {
        descriptor: {
          id: "proto-once-props",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: protoPropsRt.schema as EditorJsonSchema,
          },
        ],
        identity: () => ({ id: "proto-once-props", version: 1, instance: "inst-proto-props" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(protoPropsRt.getReads(), 1)

  // Round 23 hardening:
  // (a) Shared `required` array across N object schemas is cached and read in O(N) time/memory (1 frozen array).
  const reqCount = 64
  const sharedReqProps = Object.fromEntries(Array.from({ length: reqCount }, (_, i) => [`f${i}`, { type: "string" as const }]))
  let reqElemReads = 0
  const sharedReqArray = new Proxy(
    Array.from({ length: reqCount }, (_, i) => `f${i}`),
    {
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) reqElemReads++
        return Reflect.getOwnPropertyDescriptor(target, prop)
      },
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) reqElemReads++
        return Reflect.get(target, prop, receiver)
      },
    },
  )
  const multiReqSchema = {
    type: "object" as const,
    properties: Object.fromEntries(
      Array.from({ length: reqCount }, (_, i) => [
        `obj${i}`,
        { type: "object" as const, properties: sharedReqProps, required: sharedReqArray },
      ]),
    ),
  }
  const snappedMultiReq = snapshotEditorJsonSchema(multiReqSchema)
  assert.ok(snappedMultiReq && snappedMultiReq.type === "object" && snappedMultiReq.properties)
  assert.equal(reqElemReads, reqCount)
  const uniqueReqArrays = new Set(
    Object.values(snappedMultiReq.properties).map((child) => (child.type === "object" ? child.required : undefined)),
  )
  assert.equal(uniqueReqArrays.size, 1)
  const [onlyReq] = uniqueReqArrays
  assert.ok(Array.isArray(onlyReq))
  assert.equal(Object.isFrozen(onlyReq), true)
  assert.equal(onlyReq.length, reqCount)
  assert.equal(onlyReq[0], "f0")
  assert.equal(onlyReq[reqCount - 1], `f${reqCount - 1}`)

  // Round 24 hardening:
  // (a) Throwing getter on first snapshotter call cleans up `visiting` state so subsequent calls succeed.
  let throwOnce = true
  const throwingProps = {
    get x() {
      if (throwOnce) {
        throwOnce = false
        throw new Error("transient getter failure")
      }
      return { type: "string" as const }
    },
  }
  const throwingRoot = { type: "object" as const, properties: throwingProps }
  const reusableSnapshotter = createEditorJsonSchemaSnapshotter()
  assert.throws(() => reusableSnapshotter(throwingRoot), /transient getter failure/)
  const recoveredRoot = reusableSnapshotter(throwingRoot)
  assert.ok(recoveredRoot && recoveredRoot.type === "object" && recoveredRoot.properties?.x?.type === "string")
  const recoveredCopy = reusableSnapshotter({ ...throwingRoot })
  assert.ok(recoveredCopy && recoveredCopy.type === "object" && recoveredCopy.properties?.x?.type === "string")
  assert.equal(recoveredCopy.properties, recoveredRoot.properties)

  // (b) Multi-adapter registration sharing a large schema reuses the frozen schema without re-traversing via freezeDeep.
  const sharedMultiSchema: EditorJsonSchema = {
    type: "object",
    properties: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`p${i}`, { type: "string" as const }])),
  }
  const multiAdapters = Array.from({ length: 16 }, (_, i) => ({
    descriptor: {
      id: `shared-multi-${i}`,
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: [{ name: "editor.state.read" as const, inputSchema: sharedMultiSchema, outputSchema: sharedMultiSchema }],
    identity: () => ({ id: `shared-multi-${i}`, version: 1, instance: `inst-${i}` }),
    mainWorld: () => ({}),
  }))
  const seenMethodRefs = new Set<object>()
  const multiRuntime = createEditorRuntime(multiAdapters, async (received) => {
    assert.equal(Object.isFrozen(received.mainWorldMethods), true)
    assert.equal(Object.isFrozen(received.mainWorldMethods[0]), true)
    seenMethodRefs.add(received.mainWorldMethods[0]!.outputSchema)
    return {}
  })
  for (let i = 0; i < 2; i++) {
    await multiRuntime.invoke({
      ...baseOp,
      reference: { ...baseOp.reference, adapterId: `shared-multi-${i}` },
    })
  }
  assert.equal(seenMethodRefs.size, 1)

  // Round 25 hardening: getters with own `.call` properties and callbacks with own `.bind` properties cannot hijack
  // `snapshotEditorJsonSchema`, `createEditorPageHandlers`/`createEditorRuntime`, or broker `capturePage` extraction.
  const spoofedSchemaGetter = Object.assign(
    function () {
      return { type: "string" as const }
    },
    { call: () => ({ type: "number" as const }) },
  )
  const spoofedProps = Object.defineProperty({}, "x", { enumerable: true, get: spoofedSchemaGetter })
  const snappedSpoofed = snapshotEditorJsonSchema({ type: "object", properties: spoofedProps })
  assert.ok(snappedSpoofed && snappedSpoofed.type === "object")
  assert.equal(snappedSpoofed.properties?.x?.type, "string")

  const spoofedErrGetter = Object.assign(
    function () {
      return "expected-msg"
    },
    { call: () => "wrong-msg" },
  )
  const spoofedErrors = Object.defineProperty({}, "CUSTOM", {
    enumerable: true,
    get: spoofedErrGetter,
  }) as Record<string, string>
  const spoofedIdentity = Object.assign(
    function () {
      return { id: "spoof-fn-editor", version: 1, instance: "inst-spoof" }
    },
    { bind: () => () => null },
  )
  const spoofAdapter = {
    descriptor: {
      id: "spoof-fn-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    errors: spoofedErrors,
    identity: spoofedIdentity,
    mainWorld: () => ({}),
  }
  assert.deepEqual(createEditorPageHandlers([spoofAdapter]).editorIdentity(), {
    id: "spoof-fn-editor",
    version: 1,
    instance: "inst-spoof",
  })
  const spoofRuntime = createEditorRuntime([spoofAdapter], async (received) => {
    assert.equal(received.errors?.CUSTOM, "expected-msg")
    return { error: "CUSTOM" }
  })
  await assert.rejects(
    spoofRuntime.invoke({ ...baseOp, reference: { ...baseOp.reference, adapterId: "spoof-fn-editor" } }),
    (err: unknown) => err instanceof BridgeError && err.code === "ACTION_FAILED" && err.message === "expected-msg",
  )

  const spoofedShotGetter = Object.assign(
    function () {
      return "data:image/jpeg;base64,AAAA"
    },
    { call: () => "data:image/png;base64,YQ==" },
  )
  const spoofShotHarness = createMemoryBridgeHarness({
    brokerOverrides: {
      capturePage: async () =>
        Object.defineProperty({ mimeType: "image/jpeg" as const }, "dataUrl", {
          enumerable: true,
          get: spoofedShotGetter,
        }) as unknown as { dataUrl: string; mimeType: "image/jpeg" },
    },
  })
  t.after(() => spoofShotHarness.close())
  const sp = { title: "SpoofShot", url: `${spoofShotHarness.origin}/`, selection: "" }
  spoofShotHarness.attachAgent({
    read: () => sp,
    observe: () => ({
      page: sp,
      viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
      sensitiveFields: false,
    }),
  })
  const spoofWeb = spoofShotHarness.client()
  await spoofShotHarness.approve(spoofWeb, ["page.observe"])
  const spoofObs = (await spoofWeb.request("page.observe", { includeScreenshot: true })) as {
    screenshot?: { dataUrl: string; mimeType: string }
  }
  assert.equal(spoofObs.screenshot?.dataUrl, "data:image/jpeg;base64,AAAA")
  assert.equal(spoofObs.screenshot?.mimeType, "image/jpeg")

  // Round 26 hardening:
  // (a) MCP suppresses screenshot metadata and image blocks when sensitiveFields=true, screenshotSuppressedReason is set,
  // or the caller passed includeScreenshot=false.
  const suppressedCases: Array<{
    args: Record<string, unknown>
    payload: Record<string, unknown>
  }> = [
    {
      args: { includeScreenshot: true },
      payload: {
        page: { title: "Sensitive", url: origin, selection: "" },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        sensitiveFields: true,
        screenshot: pagePreviewShot,
      },
    },
    {
      args: { includeScreenshot: true },
      payload: {
        page: { title: "Suppressed", url: origin, selection: "" },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        sensitiveFields: false,
        screenshotSuppressedReason: "too-large",
        screenshot: pagePreviewShot,
      },
    },
    {
      args: { includeScreenshot: true },
      payload: {
        page: { title: "PolicySuppressed", url: origin, selection: "" },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        sensitiveFields: false,
        screenshotSuppressedReason: "policy",
        screenshot: pagePreviewShot,
      },
    },
    {
      args: { includeScreenshot: false },
      payload: {
        page: { title: "OptOut", url: origin, selection: "" },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        sensitiveFields: false,
        screenshot: pagePreviewShot,
      },
    },
  ]
  for (const [idx, item] of suppressedCases.entries()) {
    const server = createMcpBrowserAgentServer(async () => item.payload)
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 40 + idx,
      method: "tools/call",
      params: { name: "browser_page_observe", arguments: item.args },
    })
    assert.equal(res?.result?.isError, false)
    const content = res?.result?.content as Array<Record<string, unknown>>
    assert.equal(content.length, 1)
    assert.equal(content[0]?.type, "text")
    assert.equal(String(content[0]?.text).includes("data:image/png"), false)
    assert.equal((JSON.parse(String(content[0]?.text)) as Record<string, unknown>).screenshot, undefined)
  }

  // (b) MCP omits explicit `undefined` optional properties on tool results and classifies non-JSON results as INTERNAL
  // (distinct from PAYLOAD_TOO_LARGE).
  const undefinedPropServer = createMcpBrowserAgentServer(async () => ({
    page: { title: "Demo", url: "https://example.org/", selection: "" },
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    sensitiveFields: false,
    screenshot: undefined,
  }))
  const undefinedPropRes = await undefinedPropServer.handleMessage({
    jsonrpc: "2.0",
    id: 44,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  assert.equal(undefinedPropRes?.result?.isError, false)
  const undefinedPropContent = undefinedPropRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(undefinedPropContent.length, 1)
  assert.deepEqual(JSON.parse(String(undefinedPropContent[0]?.text)), {
    page: { title: "Demo", url: "https://example.org/", selection: "" },
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    sensitiveFields: false,
  })

  const nonJsonResultServer = createMcpBrowserAgentServer(async () => ({ bad: () => {} }))
  const nonJsonRes = await nonJsonResultServer.handleMessage({
    jsonrpc: "2.0",
    id: 45,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(nonJsonRes?.result?.isError, true)
  const nonJsonContent = nonJsonRes?.result?.content as Array<Record<string, unknown>>
  assert.deepEqual(JSON.parse(String(nonJsonContent[0]?.text)), {
    code: "INTERNAL",
    message: "Browser Agent tool failed",
  })

  // Top-level undefined callback result fails closed as INTERNAL (only optional object properties are omitted).
  const topLevelUndefinedServer = createMcpBrowserAgentServer(async () => undefined)
  const topLevelUndefinedRes = await topLevelUndefinedServer.handleMessage({
    jsonrpc: "2.0",
    id: 46,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(topLevelUndefinedRes?.result?.isError, true)
  const topLevelUndefinedContent = topLevelUndefinedRes?.result?.content as Array<Record<string, unknown>>
  assert.deepEqual(JSON.parse(String(topLevelUndefinedContent[0]?.text)), {
    code: "INTERNAL",
    message: "Browser Agent tool failed",
  })

  // Round 28 hardening: non-enumerable suppression markers (`screenshotSuppressedReason` / `sensitiveFields`)
  // and Symbol properties on MCP tool results fail closed as INTERNAL without emitting screenshots.
  const nonEnumSuppressed = Object.defineProperty(
    { sensitiveFields: false, screenshot: pagePreviewShot },
    "screenshotSuppressedReason",
    { value: "policy", enumerable: false },
  )
  const nonEnumSensitive = Object.defineProperty({ screenshot: pagePreviewShot }, "sensitiveFields", {
    value: true,
    enumerable: false,
  })
  const symbolPayload = { sensitiveFields: false, screenshot: pagePreviewShot, [Symbol("hidden")]: true }
  for (const [idx, badPayload] of [nonEnumSuppressed, nonEnumSensitive, symbolPayload].entries()) {
    const server = createMcpBrowserAgentServer(async () => badPayload)
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 47 + idx,
      method: "tools/call",
      params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
    })
    assert.equal(res?.result?.isError, true)
    const content = res?.result?.content as Array<Record<string, unknown>>
    assert.equal(content.length, 1)
    assert.deepEqual(JSON.parse(String(content[0]?.text)), {
      code: "INTERNAL",
      message: "Browser Agent tool failed",
    })
  }

  // Round 29 hardening: SDK `snapshotBoundedJson` / `decodeObservation` also rejects hidden non-enumerable
  // suppression markers, Symbols, and hidden array properties consistently with MCP.
  const sdkHiddenSuppressedObs = Object.defineProperty(
    {
      page: { title: "Demo", url: `${origin}/`, selection: "" },
      viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
      sensitiveFields: false,
      screenshot: pagePreviewShot,
    },
    "screenshotSuppressedReason",
    { value: "unavailable", enumerable: false },
  )
  assert.throws(() => decodeObservation(sdkHiddenSuppressedObs), { code: "PROTOCOL" })
  assert.equal(boundedJson(Object.defineProperty(["a"], "hidden", { value: 1 })), false)
  assert.equal(boundedJson({ ok: true, [Symbol("hidden")]: 1 }), false)

  // Round 30 hardening:
  // (a) Descriptors are validated BEFORE invoking any getter, so an early getter cannot flip a hidden `sensitiveFields`
  // property to enumerable in either SDK `decodeObservation` or MCP `browser_page_observe`.
  const makeMutatingHiddenSensitiveObs = () =>
    Object.defineProperty(
      {
        get page() {
          Object.defineProperty(this, "sensitiveFields", { value: false, enumerable: true })
          return { title: "Demo", url: `${origin}/`, selection: "" }
        },
        viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        screenshot: pagePreviewShot,
      },
      "sensitiveFields",
      { value: true, configurable: true },
    )
  assert.throws(() => decodeObservation(makeMutatingHiddenSensitiveObs()), { code: "PROTOCOL" })
  const mutHiddenMcp = createMcpBrowserAgentServer(async () => makeMutatingHiddenSensitiveObs())
  const mutHiddenRes = await mutHiddenMcp.handleMessage({
    jsonrpc: "2.0",
    id: 50,
    method: "tools/call",
    params: { name: "browser_page_observe", arguments: { includeScreenshot: true } },
  })
  assert.equal(mutHiddenRes?.result?.isError, true)
  const mutHiddenContent = mutHiddenRes?.result?.content as Array<Record<string, unknown>>
  assert.equal(mutHiddenContent.length, 1)
  assert.deepEqual(JSON.parse(String(mutHiddenContent[0]?.text)), {
    code: "INTERNAL",
    message: "Browser Agent tool failed",
  })

  // (b) Sparse array backfilled by an index-0 getter while carrying an extra Symbol/hidden/toJSON property is rejected
  // by both SDK `boundedJson` and MCP request & tool-result snapshotters.
  const makeSparseSmuggledArray = (extraKey: PropertyKey) => {
    const a = new Array(2)
    Object.defineProperty(a, "0", {
      enumerable: true,
      get() {
        a[1] = 2
        return 1
      },
    })
    Object.defineProperty(a, extraKey, { value: true })
    return a
  }
  for (const extraKey of [Symbol("hidden"), "hidden", "toJSON"]) {
    assert.equal(boundedJson(makeSparseSmuggledArray(extraKey)), false)
    const reqCheck = await mutHiddenMcp.handleMessage({
      jsonrpc: "2.0",
      id: 51,
      method: "ping",
      params: { items: makeSparseSmuggledArray(extraKey) },
    })
    assert.equal(reqCheck?.error?.code, -32600)
    const resServer = createMcpBrowserAgentServer(async () => makeSparseSmuggledArray(extraKey))
    const resCheck = await resServer.handleMessage({
      jsonrpc: "2.0",
      id: 52,
      method: "tools/call",
      params: { name: "browser_page_read", arguments: {} },
    })
    assert.equal(resCheck?.result?.isError, true)
    assert.deepEqual(JSON.parse(String((resCheck?.result?.content as Array<Record<string, unknown>>)[0]?.text)), {
      code: "INTERNAL",
      message: "Browser Agent tool failed",
    })
  }

  // Round 31 hardening:
  // (a) Proxy array whose `ownKeys` includes a hidden key instead of index "1" is rejected by SDK & MCP snapshotters.
  const spoofedOwnKeysArr = new Proxy(Object.defineProperty([1, 2], "hidden", { value: 3 }), {
    ownKeys: () => ["0", "length", "hidden"],
  })
  assert.equal(boundedJson(spoofedOwnKeysArr), false)
  const spoofedReqRes = await mutHiddenMcp.handleMessage({
    jsonrpc: "2.0",
    id: 53,
    method: "ping",
    params: { items: spoofedOwnKeysArr },
  })
  assert.equal(spoofedReqRes?.error?.code, -32600)
  const spoofedArrResServer = createMcpBrowserAgentServer(async () => spoofedOwnKeysArr)
  const spoofedArrRes = await spoofedArrResServer.handleMessage({
    jsonrpc: "2.0",
    id: 54,
    method: "tools/call",
    params: { name: "browser_page_read", arguments: {} },
  })
  assert.equal(spoofedArrRes?.result?.isError, true)

  // (b) `required` array getter cannot backfill a sparse hole in either `validEditorJsonSchema` or `createEditorRuntime`.
  const makeBackfillingRequiredSchema = () => {
    const required = new Array(2)
    Object.defineProperty(required, "0", {
      enumerable: true,
      get() {
        required[1] = "y"
        return "x"
      },
    })
    return {
      type: "object" as const,
      properties: { x: { type: "string" as const }, y: { type: "string" as const } },
      required,
    }
  }
  assert.equal(validEditorJsonSchema(makeBackfillingRequiredSchema()), false)
  assert.throws(
    () =>
      createEditorRuntime(
        [
          {
            descriptor: {
              id: "backfill-req-editor",
              version: 1,
              origins: [origin],
              capabilities: ["editor.state.read" as const],
              maxInputChars: 128,
              maxOutputChars: 128,
            },
            mainWorldMethods: [
              {
                name: "editor.state.read" as const,
                inputSchema: { type: "object" as const },
                outputSchema: makeBackfillingRequiredSchema() as EditorJsonSchema,
              },
            ],
            identity: () => ({ id: "backfill-req-editor", version: 1, instance: "inst-bf" }),
            mainWorld: () => ({}),
          },
        ],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )

  // (c) `adapter.errors` getter cannot flip a hidden non-enumerable key to enumerable during registration.
  const mutatingHiddenErrors = Object.defineProperty(
    {
      get FIRST() {
        Object.defineProperty(this, "SECOND", { enumerable: true })
        return "first"
      },
    },
    "SECOND",
    { value: "second", configurable: true },
  ) as unknown as Record<string, string>
  assert.throws(
    () =>
      createEditorRuntime(
        [
          {
            descriptor: {
              id: "mutating-hidden-err-editor",
              version: 1,
              origins: [origin],
              capabilities: ["editor.state.read" as const],
              maxInputChars: 128,
              maxOutputChars: 128,
            },
            mainWorldMethods: [
              {
                name: "editor.state.read" as const,
                inputSchema: { type: "object" as const },
                outputSchema: { type: "object" as const },
              },
            ],
            errors: mutatingHiddenErrors,
            identity: () => ({ id: "mutating-hidden-err-editor", version: 1, instance: "inst-mhe" }),
            mainWorld: () => ({}),
          },
        ],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )

  // (b) Enumerable `toJSON` property on `properties` invokes `getOwnPropertyDescriptor` strictly once.
  const makeToJsonOnceProps = () => {
    let descReads = 0
    const props = new Proxy(
      { toJSON: { type: "string" as const } },
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === "toJSON" && ++descReads > 1) throw new Error("second descriptor read")
          return Reflect.getOwnPropertyDescriptor(target, key)
        },
      },
    )
    return {
      schema: {
        type: "object" as const,
        properties: {
          a: { type: "object" as const, properties: props },
          b: { type: "object" as const, properties: props },
        },
      },
      getReads: () => descReads,
    }
  }
  const toJsonDescVal = makeToJsonOnceProps()
  assert.equal(validEditorJsonSchema(toJsonDescVal.schema), true)
  assert.equal(toJsonDescVal.getReads(), 1)
  const toJsonDescRt = makeToJsonOnceProps()
  createEditorRuntime(
    [
      {
        descriptor: {
          id: "tojson-desc-once",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const },
            outputSchema: toJsonDescRt.schema as EditorJsonSchema,
          },
        ],
        identity: () => ({ id: "tojson-desc-once", version: 1, instance: "inst-tojson-desc" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(toJsonDescRt.getReads(), 1)

  // (c) `createEditorRuntime` shares schema snapshot cache across `inputSchema` and `outputSchema`.
  let crossSubReads = 0
  let crossPropsReads = 0
  const crossSharedSub = new Proxy(
    { type: "string" as const },
    {
      getPrototypeOf(target) {
        if (++crossSubReads > 1) throw new Error("second cross-root sub prototype read")
        return Reflect.getPrototypeOf(target)
      },
    },
  )
  const crossSharedProps = new Proxy(
    { item: crossSharedSub },
    {
      getPrototypeOf(target) {
        if (++crossPropsReads > 1) throw new Error("second cross-root props prototype read")
        return Reflect.getPrototypeOf(target)
      },
    },
  )
  createEditorRuntime(
    [
      {
        descriptor: {
          id: "cross-root-cache-editor",
          version: 1,
          origins: [origin],
          capabilities: ["editor.state.read" as const],
          maxInputChars: 128,
          maxOutputChars: 128,
        },
        mainWorldMethods: [
          {
            name: "editor.state.read" as const,
            inputSchema: { type: "object" as const, properties: crossSharedProps } as EditorJsonSchema,
            outputSchema: { type: "object" as const, properties: crossSharedProps } as EditorJsonSchema,
          },
        ],
        identity: () => ({ id: "cross-root-cache-editor", version: 1, instance: "inst-cross" }),
        mainWorld: () => ({}),
      },
    ],
    async () => ({}),
  )
  assert.equal(crossSubReads, 1)
  assert.equal(crossPropsReads, 1)

  // (c) Shared `properties` map reused past depth 8 is rejected by both validator and runtime.
  const deepProps = { leaf: makeNestedSchema(3) }
  const deepSharedPropsOverLimit: EditorJsonSchema = {
    type: "object",
    properties: {
      shallow: { type: "object", properties: deepProps },
      deep: {
        type: "object",
        properties: {
          l2: {
            type: "object",
            properties: {
              l3: {
                type: "object",
                properties: {
                  l4: {
                    type: "object",
                    properties: { l5: { type: "object", properties: deepProps } },
                  },
                },
              },
            },
          },
        },
      },
    },
  }
  assert.equal(validEditorJsonSchema(deepSharedPropsOverLimit), false)
  assert.throws(
    () =>
      createEditorRuntime(
        [
          {
            descriptor: {
              id: "deep-shared-props-over-limit",
              version: 1,
              origins: [origin],
              capabilities: ["editor.state.read" as const],
              maxInputChars: 128,
              maxOutputChars: 128,
            },
            mainWorldMethods: [
              {
                name: "editor.state.read" as const,
                inputSchema: { type: "object" as const },
                outputSchema: deepSharedPropsOverLimit,
              },
            ],
            identity: () => ({ id: "deep-shared-props-over-limit", version: 1, instance: "inst-deep-props" }),
            mainWorld: () => ({}),
          },
        ],
        async () => ({}),
      ),
    /Invalid editor adapter registry/,
  )

  // (c) Fresh stateful plain-object adapter (never pre-initialized by compliance check) lazily writes state on
  // `this === adapter` across calls while runtime/executor metadata remains frozen and detached.
  const freshStatefulAdapter = {
    descriptor: {
      id: "fresh-stateful-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    errors: { LOCAL: "fresh-original" } as Record<string, string>,
    instance: null as string | null,
    calls: 0,
    identity() {
      this.instance ??= "inst-fresh-lazy"
      this.calls += 1
      return { id: this.descriptor.id, version: this.descriptor.version, instance: `${this.instance}-${this.calls}` }
    },
    mainWorld: () => ({}),
  }
  const freshHandlers = createEditorPageHandlers([freshStatefulAdapter])
  const freshRuntime = createEditorRuntime([freshStatefulAdapter], async (received) => ({
    seenId: received.descriptor.id,
    seenError: received.errors?.LOCAL,
    seenMethods: received.mainWorldMethods.length,
  }))
  assert.deepEqual(decodeEditorIdentity(freshHandlers.editorIdentity()), {
    id: "fresh-stateful-editor",
    version: 1,
    instance: "inst-fresh-lazy-1",
  })
  assert.deepEqual(decodeEditorIdentity(freshHandlers.editorIdentity()), {
    id: "fresh-stateful-editor",
    version: 1,
    instance: "inst-fresh-lazy-2",
  })
  assert.equal(freshStatefulAdapter.instance, "inst-fresh-lazy")
  assert.equal(freshStatefulAdapter.calls, 2)
  freshStatefulAdapter.descriptor.id = "mutated-fresh"
  freshStatefulAdapter.errors.LOCAL = "mutated-fresh"
  freshStatefulAdapter.mainWorldMethods.length = 0
  assert.equal(freshHandlers.editorIdentity(), null)
  const freshRes = (await freshRuntime.invoke({
    ...baseOp,
    reference: { ...baseOp.reference, adapterId: "fresh-stateful-editor" },
  })) as {
    seenId: string
    seenError: string
    seenMethods: number
    adapter: { id: string; origins: string[]; capabilities: string[] }
  }
  assert.equal(freshRes.seenId, "fresh-stateful-editor")
  assert.equal(freshRes.seenError, "fresh-original")
  assert.equal(freshRes.seenMethods, 1)
  assert.equal(freshRes.adapter.id, "fresh-stateful-editor")
  assert.equal(Object.isFrozen(freshRes.adapter), true)
  assert.equal(Object.isFrozen(freshRes.adapter.origins), true)
  assert.equal(Object.isFrozen(freshRes.adapter.capabilities), true)
  assert.throws(() => freshRes.adapter.origins.push("https://evil.example"), TypeError)

  // Round 32 hardening:
  // (a) Plain-object adapter storing instance state in a `WeakMap` keyed by `this` preserves `this === adapter`
  // across `verifyEditorAdapterCompliance`, `createEditorPageHandlers`, `isRegisteredEditorTarget`, and `editorCommit`.
  const weakAdapterState = new WeakMap<object, { id: string; version: number; instance: string }>()
  const weakPlainAdapter = {
    descriptor: {
      id: "weakmap-plain-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const, "editor.content.insert" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    identity() {
      return weakAdapterState.get(this) ?? null
    },
    isTarget(element: { readonly tagName: string } | null) {
      return Boolean(element && element.tagName === "DIV" && weakAdapterState.has(this))
    },
    commit(op: EditorCommitOperation) {
      assert.equal(weakAdapterState.has(this), true)
      return {
        reference: op.reference,
        accepted: true as const,
        action: "insert" as const,
        previousRevision: op.write.revision,
        revision: op.commit.nextRevision,
        selectionFingerprint: op.commit.nextSelection,
        length: op.write.text.length,
      }
    },
    mainWorld: () => ({}),
  }
  weakAdapterState.set(weakPlainAdapter, { id: "weakmap-plain-editor", version: 1, instance: "inst-wm-1" })
  const weakCompliance = verifyEditorAdapterCompliance(weakPlainAdapter)
  assert.deepEqual(weakCompliance.identity, {
    id: "weakmap-plain-editor",
    version: 1,
    instance: "inst-wm-1",
  })
  const weakHandlers = createEditorPageHandlers([weakPlainAdapter])
  assert.deepEqual(weakHandlers.editorIdentity(), {
    id: "weakmap-plain-editor",
    version: 1,
    instance: "inst-wm-1",
  })
  assert.equal(weakHandlers.isRegisteredEditorTarget(null), false)
  assert.equal(weakHandlers.isRegisteredEditorTarget({ tagName: "DIV" }), true)
  const weakCommitResult = weakHandlers.editorCommit({
    method: "editor.content.insert",
    reference: {
      adapterId: "weakmap-plain-editor",
      adapterVersion: 1,
      tabId: 8,
      documentId: "doc-wm",
      origin,
      instanceId: "prefix_inst-wm-1",
    },
    expiresAt: Date.now() + 5_000,
    salt: "salt5678",
    write: {
      action: "insert",
      revision: "a".repeat(64),
      selectionFingerprint: "b".repeat(64),
      text: "ok",
    },
    commit: {
      before: "hi",
      start: 0,
      end: 0,
      nextRevision: "c".repeat(64),
      nextSelection: "d".repeat(64),
    },
  })
  assert.equal(weakCommitResult.accepted, true)
  assert.equal(weakCommitResult.length, 2)

  // (b) `findCurrent()` snapshots and validates `adapter.identity()` ONCE via `decodeEditorIdentity`,
  // so mutating `get id()` getters cannot flip between matching and downstream `decodeEditorIdentity` or `editorCommit`.
  let mutatingIdReads = 0
  const mutatingIdentityAdapter = {
    descriptor: {
      id: "mutating-id-editor",
      version: 1,
      origins: [origin],
      capabilities: ["editor.state.read" as const, "editor.content.insert" as const],
      maxInputChars: 128,
      maxOutputChars: 128,
    },
    mainWorldMethods: [
      {
        name: "editor.state.read" as const,
        inputSchema: { type: "object" as const },
        outputSchema: { type: "object" as const },
      },
    ],
    identity() {
      return {
        get id() {
          return ++mutatingIdReads === 1 ? "mutating-id-editor" : "other"
        },
        version: 1,
        instance: "active",
      }
    },
    isTarget: (element: { readonly tagName: string } | null) => Boolean(element && element.tagName === "TEXTAREA"),
    commit(op: EditorCommitOperation) {
      return {
        reference: op.reference,
        accepted: true as const,
        action: "insert" as const,
        previousRevision: op.write.revision,
        revision: op.commit.nextRevision,
        selectionFingerprint: op.commit.nextSelection,
        length: op.write.text.length,
      }
    },
    mainWorld: () => ({}),
  }
  const mutatingIdHandlers = createEditorPageHandlers([mutatingIdentityAdapter])
  const resolvedIdentity = mutatingIdHandlers.editorIdentity()
  assert.equal(mutatingIdReads, 1)
  assert.deepEqual(decodeEditorIdentity(resolvedIdentity), {
    id: "mutating-id-editor",
    version: 1,
    instance: "active",
  })
  assert.equal(mutatingIdReads, 1)
  mutatingIdReads = 0
  const mutatingIdCommit = mutatingIdHandlers.editorCommit({
    method: "editor.content.insert",
    reference: {
      adapterId: "mutating-id-editor",
      adapterVersion: 1,
      tabId: 9,
      documentId: "doc-mut",
      origin,
      instanceId: "prefix_active",
    },
    expiresAt: Date.now() + 5_000,
    salt: "salt9012",
    write: {
      action: "insert",
      revision: "a".repeat(64),
      selectionFingerprint: "b".repeat(64),
      text: "ok",
    },
    commit: {
      before: "hi",
      start: 0,
      end: 0,
      nextRevision: "c".repeat(64),
      nextSelection: "d".repeat(64),
    },
  })
  assert.equal(mutatingIdCommit.accepted, true)
  assert.equal(mutatingIdReads, 1)
})
