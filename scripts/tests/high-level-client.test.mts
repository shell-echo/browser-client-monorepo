import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { editorCapabilities, editorLimits } from "../../packages/browser-agent/src/index.mts"
import { BridgeError, createClient, type ClientDiagnosticEvent } from "../../packages/extension-sdk/src/client.mts"
import { classifyBridgeError, createBrowserAgentClient } from "../../packages/extension-sdk/src/high-level.mts"
import { createMemoryBridgeHarness, createMemoryPortPair } from "../../packages/extension-sdk/src/testing.mts"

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
