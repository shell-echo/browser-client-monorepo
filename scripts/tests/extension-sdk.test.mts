import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { cp, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createClient, createNativeHostPort, nativeMessagingTransport } from "../../packages/extension-sdk/src/client.mts"
import {
  BrowserAgentToolError,
  browserAgentDescriptor,
  browserOriginMatchPattern,
  createMcpBrowserAgentServer,
  editorCapabilities,
  editorLimits,
  editorOrigin,
  isBrowserDynamicOrigin,
  isBrowserNativeHostName,
  validEditorJsonSchema,
  createLangChainBrowserAgentTools,
  createMcpBrowserAgentTools,
  createOpenAiBrowserAgentTools,
  invokeBrowserAgentTool,
} from "../../packages/browser-agent/src/index.mts"
import { createBroker, identify } from "../../packages/extension-sdk/src/broker.mts"
import { attachPageAgent, createPageAgent } from "../../packages/extension-sdk/src/agent.mts"
import { createChromeEditorRuntime, createEditorPageHandlers } from "../../packages/extension-sdk/src/editor.mts"
import {
  createPagePrivacyPolicy,
  type PageDocumentLike,
  type PageElementLike,
} from "../../packages/extension-sdk/src/page-policy.mts"
import {
  BridgeError,
  boundedJson,
  createNativeMessageDecoder,
  decodeAction,
  decodeIncoming,
  decodeResult,
  decodeSnapshot,
  encodeNativeMessageFrame,
  PORT_NAME,
} from "../../packages/extension-sdk/src/protocol.mts"
import type { Capability, EditorCommitOperation, EditorOperation, Port } from "../../packages/extension-sdk/src/protocol.mts"
import type { EditorAdapterRegistration } from "../../packages/extension-sdk/src/editor.mts"
import type { BrokerOptions, Sender } from "../../packages/extension-sdk/src/broker.mts"

const extensionId = "a".repeat(32)
const origin = "http://127.0.0.1:3000"
const web: Sender = {
  url: `${origin}/extension`,
  origin,
  documentId: "document-one",
  documentLifecycle: "active",
  frameId: 0,
  tab: { id: 7, incognito: false },
}
const ui: Sender = { id: extensionId, url: `chrome-extension://${extensionId}/options.html` }

test("public Agent descriptor stays independent from the template UI", () => {
  assert.deepEqual(browserAgentDescriptor, {
    apiVersion: 1,
    capabilities: [
      "workspace.read",
      "page.read",
      "page.observe",
      "page.click",
      "page.scroll",
      "page.type",
      "page.keypress",
      "page.navigate",
      "page.wait",
      "tabs.read",
      "tabs.control",
      "editor.state.read",
      "editor.selection.read",
      "editor.content.read",
      "editor.content.insert",
      "editor.content.replace",
    ],
    transports: ["chrome-port", "native-messaging"],
    authorization: "document-scoped",
    authorizationModels: {
      web: "document-scoped",
      native: "host-capability-scoped",
      ui: "extension-management",
    },
  })
  assert.equal(Object.isFrozen(browserAgentDescriptor.capabilities), true)
  assert.equal(Object.isFrozen(browserAgentDescriptor.transports), true)
  assert.equal(Object.isFrozen(browserAgentDescriptor.authorizationModels), true)
})

test("public capability package keeps a stable workspace export boundary", async () => {
  const root = fileURLToPath(new URL("../../packages/browser-agent/", import.meta.url))
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    name?: string
    exports?: Record<string, string>
  }
  assert.equal(manifest.name, "@browser-client/browser-agent")
  assert.deepEqual(manifest.exports, {
    ".": "./src/index.mts",
    "./capabilities": "./src/capabilities.mts",
    "./editor": "./src/editor.mts",
    "./tools": "./src/tools.mts",
  })
  for (const file of ["src/index.mts", "src/capabilities.mts", "src/editor.mts", "src/tools.mts"])
    assert((await readFile(join(root, file))).length > 0)
})

test("editor runtime accepts only registered editor methods and validates bridge results", async () => {
  const descriptor = {
    id: "runtime-test",
    version: 1,
    origins: [origin],
    capabilities: ["editor.state.read"] as const,
    maxInputChars: editorLimits.inputChars,
    maxOutputChars: editorLimits.outputChars,
  }
  const reference = {
    adapterId: descriptor.id,
    adapterVersion: descriptor.version,
    tabId: 7,
    documentId: "document-one",
    origin,
    instanceId: "instance",
  }
  const method = {
    name: "editor.state.read",
    inputSchema: { type: "object" as const, properties: { salt: { type: "string" as const, maxLength: 4 } } },
    outputSchema: {
      type: "object" as const,
      properties: { ready: { type: "boolean" as const } },
      required: ["ready"],
      additionalProperties: false,
    },
  } as const
  const adapter = {
    descriptor,
    mainWorldMethods: [method],
    identity: () => ({ id: descriptor.id, version: descriptor.version, instance: "instance" }),
    mainWorld: async () => ({}),
  }
  const operation = { method: "editor.state.read", reference, expiresAt: Date.now() + 1000, salt: "salt" } as const
  let calls = 0
  let result: unknown = { ready: true }
  let documentId = reference.documentId
  const scripting: Parameters<typeof createChromeEditorRuntime>[1] = {
    async executeScript(details) {
      calls++
      assert.deepEqual(details.target, { tabId: reference.tabId, documentIds: [reference.documentId] })
      assert.equal(details.world, "MAIN")
      assert.equal(details.func, adapter.mainWorld)
      return [{ frameId: 0, documentId, result }]
    },
  }
  const runtime = createChromeEditorRuntime([adapter], scripting)
  await assert.rejects(runtime.invoke({ ...operation, salt: "invalid" }), { code: "PROTOCOL" })
  await assert.rejects(runtime.invoke({ ...operation, expiresAt: 0 }), { code: "TIMEOUT" })
  await assert.rejects(runtime.invoke({ ...operation, method: "editor.content.read" }), { code: "UNSUPPORTED" })
  const preparation = {
    phase: "check",
    reference,
    expiresAt: operation.expiresAt,
    salt: operation.salt,
    write: { action: "replace" },
  } as const
  await assert.rejects(runtime.invoke(preparation), { code: "UNSUPPORTED" })
  const reviewWithText = { ...preparation, write: { ...preparation.write, text: "draft" } }
  await assert.rejects(runtime.invoke(reviewWithText), { code: "PROTOCOL" })
  await assert.rejects(createChromeEditorRuntime([], scripting).invoke(operation), { code: "ADAPTER_NOT_FOUND" })
  assert.equal(calls, 0, "Rejected inputs must never reach Chrome scripting")
  assert.deepEqual(await runtime.invoke(operation), { ready: true, adapter: descriptor })
  for (const invalid of [{ ready: "yes" }, { ready: true, extra: true }, { error: "FORBIDDEN" }]) {
    result = invalid
    await assert.rejects(runtime.invoke(operation), { code: "PROTOCOL" })
  }
  const writeRuntime = createChromeEditorRuntime(
    [
      {
        ...adapter,
        descriptor: { ...descriptor, capabilities: ["editor.state.read", "editor.content.replace"] },
        isTarget: () => false,
        commit: () => assert.fail("The main-world executor must not commit an edit"),
      },
    ],
    scripting,
  )
  const revision = "0".repeat(64)
  const range = { start: 0, end: 1, revision, selectionFingerprint: revision }
  result = range
  assert.deepEqual(await writeRuntime.invoke(preparation), range)
  result = { ...range, end: -1 }
  await assert.rejects(writeRuntime.invoke(preparation), { code: "PROTOCOL" })
  const preparedWrite = {
    ...preparation,
    phase: "prepare",
    write: { ...preparation.write, text: "x", revision, selectionFingerprint: revision },
  } as const
  const snapshot = { before: "a", start: 0, end: 1, nextRevision: revision, nextSelection: revision }
  result = snapshot
  assert.deepEqual(await writeRuntime.invoke(preparedWrite), snapshot)
  result = { ...snapshot, end: 2 }
  await assert.rejects(writeRuntime.invoke(preparedWrite), { code: "PROTOCOL" })
  documentId = "different-document"
  await assert.rejects(runtime.invoke(operation), { code: "DOCUMENT_CHANGED" })
  const withInternalMethod = {
    ...adapter,
    mainWorldMethods: [method, { ...method, name: "editor.write.check" }],
  } as unknown as EditorAdapterRegistration
  assert.throws(() => createChromeEditorRuntime([withInternalMethod], scripting), /Invalid editor adapter registry/)
  assert.throws(
    () =>
      createChromeEditorRuntime(
        [{ descriptor, mainWorldMethods: [method], mainWorld: async () => ({}) } as unknown as EditorAdapterRegistration],
        scripting,
      ),
    /Invalid editor adapter registry/,
  )
  assert.throws(
    () =>
      createChromeEditorRuntime(
        [
          {
            ...adapter,
            descriptor: { ...descriptor, capabilities: ["editor.state.read", "editor.content.replace"] },
            commit: () => assert.fail("unreachable"),
          } as unknown as EditorAdapterRegistration,
        ],
        scripting,
      ),
    /Invalid editor adapter registry/,
  )
  assert.equal(validEditorJsonSchema({ type: "object", required: null }), false)
  assert.equal(validEditorJsonSchema({ type: "string", maxItems: 4 }), false)
})

test("isolated editor commits match the entire instance token", () => {
  const descriptor = {
    id: "runtime-test",
    version: 1,
    origins: [origin],
    capabilities: ["editor.state.read", "editor.content.replace"] as const,
    maxInputChars: editorLimits.inputChars,
    maxOutputChars: editorLimits.outputChars,
  }
  let instance = "draft_current"
  let commits = 0
  const revision = "0".repeat(64)
  const { editorCommit } = createEditorPageHandlers([
    {
      descriptor,
      mainWorldMethods: [
        {
          name: "editor.state.read",
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
        },
      ],
      identity: () => ({ id: descriptor.id, version: descriptor.version, instance }),
      isTarget: () => false,
      mainWorld: () => ({}),
      commit: ({ reference }) => {
        commits++
        return {
          reference,
          accepted: true,
          action: "replace",
          previousRevision: revision,
          revision,
          selectionFingerprint: revision,
          length: 1,
        }
      },
    },
  ])
  const operation: EditorCommitOperation = {
    method: "editor.content.replace",
    reference: {
      adapterId: descriptor.id,
      adapterVersion: descriptor.version,
      origin,
      tabId: 7,
      documentId: "document-one",
      instanceId: "016d91ce-f63d-4876-90b9-ae553b2fae83_draft_current",
    },
    expiresAt: Date.now() + 1000,
    salt: "salt",
    write: { action: "replace", text: "x", revision, selectionFingerprint: revision },
    commit: { before: "a", start: 0, end: 1, nextRevision: revision, nextSelection: revision },
  }
  assert.equal(editorCommit(operation).accepted, true)
  instance = "current"
  assert.throws(() => editorCommit(operation), { code: "DOCUMENT_CHANGED" })
  assert.equal(commits, 1)
})

test("Agent tool adapters share one bounded browser control catalog", async () => {
  const calls: string[] = []
  const request = async (
    method: Parameters<import("../../packages/browser-agent/src/tools.mts").BrowserAgentRequest>[0],
    params: Record<string, unknown>,
  ) => {
    calls.push(method)
    return { method, params }
  }
  const names = [
    "browser_bridge_info",
    "browser_workspace_get",
    "browser_page_read",
    "browser_page_observe",
    "browser_page_click",
    "browser_page_scroll",
    "browser_page_type",
    "browser_page_keypress",
    "browser_page_navigate",
    "browser_page_wait",
    "browser_tabs_list",
    "browser_tabs_focus",
    "browser_tabs_open",
    "browser_editor_state_read",
    "browser_editor_selection_read",
    "browser_editor_content_read",
    "browser_editor_content_insert",
    "browser_editor_content_replace",
  ]
  assert.deepEqual(
    createMcpBrowserAgentTools().map((tool) => tool.name),
    names,
  )
  assert.deepEqual(
    createOpenAiBrowserAgentTools().map((tool) => tool.function.name),
    names,
  )
  const editorRead = createMcpBrowserAgentTools().find((tool) => tool.name === "browser_editor_selection_read")
  const refProps = (editorRead?.inputSchema.properties.reference as { properties?: Record<string, { minLength?: number }> })
    ?.properties
  assert.equal(refProps?.instanceId?.minLength, 1)
  const langChainTools = createLangChainBrowserAgentTools(request)
  assert.deepEqual(await langChainTools[2].invoke({}), { method: "page.read", params: {} })
  assert.deepEqual(await invokeBrowserAgentTool(request, "browser_workspace_get"), { method: "workspace.get", params: {} })
  assert.deepEqual(await invokeBrowserAgentTool(request, "browser_page_scroll", { deltaX: 0, deltaY: 400 }), {
    method: "page.scroll",
    params: { deltaX: 0, deltaY: 400 },
  })
  assert.deepEqual(await invokeBrowserAgentTool(request, "browser_page_observe", { includeScreenshot: undefined }), {
    method: "page.observe",
    params: {},
  })
  await assert.rejects(
    invokeBrowserAgentTool(request, "browser_page_read", { tabId: 1 }),
    (error: unknown) => error instanceof BrowserAgentToolError && error.code === "INVALID_INPUT",
  )
  await assert.rejects(
    invokeBrowserAgentTool(request, "browser_unknown"),
    (error: unknown) => error instanceof BrowserAgentToolError && error.code === "UNKNOWN_TOOL",
  )
  assert.deepEqual(calls, ["page.read", "workspace.get", "page.scroll", "page.observe"])
})

test("tool adapters and Chrome decoders enforce the same action input boundaries", async () => {
  const request: Parameters<typeof invokeBrowserAgentTool>[0] = async (method, params) => ({ method, params })
  const envelope = { v: 1, kind: "request", id: "id", deadline: Date.now() + 1_000 }
  const url = "https://example.test/"
  const valid = [
    { tool: "browser_page_click", method: "page.click", input: { x: 0, y: 32_768 } },
    { tool: "browser_page_click", method: "page.click", input: { x: 32_768, y: 0.25 } },
    { tool: "browser_page_keypress", method: "page.keypress", input: { key: "é" } },
    { tool: "browser_page_keypress", method: "page.keypress", input: { key: "a".repeat(32) } },
    { tool: "browser_page_navigate", method: "page.navigate", input: { url, confirm: true } },
    { tool: "browser_page_navigate", method: "page.navigate", input: { url: "http://127.0.0.1/", confirm: true } },
  ] as const
  for (const { tool, method, input } of valid) {
    assert.deepEqual(await invokeBrowserAgentTool(request, tool, input), { method, params: input })
    assert.equal(decodeIncoming({ ...envelope, method, params: input }).kind, "request")
    if (method !== "page.navigate") {
      const action = { action: method.slice("page.".length), ...input }
      assert.deepEqual(decodeAction(action), action)
    }
  }
  let calls = 0
  const neverRequest = async () => {
    calls++
  }
  const invalid = [
    {
      tool: "browser_page_click",
      method: "page.click",
      inputs: [
        { x: 32_769, y: 1 },
        { x: 1, y: 32_769 },
        { x: -0.25, y: 1 },
      ],
    },
    {
      tool: "browser_page_keypress",
      method: "page.keypress",
      inputs: [{ key: "Enter\n" }, { key: "\u0000" }, { key: "" }, { key: "a".repeat(33) }],
    },
    {
      tool: "browser_page_navigate",
      method: "page.navigate",
      inputs: ["javascript:alert(1)", "https://user:password@example.test/", "/relative"].map((url) => ({
        url,
        confirm: true,
      })),
    },
  ] as const
  for (const { tool, method, inputs } of invalid) {
    for (const input of inputs) {
      await assert.rejects(invokeBrowserAgentTool(neverRequest, tool, input), { code: "INVALID_INPUT" })
      assert.throws(() => decodeIncoming({ ...envelope, method, params: input }), { code: "PROTOCOL" })
      if (method !== "page.navigate")
        assert.throws(() => decodeAction({ action: method.slice("page.".length), ...input }), { code: "PROTOCOL" })
    }
  }
  await assert.rejects(invokeBrowserAgentTool(neverRequest, "browser_page_navigate", { url }), {
    code: "INVALID_INPUT",
    message: "Navigation requires confirm=true",
  })
  assert.equal(calls, 0)
})

function pair() {
  let stopped = false
  const messages = [new Set<(value: unknown) => void>(), new Set<(value: unknown) => void>()]
  const disconnects = [new Set<() => void>(), new Set<() => void>()]
  const delivered = [0, 0]
  const ports: Port[] = [0, 1].map((index) => ({
    postMessage(value) {
      if (stopped) throw new Error("Port disconnected")
      const wire = JSON.parse(JSON.stringify(value))
      queueMicrotask(() => {
        if (!stopped) {
          delivered[index]++
          for (const listener of messages[1 - index]) listener(wire)
        }
      })
    },
    disconnect() {
      if (!stopped) {
        stopped = true
        queueMicrotask(() => {
          for (const group of disconnects) for (const listener of [...group]) listener()
        })
      }
    },
    onMessage: {
      addListener: (fn) => {
        messages[index].add(fn)
      },
      removeListener: (fn) => {
        messages[index].delete(fn)
      },
    },
    onDisconnect: {
      addListener: (fn) => {
        disconnects[index].add(fn)
      },
      removeListener: (fn) => {
        disconnects[index].delete(fn)
      },
    },
  }))
  return { client: ports[0], server: ports[1], delivered, stopped: () => stopped }
}
function fixture(t: import("node:test").TestContext, overrides: Partial<BrokerOptions> = {}) {
  let stored: unknown
  let name = "Workspace"
  const options: BrokerOptions = {
    instance: extensionId,
    policy: { extensionId, origins: [origin], incognito: false },
    loadGrants: async () => structuredClone(stored),
    saveGrants: async (value) => {
      stored = structuredClone(value)
    },
    workspace: async () => name,
    setWorkspace: async (value) => {
      name = value
    },
    activeTab: async () => 7,
    authorizeOrigin: async () => true,
    preparePage: async () => "document-one",
    ...overrides,
  }
  const broker = createBroker(options)
  const clients: ReturnType<typeof createClient>[] = []
  t.after(() => {
    for (const client of clients) client.close()
    broker.close()
  })
  function client(sender = web, external = true) {
    const sdk = createClient({
      connect: () => {
        const connection = pair()
        broker.attach(connection.server, sender, external)
        return connection.client
      },
      timeoutMs: 1000,
    })
    clients.push(sdk)
    return sdk
  }
  const admin = client(ui, false)
  async function approve(sdk: ReturnType<typeof createClient>, requested: Capability[] = ["workspace.read", "page.read"]) {
    const request = await sdk.request("access.request", { capabilities: requested })
    await admin.request("access.decide", { id: request.id, allow: true })
  }
  return { broker, client, admin, approve, options }
}

test("editor calls require named grants and trusted confirmation for the exact instance", async (t) => {
  const id = "test-editor"
  const descriptor = {
    id,
    version: 1,
    origins: [origin],
    capabilities: editorCapabilities,
    maxInputChars: 4096,
    maxOutputChars: 8192,
  }
  let instance = "first"
  let version = 1
  let calls = 0
  let commits = 0
  let draft = "old"
  let pauseRead = false
  const pendingReads: (() => void)[] = []
  t.after(() => pendingReads.forEach((resolve) => resolve()))
  const digest = async (operation: EditorOperation, parts: (string | number)[]) =>
    Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([operation.salt, ...parts]))),
    ).toString("hex")
  const { client, broker, admin, approve } = fixture(t, {
    editor: {
      descriptors: [descriptor],
      async invoke(op) {
        calls++
        const revisionFor = (text: string) => digest(op, ["revision", op.reference.instanceId, text])
        const revision = await revisionFor(draft)
        const selectionFor = (revision: string, offset: number) => digest(op, ["selection", revision, offset, offset, ""])
        const selectionFingerprint = await selectionFor(revision, draft.length)
        if ("phase" in op) {
          if (op.phase === "check") {
            assert.equal(Object.hasOwn(op.write, "text"), false, "A proposal reached the page before approval")
            return { revision, selectionFingerprint, start: draft.length, end: draft.length }
          }
          const next = draft + op.write.text
          const nextRevision = await revisionFor(next)
          return {
            before: draft,
            start: draft.length,
            end: draft.length,
            nextRevision,
            nextSelection: await selectionFor(nextRevision, next.length),
          }
        }
        switch (op.method) {
          case "editor.state.read":
            if (pauseRead) await new Promise<void>((resolve) => pendingReads.push(resolve))
            return {
              reference: op.reference,
              adapter: descriptor,
              revision,
              ready: true,
              editable: true,
              focused: true,
              contentAvailable: true,
              selectionAvailable: true,
              updatedAt: 1,
            }
          default:
            assert.fail("The runtime cannot read content without a matching test grant")
        }
      },
    },
  })
  const agent = pair()
  broker.attach(agent.server, { ...web, id: extensionId }, false)
  t.after(
    attachPageAgent(agent.client, {
      read: () => ({ title: "Test", url: web.url!, selection: "" }),
      editorCommit(op) {
        assert.equal(op.commit.before, draft)
        commits++
        draft += op.write.text
        return {
          reference: op.reference,
          accepted: true,
          action: op.write.action,
          previousRevision: op.write.revision,
          revision: op.commit.nextRevision,
          selectionFingerprint: op.commit.nextSelection,
          length: op.write.text.length,
        }
      },
      editorIdentity: () => ({ id, version, instance }),
    }),
  )
  const site = client()
  await assert.rejects(site.request("editor.state.read", {}), { code: "NOT_AUTHORIZED" })
  assert.equal(calls, 0)
  version++
  await assert.rejects(site.request("access.request", { capabilities: ["editor.state.read"] }), {
    code: "ADAPTER_VERSION_UNSUPPORTED",
  })
  version--
  const allowed = ["editor.state.read", "editor.content.replace"] satisfies Capability[]
  await approve(site, allowed)
  const state = await site.request("editor.state.read", {})
  await assert.rejects(site.request("editor.content.read", { reference: state.reference }), { code: "NOT_AUTHORIZED" })
  await assert.rejects(site.request("editor.write.pending", {}), { code: "FORBIDDEN" })
  await assert.rejects(site.request("editor.write.decide", { id: "made-up", allow: true }), { code: "FORBIDDEN" })
  const write = {
    reference: state.reference,
    content: { format: "text", value: "!" },
    confirm: true,
    expectedRevision: state.revision,
  } as const
  const waiting = async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const { writes } = await admin.request("editor.write.pending", {})
      if (writes[0]) return writes[0]
      await delay(10)
    }
    return assert.fail("The write was not sent for review")
  }

  const callsBeforeRichText = calls
  const richWrite = { ...write, content: { format: "rich-text", value: "<p>Draft</p>" } } as const
  await assert.rejects(
    invokeBrowserAgentTool(
      async () => assert.fail("The tool dispatched an unsupported format"),
      "browser_editor_content_replace",
      richWrite,
    ),
    { code: "INVALID_INPUT" },
  )
  await assert.rejects(site.request("editor.content.replace", richWrite as unknown as typeof write), { code: "INVALID_INPUT" })
  assert.equal(calls, callsBeforeRichText)
  assert.deepEqual(await admin.request("editor.write.pending", {}), { writes: [] })
  await assert.rejects(site.request("editor.content.replace", { ...write, expectedRevision: "0".repeat(64) }), {
    code: "REVISION_CONFLICT",
  })
  await assert.rejects(site.request("editor.content.replace", { ...write, expectedSelectionFingerprint: "0".repeat(64) }), {
    code: "SELECTION_CONFLICT",
  })
  const cancel = new AbortController()
  const cancelled = assert.rejects(site.request("editor.content.replace", write, { signal: cancel.signal }), {
    code: "CANCELLED",
  })
  const expired = await waiting()
  assert.deepEqual([expired.preview, expired.start, expired.end], ["!", 3, 3])
  cancel.abort()
  await cancelled
  await delay(5)
  await assert.rejects(admin.request("editor.write.decide", { id: expired.id, allow: true }), { code: "EXPIRED" })
  assert.equal(commits, 0)
  // After an aborted/unknown write, the SDK blocks further writes until state is reread.
  await assert.rejects(site.request("editor.content.replace", write), { code: "EDITOR_RESULT_UNKNOWN" })
  await site.request("editor.state.read", { reference: state.reference })

  const pending = site.request("editor.content.replace", write)
  const approval = await waiting()
  assert.equal(draft, "old")
  await admin.request("editor.write.decide", { id: approval.id, allow: true })
  const result = await pending
  assert.equal(draft, "old!")
  assert.equal(commits, 1)
  assert.equal(result.revision, (await site.request("editor.state.read", {})).revision)
  await assert.rejects(admin.request("editor.write.decide", { id: approval.id, allow: true }), { code: "EXPIRED" })
  instance = "replacement"
  await assert.rejects(site.request("editor.state.read", { reference: state.reference }), { code: "DOCUMENT_CHANGED" })

  // An abandoned read cannot occupy the per-Document slot permanently.
  pauseRead = true
  const readController = new AbortController()
  const abandoned = assert.rejects(site.request("editor.state.read", {}, { signal: readController.signal }), {
    code: "CANCELLED",
  })
  for (let attempt = 0; !pendingReads.length && attempt < 20; attempt++) await delay(5)
  assert.equal(pendingReads.length, 1)
  readController.abort()
  await abandoned
  await delay(5)
  pauseRead = false
  const current = await site.request("editor.state.read", {})
  pendingReads.pop()!()
  const revoke = assert.rejects(
    site.request("editor.content.replace", {
      ...write,
      reference: current.reference,
      expectedRevision: current.revision,
    }),
    { code: "NOT_AUTHORIZED" },
  )
  const revokedWrite = await waiting()
  const { grants } = await admin.request("access.grants", {})
  assert.equal(grants.length, 1)
  await admin.request("access.revoke", { id: grants[0].id })
  await revoke
  await approve(site, allowed)
  await assert.rejects(admin.request("editor.write.decide", { id: revokedWrite.id, allow: true }), { code: "EXPIRED" })
  assert.equal(commits, 1)
})

test("editor protocol rejects arbitrary selectors, rich text, and unbounded writes", () => {
  const reference = {
    adapterId: "test",
    adapterVersion: 1,
    origin,
    tabId: 7,
    documentId: "document-one",
    instanceId: "instance",
  }
  const request = { v: 1, kind: "request", id: "request", deadline: Date.now() + 1000, method: "editor.content.replace" }
  const params = { reference, confirm: true, expectedRevision: "0".repeat(64), content: { format: "text", value: "safe" } }
  assert.equal(decodeIncoming({ ...request, params }).kind, "request")
  assert.equal(
    decodeIncoming({ ...request, params: { ...params, content: { format: "text", value: "<p>Literal text</p>" } } }).kind,
    "request",
  )
  for (const method of ["editor.write.check", "editor.write.prepare"])
    assert.throws(() => decodeIncoming({ ...request, method, params }), { code: "PROTOCOL" })
  for (const invalid of [
    { ...params, selector: "textarea" },
    { ...params, confirm: false },
    { ...params, expectedRevision: undefined },
    { ...params, reference: { ...reference, origin: origin + "/editor" } },
    { ...params, content: { format: "rich-text", value: "<p>Draft</p>" } },
    { ...params, content: { ...params.content, plainText: "safe" } },
    { ...params, content: { ...params.content, contentHash: "0".repeat(64) } },
    { ...params, content: { format: "text", value: "x".repeat(editorLimits.inputChars + 1) } },
  ])
    assert.throws(() => decodeIncoming({ ...request, params: invalid }), { code: "PROTOCOL" })
})

test("protocol rejects extra authority fields, unknown methods, non-JSON and oversized/deep payloads", () => {
  const request = { v: 1, kind: "request", id: "id", method: "page.read", params: {}, deadline: Date.now() + 1000 }
  assert.equal(decodeIncoming(request).kind, "request")
  for (const invalid of [
    { ...request, role: "ui" },
    { ...request, method: "debugger.sendCommand" },
    { ...request, params: { frameId: 0 } },
    { ...request, v: 2 },
  ])
    assert.throws(() => decodeIncoming(invalid))
  assert.equal(boundedJson({ function: () => 1 }), false)
  assert.equal(boundedJson({ value: "x".repeat(133_000) }), false)
  let deep: unknown = null
  for (let depth = 0; depth < 20; depth++) deep = { child: deep }
  assert.equal(boundedJson(deep), false)
  assert.throws(() =>
    decodeIncoming({ ...request, method: "access.request", params: { capabilities: ["page.read", "page.read"] } }),
  )
  assert.throws(() => decodeResult("workspace.get", { name: 1 }))
  assert.throws(() => decodeResult("access.grants", { grants: [{ id: "forged" }] }))
  assert.throws(() => decodeSnapshot("access", { capabilities: ["debugger"] }))
  for (const [method, params] of [
    ["page.observe", { includeScreenshot: undefined }],
    ["page.click", { x: 1, y: 2, extra: true }],
    ["page.scroll", { deltaX: 0, deltaY: 0 }],
    ["page.type", { text: "x", text2: "y" }],
    ["page.keypress", { key: "Enter", confirm: "yes" }],
    ["page.navigate", { url: "https://user:password@example.com/", confirm: true }],
  ] as const)
    assert.throws(() => decodeIncoming({ ...request, method, params }))
})

test("Chrome sender identity rejects iframe, opaque, stale, cross-extension and mismatched origins", () => {
  const policy = { extensionId, origins: [origin], incognito: false }
  assert.equal(identify(web, true, policy).kind, "web")
  assert.equal(identify(ui, false, policy).kind, "ui")
  assert.equal(identify({ ...web, id: extensionId }, false, policy).kind, "agent")
  for (const sender of [
    { ...web, frameId: 1 },
    { ...web, origin: "null" },
    { ...web, url: `${origin.replace(":3000", ":3001")}/` },
    { ...web, id: extensionId },
    { ...web, documentId: undefined },
    { ...web, documentLifecycle: "cached" },
    { ...web, tab: { id: 7, incognito: true } },
    { ...web, url: "https://evil.example/" },
  ])
    assert.throws(() => identify(sender, true, policy))
  assert.throws(() => identify({ id: extensionId, url: `chrome-extension://${extensionId}/untrusted.html` }, false, policy))
})

test("Web cannot read or write until explicit UI approval; grants remain capability-scoped", async (t) => {
  const { client, approve, admin } = fixture(t)
  const site = client()
  await assert.rejects(site.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
  await assert.rejects(site.request("workspace.set", { name: "Hostile" }), { code: "FORBIDDEN" })
  await assert.rejects(site.request("access.decide", { id: "fake", allow: true }), { code: "FORBIDDEN" })
  await approve(site, ["workspace.read"])
  assert.deepEqual(await site.request("workspace.get", {}), { name: "Workspace" })
  await assert.rejects(site.request("page.read", {}), { code: "NOT_AUTHORIZED" })
  const { grants } = await admin.request("access.grants", {})
  await admin.request("access.revoke", { id: grants[0].id })
  await assert.rejects(site.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
})

test("page replies are routed only from the authorized document agent", async (t) => {
  const { client, approve, broker } = fixture(t)
  const site = client()
  await approve(site)
  const connection = pair()
  broker.attach(connection.server, { ...web, id: extensionId }, false)
  const dispose = attachPageAgent(connection.client, () => ({
    title: "Page",
    url: `${origin}/extension`,
    selection: "Selected text",
  }))
  t.after(dispose)
  assert.equal((await site.request("page.read", {})).selection, "Selected text")
  await assert.rejects(site.request("page.read", { tabId: 8 }), { code: "FORBIDDEN" })
  const otherDocument = client({ ...web, documentId: "document-two" })
  await assert.rejects(otherDocument.request("page.read", {}), { code: "NOT_AUTHORIZED" })
  await broker.invalidateTab(7)
  assert.equal(broker.counts().reads, 0)
  const next = client({ ...web, documentId: "document-three" })
  await assert.rejects(next.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
})

test("visual observation and bounded page actions use the authorized document agent", async (t) => {
  const actions: unknown[] = []
  let captured = 0
  let navigated = ""
  const { client, approve, broker } = fixture(t, {
    capturePage: async () => {
      captured++
      return { dataUrl: "data:image/jpeg;base64,YWJj", mimeType: "image/jpeg" as const, width: 640, height: 360 }
    },
    navigatePage: async (_tabId, url) => {
      navigated = url
    },
  })
  const site = client()
  await approve(site, ["page.observe", "page.click", "page.scroll", "page.type", "page.keypress", "page.navigate"])
  const connection = pair()
  broker.attach(connection.server, { ...web, id: extensionId }, false)
  const dispose = attachPageAgent(connection.client, {
    read: () => ({ title: "Page", url: `${origin}/`, selection: "" }),
    observe: () => ({
      page: { title: "Visual page", url: `${origin}/`, selection: "" },
      viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 120, devicePixelRatio: 1 },
      sensitiveFields: false,
    }),
    action: (action) => {
      actions.push(action)
      return { accepted: true, action: action.action }
    },
  })
  t.after(dispose)
  const observation = await site.request("page.observe", {})
  assert.equal(observation.viewport.scrollY, 120)
  assert.equal(observation.screenshot?.mimeType, "image/jpeg")
  assert.equal(observation.screenshot?.width, 640)
  assert.equal(observation.screenshot?.height, 360)
  assert.equal(observation.screenshot?.pixelRatio, 0.5)
  assert.equal(captured, 1)
  assert.deepEqual(await site.request("page.click", { x: 10, y: 20 }), { accepted: true, action: "click" })
  assert.deepEqual(await site.request("page.scroll", { deltaX: 0, deltaY: 400 }), { accepted: true, action: "scroll" })
  assert.deepEqual(await site.request("page.type", { text: "hello" }), { accepted: true, action: "type" })
  assert.deepEqual(await site.request("page.keypress", { key: "Enter" }), { accepted: true, action: "keypress" })
  await assert.rejects(site.request("page.navigate", { url: `${origin}/next` }), { code: "CONFIRMATION_REQUIRED" })
  assert.deepEqual(await site.request("page.navigate", { url: `${origin}/next`, confirm: true }), {
    accepted: true,
    action: "navigate",
    url: `${origin}/next`,
  })
  assert.equal(navigated, `${origin}/next`)
  assert.equal(actions.length, 4)
})

for (const change of ["legacy", "scroll", "resize"] as const) {
  test(`screenshot geometry handles ${change} without misreporting image coordinates`, async (t) => {
    let observations = 0
    const { client, approve, broker } = fixture(t, {
      capturePage: async () => ({ dataUrl: "data:image/jpeg;base64,YWJj", mimeType: "image/jpeg" }),
    })
    const site = client()
    await approve(site, ["page.observe"])
    const connection = pair()
    broker.attach(connection.server, { ...web, id: extensionId }, false)
    t.after(
      attachPageAgent(connection.client, {
        read: () => ({ title: "Page", url: `${origin}/`, selection: "" }),
        observe: () => {
          observations++
          return {
            page: { title: "Page", url: `${origin}/`, selection: "" },
            viewport: {
              width: change === "resize" && observations >= 2 ? 500 : 400,
              height: 300,
              scrollX: 0,
              scrollY: change === "scroll" && observations >= 2 ? 100 : 0,
              devicePixelRatio: 2,
            },
            sensitiveFields: false,
          }
        },
      }),
    )
    if (change === "legacy") {
      const { screenshot } = await site.request("page.observe", {})
      assert.equal(screenshot?.width, 800)
      assert.equal(screenshot?.height, 600)
      assert.equal(screenshot?.pixelRatio, 2)
      assert.equal(observations, 2, "Screenshot observation should perform 1 pre-capture and 1 post-capture IPC")
    } else await assert.rejects(site.request("page.observe", {}), { code: "PAGE_CHANGED" })
  })
}

test("sensitive observations suppress screenshots and sensitive actions fail closed", async (t) => {
  let captured = 0
  const { client, approve, broker } = fixture(t, {
    capturePage: async () => {
      captured++
      return { dataUrl: "data:image/jpeg;base64,YWJj", mimeType: "image/jpeg" as const }
    },
  })
  const site = client()
  await approve(site, ["page.observe", "page.type"])
  const connection = pair()
  broker.attach(connection.server, { ...web, id: extensionId }, false)
  const dispose = attachPageAgent(connection.client, {
    read: () => ({ title: "Page", url: `${origin}/`, selection: "" }),
    observe: () => ({
      page: { title: "Sensitive", url: `${origin}/`, selection: "" },
      viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
      sensitiveFields: true,
    }),
    action: () => {
      throw new BridgeError("SENSITIVE_FIELD", "Sensitive fields cannot be controlled")
    },
  })
  t.after(dispose)
  const observation = await site.request("page.observe", {})
  assert.equal(observation.screenshot, undefined)
  assert.equal(observation.screenshotSuppressedReason, "sensitive-fields")
  assert.equal(captured, 0)
  await assert.rejects(site.request("page.type", { text: "secret" }), { code: "SENSITIVE_FIELD" })
})

for (const outcome of ["image", "capture-error", "queued"] as const) {
  test(`observation revocation rejects a pending ${outcome} result before it reaches the SDK`, async (t) => {
    let entered!: () => void
    const capturing = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const resume = new Promise<void>((resolve) => {
      release = resolve
    })
    let nativeCaptures = 0
    const { client, approve, broker, admin } = fixture(t, {
      capturePage: async (_tabId, context) => {
        entered()
        await resume
        if (outcome === "queued") context.assertAuthorized()
        nativeCaptures++
        if (outcome === "capture-error") throw new Error("Native capture unavailable")
        return { dataUrl: "data:image/jpeg;base64,YWJj", mimeType: "image/jpeg" }
      },
    })
    const site = client()
    await approve(site, ["page.observe"])
    const connection = pair()
    broker.attach(connection.server, { ...web, id: extensionId }, false)
    t.after(
      attachPageAgent(connection.client, {
        read: () => ({ title: "Page", url: `${origin}/`, selection: "" }),
        observe: () => ({
          page: { title: "Page", url: `${origin}/`, selection: "" },
          viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
          sensitiveFields: false,
        }),
      }),
    )
    const pending = site.request("page.observe", {})
    const rejected = assert.rejects(pending, { code: "NOT_AUTHORIZED" })
    await capturing
    const { grants } = await admin.request("access.grants", {})
    await admin.request("access.revoke", { id: grants[0].id })
    release()
    await rejected
    assert.equal(nativeCaptures, outcome === "queued" ? 0 : 1)
  })
}

test("cancelling an in-flight page action signals the isolated agent and does not replay it", async (t) => {
  const { client, approve, broker } = fixture(t)
  const site = client()
  await approve(site, ["page.click"])
  const connection = pair()
  broker.attach(connection.server, { ...web, id: extensionId }, false)
  let cancelled = false
  const dispose = attachPageAgent(connection.client, {
    read: () => ({ title: "Page", url: `${origin}/`, selection: "" }),
    action: async (_action, signal) =>
      await new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          cancelled = true
          reject(new BridgeError("CANCELLED", "Request cancelled"))
        })
      }),
  })
  t.after(dispose)
  const abort = new AbortController()
  const pending = site.request("page.click", { x: 1, y: 1 }, { signal: abort.signal })
  await delay(10)
  abort.abort()
  await assert.rejects(pending, { code: "CANCELLED" })
  await delay(10)
  assert.equal(cancelled, true)
  assert.equal(broker.counts().reads, 0)
})

test("grant receipts survive a worker restart but do not authorize new documents or instances", async (t) => {
  const { options, client, approve, broker } = fixture(t)
  const site = client()
  await approve(site, ["workspace.read"])
  broker.close()
  const restarted = createBroker(options)
  t.after(() => restarted.close())
  const sdk = createClient({
    connect: () => {
      const ports = pair()
      restarted.attach(ports.server, web, true)
      return ports.client
    },
  })
  t.after(() => sdk.close())
  assert.deepEqual(await sdk.request("workspace.get", {}), { name: "Workspace" })
  const separate = createBroker({ ...options, loadGrants: async () => undefined })
  t.after(() => separate.close())
  const isolated = createClient({
    connect: () => {
      const ports = pair()
      separate.attach(ports.server, web, true)
      return ports.client
    },
  })
  t.after(() => isolated.close())
  await assert.rejects(isolated.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
})

test("unsubscribed events do not fan out; rapid changes coalesce and stop on unsubscribe", async (t) => {
  const { admin, broker } = fixture(t)
  const quiet = pair()
  broker.attach(quiet.server, ui, false)
  const values: unknown[] = []
  const stop = admin.subscribe("workspace", (value) => values.push(value))
  await admin.connect()
  await delay(130)
  values.length = 0
  for (let index = 0; index < 500; index++) broker.workspaceChanged()
  await admin.request("workspace.set", { name: "Newest value" })
  await delay(150)
  assert.deepEqual(values, [{ name: "Newest value" }])
  assert.equal(quiet.delivered[1], 0, "Unsubscribed endpoint received a broadcast")
  stop()
  broker.workspaceChanged()
  await delay(130)
  assert.equal(values.length, 1)
})

test("a slow snapshot never creates an unbounded queue of storage reads", async (t) => {
  let resolve: ((value: string) => void) | undefined
  let calls = 0
  const { admin, broker } = fixture(t, {
    workspace: () => {
      calls++
      return new Promise<string>((done) => {
        resolve = done
      })
    },
  })
  const stop = admin.subscribe("workspace", () => undefined)
  await admin.connect()
  await delay(120)
  for (let index = 0; index < 1000; index++) broker.workspaceChanged()
  await delay(250)
  assert.equal(calls, 1)
  stop()
  resolve!("Ready")
})

test("flooding a connection disconnects it without flooding unrelated observers", async (t) => {
  const { broker, admin } = fixture(t)
  await admin.connect()
  const ports = pair()
  broker.attach(ports.server, web, true)
  for (let index = 0; index < 500; index++) ports.client.postMessage({ v: 1, kind: "subscribe", topic: "access" })
  await delay(20)
  assert.equal(ports.stopped(), true)
  assert(broker.counts().sessions <= 1)
  assert.deepEqual(await admin.request("workspace.get", {}), { name: "Workspace" })
})

test("document rate limits span Ports, isolate other documents and refill", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const { broker, client } = fixture(t)
  const original = client()
  await original.connect()
  const flood = pair()
  broker.attach(flood.server, web, true)
  for (let index = 0; index < 100; index++) flood.client.postMessage({ v: 1, kind: "subscribe", topic: "access" })
  await delay(0)
  assert.equal(flood.stopped(), true)
  await assert.rejects(original.request("bridge.info", {}), { code: "DISCONNECTED" })
  await assert.rejects(client().connect(), { code: "DISCONNECTED" }, "A fresh Port cannot reset the document budget")
  const unrelated = client({ ...web, tab: { id: 8, incognito: false }, documentId: "document-two" })
  assert.equal((await unrelated.request("bridge.info", {})).version, 1)
  now += 1000
  const recovered = client()
  await recovered.connect()
  assert.equal((await recovered.request("bridge.info", {})).version, 1)
})

test("duplicate and expired request IDs never re-execute a command", async (t) => {
  let writes = 0
  const { broker } = fixture(t, {
    setWorkspace: async () => {
      writes++
    },
  })
  const ports = pair()
  broker.attach(ports.server, ui, false)
  const replies: unknown[] = []
  ports.client.onMessage.addListener((value) => replies.push(value))
  const request = {
    v: 1,
    kind: "request",
    id: "once",
    method: "workspace.set",
    params: { name: "New" },
    deadline: Date.now() + 1000,
  }
  ports.client.postMessage(request)
  ports.client.postMessage(request)
  ports.client.postMessage({ ...request, id: "expired", deadline: Date.now() - 1 })
  await delay(20)
  assert.equal(writes, 1)
  assert(replies.some((value) => JSON.stringify(value).includes("DUPLICATE")))
  assert(replies.some((value) => JSON.stringify(value).includes("EXPIRED")))
})

test("closing SDK rejects in-flight operations; persistent write results are not automatically retried", async (t) => {
  let writes = 0
  let finish: (() => void) | undefined
  const { admin } = fixture(t, {
    setWorkspace: () => {
      writes++
      return new Promise<void>((done) => {
        finish = done
      })
    },
  })
  const result = admin.request("workspace.set", { name: "Saved once" })
  const rejected = assert.rejects(result, { code: "CLOSED" })
  await delay(10)
  admin.close()
  await rejected
  assert.equal(writes, 1)
  finish!()
})

test("disconnected approval requests and agent clients cannot escalate to trusted UI", async (t) => {
  const { client, admin, broker } = fixture(t)
  const site = client()
  const request = await site.request("access.request", { capabilities: ["page.read"] })
  site.close()
  await delay(10)
  await assert.rejects(admin.request("access.decide", { id: request.id, allow: true }), { code: "EXPIRED" })
  const ports = pair()
  broker.attach(ports.server, { ...web, id: extensionId }, false)
  ports.client.postMessage({
    v: 1,
    kind: "request",
    id: "escalate",
    method: "access.grants",
    params: {},
    deadline: Date.now() + 1000,
  })
  await delay(10)
  assert.equal(ports.stopped(), true)
  assert.equal((await admin.request("access.grants", {})).grants.length, 0)
})

test("malformed saved grants and wrong channel names fail closed", async (t) => {
  const { broker, client } = fixture(t, {
    loadGrants: async () => ({
      version: 1,
      grants: [{ ...web, key: "forged", capabilities: ["workspace.read"], expiresAt: Date.now() + 9999 }],
    }),
  })
  await assert.rejects(client().request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
  const ports = pair()
  broker.attach(ports.server, ui, false, `${PORT_NAME}-wrong`)
  assert.equal(ports.stopped(), true)
})

test("a synchronous unavailable transport does not poison the next manual connection", async (t) => {
  const { broker } = fixture(t)
  let calls = 0
  const sdk = createClient({
    connect() {
      if (++calls === 1) throw new Error("Temporarily unavailable")
      const ports = pair()
      broker.attach(ports.server, ui, false)
      return ports.client
    },
  })
  t.after(() => sdk.close())
  await assert.rejects(sdk.connect(), /Temporarily unavailable/)
  assert.deepEqual(await sdk.request("workspace.get", {}), { name: "Workspace" })
  assert.equal(calls, 2)
})

test("cancellation clears an unresponsive page read and does not leak ownership", async (t) => {
  const { broker, client, approve } = fixture(t)
  const site = client()
  await approve(site)
  const ports = pair()
  broker.attach(ports.server, { ...web, id: extensionId }, false)
  const abort = new AbortController()
  const read = site.request("page.read", {}, { signal: abort.signal })
  const rejected = assert.rejects(read, { code: "CANCELLED" })
  await delay(10)
  assert.equal(broker.counts().reads, 1)
  abort.abort()
  await rejected
  await delay(10)
  assert.equal(broker.counts().reads, 0)
})

test("browser permissions and persisted approval must both succeed before Web access", async (t) => {
  let permitted = true
  let failSave = true
  const { client, admin, broker } = fixture(t, {
    authorizeOrigin: async () => permitted,
    saveGrants: async () => {
      if (failSave) throw new Error("Storage unavailable")
    },
  })
  const site = client()
  const request = await site.request("access.request", { capabilities: ["workspace.read"] })
  await assert.rejects(admin.request("access.decide", { id: request.id, allow: true }), { code: "INTERNAL" })
  await assert.rejects(site.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
  failSave = false
  await admin.request("access.decide", { id: request.id, allow: true })
  assert.equal((await site.request("workspace.get", {})).name, "Workspace")
  permitted = false
  await assert.rejects(site.request("workspace.get", {}), { code: "FORBIDDEN" })
  await broker.revokeAll()
  assert.deepEqual((await admin.request("access.grants", {})).grants, [])
})

test("SDK bounds requests queued before negotiation completes", async (t) => {
  const ports = pair()
  let connections = 0
  const sdk = createClient({
    connect: () => {
      connections++
      return ports.client
    },
    timeoutMs: 100,
  })
  t.after(() => sdk.close())
  const outcomes = Array.from({ length: 40 }, () =>
    sdk.request("workspace.get", {}).then(
      () => "UNEXPECTED_SUCCESS",
      (reason: { code: string }) => reason.code,
    ),
  )
  assert.equal(await outcomes[39], "BUSY")
  sdk.close()
  const all = await Promise.all(outcomes)
  assert.equal(all.filter((value) => value === "BUSY").length, 8)
  assert.equal(connections, 1, "Concurrent callers opened more than one transport")
})

test("a queued request can cancel without waiting for the connection timeout", async (t) => {
  const ports = pair()
  const sdk = createClient({ connect: () => ports.client, timeoutMs: 1000 })
  t.after(() => sdk.close())
  const controller = new AbortController()
  const pending = sdk.request("workspace.get", {}, { signal: controller.signal }).then(
    () => "UNEXPECTED_SUCCESS",
    (reason: { code: string }) => reason.code,
  )
  await delay(5)
  controller.abort()
  assert.equal(await Promise.race([pending, delay(100).then(() => "STILL_WAITING")]), "CANCELLED")
})

test("page agent resumes a suspended document without stale disconnects clearing its new Port", async (t) => {
  const connections: ReturnType<typeof pair>[] = []
  const callbacks: (() => void)[][] = []
  const agent = createPageAgent({
    connect() {
      const ports = pair(),
        listeners: (() => void)[] = []
      const add = ports.client.onDisconnect.addListener
      ports.client.onDisconnect.addListener = (listener) => {
        listeners.push(listener)
        add(listener)
      }
      connections.push(ports)
      callbacks.push(listeners)
      return ports.client
    },
    read: () => ({ title: "Restored document", url: `${origin}/`, selection: "Restored selection" }),
  })
  t.after(() => agent.close())
  assert.equal(agent.connect(), true)
  agent.connect()
  assert.equal(connections.length, 1)
  agent.suspend()
  assert.equal(connections[0].stopped(), true)
  assert.equal(agent.connect(), true)
  assert.equal(connections.length, 2)
  for (const callback of callbacks[0]) callback()
  agent.connect()
  assert.equal(connections.length, 2)
  let result: unknown
  connections[1].server.onMessage.addListener((value) => {
    result = value
  })
  connections[1].server.postMessage({ v: 1, kind: "agent.read", id: "after-bfcache" })
  await delay(0)
  assert.deepEqual(result, {
    v: 1,
    kind: "agent.result",
    id: "after-bfcache",
    value: { title: "Restored document", url: `${origin}/`, selection: "Restored selection" },
  })
  agent.close()
  assert.equal(agent.connect(), false)
})

test("content entry retains its reconnect hook across persisted pagehide and pageshow", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "content-lifecycle-"))
  const keys = ["chrome", "window", "document", "location", "__browserClientPageAgent"] as const
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const connections: ReturnType<typeof pair>[] = []
  const events = new Map<string, Set<(event: PageTransitionEvent) => void>>()
  t.after(async () => {
    for (const connection of connections) connection.client.disconnect()
    await delay(0)
    for (const key of keys) {
      const descriptor = previous.get(key)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await rm(root, { recursive: true, force: true })
  })
  Object.assign(globalThis, {
    chrome: {
      runtime: {
        connect() {
          const ports = pair()
          connections.push(ports)
          return ports.client
        },
      },
    },
    window: {
      addEventListener(name: string, listener: (event: PageTransitionEvent) => void) {
        const listeners = events.get(name) ?? new Set()
        listeners.add(listener)
        events.set(name, listeners)
      },
      removeEventListener(name: string, listener: (event: PageTransitionEvent) => void) {
        events.get(name)?.delete(listener)
      },
      getSelection: () => null,
    },
    document: { title: "Cached page", activeElement: null, querySelector: () => null, querySelectorAll: () => [] },
    location: { origin, pathname: "/" },
  })
  Reflect.deleteProperty(globalThis, "__browserClientPageAgent")
  const sdk = join(root, "node_modules/@browser-client/extension-sdk")
  await mkdir(sdk, { recursive: true })
  await writeFile(
    join(sdk, "package.json"),
    JSON.stringify({
      type: "module",
      exports: {
        "./agent": "./agent.mjs",
        "./dom-agent": "./dom-agent.mjs",
        "./protocol": "./protocol.mjs",
        "./editor": "./editor.mjs",
        "./page-policy": "./page-policy.mjs",
      },
    }),
  )
  for (const name of ["agent", "dom-agent", "protocol", "editor", "page-policy"]) {
    await writeFile(
      join(sdk, `${name}.mjs`),
      `export * from ${JSON.stringify(new URL(`../../packages/extension-sdk/src/${name}.mts`, import.meta.url).href)}\n`,
    )
  }
  const capabilityPackage = join(root, "node_modules/@browser-client/browser-agent")
  await mkdir(capabilityPackage, { recursive: true })
  await writeFile(join(capabilityPackage, "package.json"), JSON.stringify({ type: "module", exports: "./index.mjs" }))
  await writeFile(
    join(capabilityPackage, "index.mjs"),
    `export * from ${JSON.stringify(new URL("../../packages/browser-agent/src/index.mts", import.meta.url).href)}\n`,
  )
  await mkdir(join(root, "lib"))
  await writeFile(
    join(root, "lib/editor-adapters.ts"),
    await readFile(new URL("../fixtures/editor-adapter.ts", import.meta.url)),
  )
  await writeFile(
    join(root, "lib/agent-policy.ts"),
    await readFile(new URL("../../templates/extension/src/lib/agent-policy.ts", import.meta.url)),
  )
  await writeFile(
    join(root, "bridge-policy.ts"),
    await readFile(new URL("../../templates/extension/src/bridge-policy.ts", import.meta.url)),
  )
  await writeFile(
    join(root, "content.ts"),
    await readFile(new URL("../../templates/extension/src/content.ts", import.meta.url)),
  )
  await import(pathToFileURL(join(root, "content.ts")).href)
  const scope = globalThis as typeof globalThis & { __browserClientPageAgent?: { connect(): void } }
  assert.equal(connections.length, 1)
  // Model browser-trusted lifecycle callbacks; synthetic DOM events are tested separately below.
  const transition = (name: string, persisted: boolean, isTrusted = true) => {
    for (const listener of events.get(name) ?? []) listener({ type: name, persisted, isTrusted } as PageTransitionEvent)
  }
  transition("pagehide", false, false)
  assert.equal(connections[0].stopped(), false, "An untrusted page event closed the agent")
  transition("pageshow", true, false)
  assert.equal(connections.length, 1)
  transition("pagehide", true)
  assert.equal(connections[0].stopped(), true)
  assert.equal(typeof scope.__browserClientPageAgent?.connect, "function", "A cached document lost its bootstrap hook")
  transition("pageshow", true)
  assert.equal(connections.length, 2)
  scope.__browserClientPageAgent!.connect()
  assert.equal(connections.length, 2)
  transition("pagehide", false)
  assert.equal(scope.__browserClientPageAgent, undefined)
  transition("pageshow", true)
  assert.equal(connections.length, 2)

  // Dynamic origin (not in static autoConnectOrigins) does not auto-connect on load or BFCache pageshow,
  // suspends cleanly on pagehide(persisted=true), and recovers immediately when preparePage() invokes connect() (A-08c).
  const dynamicConnections: ReturnType<typeof pair>[] = []
  t.after(() => {
    for (const connection of dynamicConnections) connection.client.disconnect()
  })
  const dynamicEvents = new Map<string, Set<(event: PageTransitionEvent) => void>>()
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://127.0.0.1:45123" } })
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener: (name: string, fn: (event: PageTransitionEvent) => void) => {
        const set = dynamicEvents.get(name) ?? new Set()
        set.add(fn)
        dynamicEvents.set(name, set)
      },
      removeEventListener: (name: string, fn: (event: PageTransitionEvent) => void) => {
        dynamicEvents.get(name)?.delete(fn)
      },
    },
  })
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime: {
        connect: () => {
          const ports = pair()
          dynamicConnections.push(ports)
          return ports.client
        },
        lastError: undefined,
      },
    },
  })
  const dynamicRoot = await mkdtemp(join(tmpdir(), "browser-client-dynamic-bfcache-"))
  t.after(() => rm(dynamicRoot, { recursive: true, force: true }))
  await mkdir(join(dynamicRoot, "lib"))
  await cp(join(root, "node_modules"), join(dynamicRoot, "node_modules"), { recursive: true })
  await writeFile(
    join(dynamicRoot, "lib/editor-adapters.ts"),
    await readFile(new URL("../../templates/extension/src/lib/editor-adapters.ts", import.meta.url)),
  )
  await writeFile(
    join(dynamicRoot, "lib/agent-policy.ts"),
    await readFile(new URL("../../templates/extension/src/lib/agent-policy.ts", import.meta.url)),
  )
  await writeFile(
    join(dynamicRoot, "bridge-policy.ts"),
    await readFile(new URL("../../templates/extension/src/bridge-policy.ts", import.meta.url)),
  )
  await writeFile(
    join(dynamicRoot, "content.ts"),
    await readFile(new URL("../../templates/extension/src/content.ts", import.meta.url)),
  )
  await import(pathToFileURL(join(dynamicRoot, "content.ts")).href)
  const readHook = () => (globalThis as { __browserClientPageAgent?: { connect(): void } }).__browserClientPageAgent
  assert.equal(dynamicConnections.length, 0, "Dynamic origin must not auto-connect before preparePage()")
  assert.equal(typeof readHook()?.connect, "function")
  readHook()!.connect()
  assert.equal(dynamicConnections.length, 1)
  const dynamicTransition = (name: string, persisted: boolean) => {
    for (const listener of dynamicEvents.get(name) ?? [])
      listener({ type: name, persisted, isTrusted: true } as PageTransitionEvent)
  }
  dynamicTransition("pagehide", true)
  assert.equal(dynamicConnections[0]!.stopped(), true)
  assert.equal(typeof readHook()?.connect, "function")
  dynamicTransition("pageshow", true)
  assert.equal(dynamicConnections.length, 1, "Dynamic origin must stay dormant until preparePage() wakes it")
  readHook()!.connect()
  assert.equal(dynamicConnections.length, 2, "On-demand preparePage() must reconnect a BFCache-restored dynamic document")
  dynamicTransition("pagehide", false)
  assert.equal(readHook(), undefined)
})

test("content agent requires confirmation for focused high-impact typing and never falsely passes indeterminate negative waits", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "browser-client-content-policy-"))
  const keys = [
    "chrome",
    "window",
    "document",
    "location",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "InputEvent",
    "__browserClientPageAgent",
  ] as const
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const connections: ReturnType<typeof pair>[] = []
  t.after(async () => {
    for (const connection of connections) connection.client.disconnect()
    await delay(0)
    for (const key of keys) {
      const descriptor = previous.get(key)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await rm(root, { recursive: true, force: true })
  })

  class FakeElement {
    tagName: string
    textContent: string | null = ""
    attrs: Record<string, string>
    constructor(tagName: string, attrs: Record<string, string> = {}) {
      this.tagName = tagName
      this.attrs = attrs
    }
    hasAttribute(name: string) {
      return Object.hasOwn(this.attrs, name)
    }
    getAttribute(name: string) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null
    }
    closest(selector: string) {
      if (selector === "[data-browser-client-high-impact]" && this.hasAttribute("data-browser-client-high-impact")) return this
      return null
    }
  }
  class FakeHTMLElement extends FakeElement {
    isContentEditable = false
    dispatched: string[] = []
    dispatchEvent(event: { type: string }) {
      this.dispatched.push(event.type)
      return true
    }
  }
  class FakeHTMLInputElement extends FakeHTMLElement {
    type = "text"
    value = ""
    selectionStart = 0
    selectionEnd = 0
    setRangeText(text: string, start: number, end: number) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end)
      this.selectionStart = start + text.length
      this.selectionEnd = this.selectionStart
    }
  }
  class FakeHTMLTextAreaElement extends FakeHTMLElement {}
  class FakeInputEvent {
    type: string
    constructor(type: string) {
      this.type = type
    }
  }

  const highImpactInput = new FakeHTMLInputElement("INPUT", { "data-browser-client-high-impact": "" })
  const hugeElements = Array.from({ length: 20_050 }, () => new FakeElement("DIV"))

  Object.assign(globalThis, {
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    InputEvent: FakeInputEvent,
    chrome: {
      runtime: {
        connect() {
          const ports = pair()
          connections.push(ports)
          return ports.client
        },
      },
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => null,
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    },
    document: {
      title: "High impact page",
      activeElement: highImpactInput,
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel === "*" ? hugeElements : []),
    },
    location: { origin, pathname: "/" },
  })
  Reflect.deleteProperty(globalThis, "__browserClientPageAgent")

  const sdk = join(root, "node_modules/@browser-client/extension-sdk")
  await mkdir(sdk, { recursive: true })
  await writeFile(
    join(sdk, "package.json"),
    JSON.stringify({
      type: "module",
      exports: {
        "./agent": "./agent.mjs",
        "./dom-agent": "./dom-agent.mjs",
        "./protocol": "./protocol.mjs",
        "./editor": "./editor.mjs",
        "./page-policy": "./page-policy.mjs",
      },
    }),
  )
  for (const name of ["agent", "dom-agent", "protocol", "editor", "page-policy"]) {
    await writeFile(
      join(sdk, `${name}.mjs`),
      `export * from ${JSON.stringify(new URL(`../../packages/extension-sdk/src/${name}.mts`, import.meta.url).href)}\n`,
    )
  }
  const capabilityPackage = join(root, "node_modules/@browser-client/browser-agent")
  await mkdir(capabilityPackage, { recursive: true })
  await writeFile(join(capabilityPackage, "package.json"), JSON.stringify({ type: "module", exports: "./index.mjs" }))
  await writeFile(
    join(capabilityPackage, "index.mjs"),
    `export * from ${JSON.stringify(new URL("../../packages/browser-agent/src/index.mts", import.meta.url).href)}\n`,
  )
  await mkdir(join(root, "lib"))
  await writeFile(
    join(root, "lib/editor-adapters.ts"),
    await readFile(new URL("../../templates/extension/src/lib/editor-adapters.ts", import.meta.url)),
  )
  await writeFile(
    join(root, "lib/agent-policy.ts"),
    await readFile(new URL("../../templates/extension/src/lib/agent-policy.ts", import.meta.url)),
  )
  await writeFile(
    join(root, "bridge-policy.ts"),
    await readFile(new URL("../../templates/extension/src/bridge-policy.ts", import.meta.url)),
  )
  await writeFile(
    join(root, "content.ts"),
    await readFile(new URL("../../templates/extension/src/content.ts", import.meta.url)),
  )
  await import(pathToFileURL(join(root, "content.ts")).href)
  assert.equal(connections.length, 1)

  const serverPort = connections[0]!.server
  const sendAndWait = (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const onMessage = (value: unknown) => {
        const rec = value as Record<string, unknown>
        if (rec.id === msg.id) {
          serverPort.onMessage.removeListener(onMessage)
          resolve(rec)
        }
      }
      serverPort.onMessage.addListener(onMessage)
      serverPort.postMessage(msg)
    })

  // 1. Focused typing into high-impact field without confirm=true fails with CONFIRMATION_REQUIRED (S-07).
  const blocked = await sendAndWait({
    v: 1,
    kind: "agent.action",
    id: "type_no_confirm",
    action: { action: "type", text: "1000" },
  })
  assert.equal(blocked.kind, "agent.error")
  assert.equal(blocked.code, "CONFIRMATION_REQUIRED")
  assert.equal(highImpactInput.value, "")

  // 2. With confirm=true, focused typing succeeds.
  const allowed = await sendAndWait({
    v: 1,
    kind: "agent.action",
    id: "type_confirmed",
    action: { action: "type", text: "1000", confirm: true },
  })
  assert.equal(allowed.kind, "agent.result")
  assert.equal(highImpactInput.value, "1000")

  // 3. On a truncated (>20,000 element) document, negative wait (present=false) must NOT falsely succeed immediately (A-02).
  const negWait = await sendAndWait({
    v: 1,
    kind: "agent.wait",
    id: "wait_indeterminate",
    condition: { kind: "text", text: "Loading", present: false, timeoutMs: 120 },
  })
  assert.equal(negWait.kind, "agent.error")
  assert.equal(negWait.code, "TIMEOUT")
})

test("invalidated Chrome event objects cannot prevent SDK pending-call cleanup", async (t) => {
  const ports = pair()
  const sdk = createClient({ connect: () => ports.client, timeoutMs: 1000 })
  t.after(() => sdk.close())
  const pending = sdk.request("workspace.get", {})
  const rejected = assert.rejects(pending, { code: "CLOSED" })
  await delay(0)
  ports.client.onMessage.removeListener = () => {
    throw new Error("Extension context invalidated")
  }
  ports.client.onDisconnect.removeListener = () => {
    throw new Error("Extension context invalidated")
  }
  assert.doesNotThrow(() => sdk.close())
  await rejected
  assert.equal(sdk.getState(), "closed")
})

test("cancelled negotiation waiters are pruned instead of accumulating on the shared connection", async (t) => {
  const ports = pair()
  const sdk = createClient({ connect: () => ports.client, timeoutMs: 30_000 })
  t.after(() => sdk.close())
  for (let index = 0; index < 100; index++) {
    const controller = new AbortController()
    const rejected = assert.rejects(sdk.request("workspace.get", {}, { signal: controller.signal }), { code: "CANCELLED" })
    controller.abort()
    await rejected
    assert.equal(sdk.diagnostics().connectionWaiters, 0)
    assert.equal(sdk.diagnostics().requests, 0)
  }
  assert.equal(sdk.diagnostics().pending, 1, "Only the shared handshake may remain")
})

test("page-agent suspension closes its Port even when event cleanup throws", (t) => {
  const connections: ReturnType<typeof pair>[] = []
  const agent = createPageAgent({
    connect() {
      const ports = pair()
      connections.push(ports)
      return ports.client
    },
    read: () => ({ title: "", url: `${origin}/`, selection: "" }),
  })
  t.after(() => agent.close())
  agent.connect()
  connections[0].client.onMessage.removeListener = () => {
    throw new Error("Context invalidated")
  }
  connections[0].client.onDisconnect.removeListener = () => {
    throw new Error("Context invalidated")
  }
  assert.doesNotThrow(() => agent.suspend())
  assert.equal(connections[0].stopped(), true)
  agent.connect()
  assert.equal(connections.length, 2)
})

test("late messages and disconnects from a retired transport cannot replace or close a new SDK session", async (t) => {
  const { broker } = fixture(t)
  const connections: ReturnType<typeof pair>[] = []
  const callbacks: { messages: ((value: unknown) => void)[]; disconnected: (() => void)[] }[] = []
  const sdk = createClient({
    connect() {
      const ports = pair(),
        saved = { messages: [] as ((value: unknown) => void)[], disconnected: [] as (() => void)[] }
      const addMessage = ports.client.onMessage.addListener,
        addDisconnect = ports.client.onDisconnect.addListener
      ports.client.onMessage.addListener = (listener) => {
        saved.messages.push(listener)
        addMessage(listener)
      }
      ports.client.onDisconnect.addListener = (listener) => {
        saved.disconnected.push(listener)
        addDisconnect(listener)
      }
      broker.attach(ports.server, ui, false)
      connections.push(ports)
      callbacks.push(saved)
      return ports.client
    },
  })
  t.after(() => sdk.close())
  const received: unknown[] = []
  sdk.subscribe("workspace", (value) => received.push(value))
  const info = await sdk.request("bridge.info", {})
  await delay(130)
  connections[0].client.disconnect()
  await delay(0)
  assert.deepEqual(await sdk.request("workspace.get", {}), { name: "Workspace" })
  await delay(130)
  received.length = 0
  for (const receive of callbacks[0].messages)
    receive({ v: 1, kind: "event", topic: "workspace", epoch: info.epoch, revision: 9999, value: { name: "Stale document" } })
  for (const disconnect of callbacks[0].disconnected) disconnect()
  assert.equal(sdk.getState(), "connected")
  assert.deepEqual(received, [])
  assert.equal(connections.length, 2)
  assert.deepEqual(await sdk.request("workspace.get", {}), { name: "Workspace" })
})

test("unsolicited agent replies are rate-limited while broker-initiated replies are not amplified into self-disconnect", async (t) => {
  const { broker } = fixture(t)
  const flood = pair()
  broker.attach(flood.server, { ...web, id: extensionId }, false)
  for (let index = 0; index < 40; index++)
    flood.client.postMessage({ v: 1, kind: "agent.result", id: `unsolicited-${index}`, value: null })
  await delay(10)
  assert.equal(flood.stopped(), true)
})

test("revoking a grant cancels queued page actions before agent dispatch", async (t) => {
  let agentCalls = 0
  let releaseFirst!: () => void
  const firstEntered = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let resumeFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    resumeFirst = resolve
  })
  const { broker, admin, client } = fixture(t)
  const agentPort = pair()
  broker.attach(agentPort.server, { ...web, id: extensionId }, false)
  const stopAgent = attachPageAgent(agentPort.client, {
    read: () => ({ title: "Demo", url: `${origin}/extension`, selection: "" }),
    observe: () => ({
      page: { title: "Demo", url: `${origin}/extension`, selection: "" },
      viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
      sensitiveFields: false,
    }),
    action: async (action) => {
      agentCalls++
      if (agentCalls === 1) {
        releaseFirst()
        await firstGate
      }
      return { accepted: true, action: action.action }
    },
  })
  t.after(stopAgent)
  const site = client()
  const requested = await site.request("access.request", { capabilities: ["page.scroll"] })
  await admin.request("access.decide", { id: requested.id, allow: true })
  const first = site.request("page.scroll", { deltaX: 0, deltaY: 100 })
  await firstEntered
  const second = site.request("page.scroll", { deltaX: 0, deltaY: 200 })
  await delay(5)
  const grants = await admin.request("access.grants", {})
  assert.equal(grants.grants.length, 1)
  await admin.request("access.revoke", { id: grants.grants[0].id })
  assert.equal(agentCalls, 1)
  resumeFirst()
  await assert.rejects(first, { code: "NOT_AUTHORIZED" })
  await assert.rejects(second, { code: "NOT_AUTHORIZED" })
  assert.equal(agentCalls, 1)
})

test("workspace subscription established before grant delivers snapshot once workspace.read is approved", async (t) => {
  const { admin, client } = fixture(t)
  const site = client()
  const snapshots: unknown[] = []
  const stop = site.subscribe("workspace", (value) => snapshots.push(value))
  t.after(stop)
  await delay(15)
  assert.deepEqual(snapshots, [])
  const requested = await site.request("access.request", { capabilities: ["workspace.read"] })
  await admin.request("access.decide", { id: requested.id, allow: true })
  for (let attempt = 0; snapshots.length < 1 && attempt < 30; attempt++) await delay(10)
  assert.deepEqual(snapshots, [{ name: "Workspace" }])
  await admin.request("workspace.set", { name: "Updated" })
  for (let attempt = 0; snapshots.length < 2 && attempt < 30; attempt++) await delay(10)
  assert.deepEqual(snapshots, [{ name: "Workspace" }, { name: "Updated" }])
})

test("UI access snapshots increment grantRevision when a grant is replaced with the same total count", async (t) => {
  const { admin, client } = fixture(t)
  const site = client()
  const revisions: Array<{ pending: number; grants: number; grantRevision?: number }> = []
  const stop = admin.subscribe("access", (value) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      revisions.push(value as { pending: number; grants: number; grantRevision?: number })
  })
  t.after(stop)
  const first = await site.request("access.request", { capabilities: ["workspace.read"] })
  await admin.request("access.decide", { id: first.id, allow: true })
  for (let attempt = 0; !revisions.some((entry) => entry.grants === 1) && attempt < 30; attempt++) await delay(10)
  const firstGrantRev = revisions.findLast((entry) => entry.grants === 1)?.grantRevision
  assert.equal(typeof firstGrantRev, "number")
  const second = await site.request("access.request", { capabilities: ["workspace.read", "page.read"] })
  await admin.request("access.decide", { id: second.id, allow: true })
  for (
    let attempt = 0;
    !revisions.some((entry) => entry.grants === 1 && (entry.grantRevision ?? 0) > firstGrantRev!) && attempt < 30;
    attempt++
  )
    await delay(10)
  const secondGrantRev = revisions.findLast((entry) => entry.grants === 1)?.grantRevision
  assert(typeof secondGrantRev === "number" && secondGrantRev > firstGrantRev!)
})

test("auto-reconnect resets consecutive failure attempts after each successful connection", async (t) => {
  const { broker } = fixture(t)
  const ports: Array<ReturnType<typeof pair>> = []
  const sdk = createClient({
    connect: () => {
      const next = pair()
      ports.push(next)
      broker.attach(next.server, ui, false)
      return next.client
    },
    reconnect: true,
  })
  t.after(() => sdk.close())
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    originalSetTimeout(fn, Math.min(ms ?? 0, 5), ...args)) as typeof setTimeout
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
  })
  const stop = sdk.subscribe("workspace", () => {})
  t.after(stop)
  for (let cycle = 1; cycle <= 7; cycle++) {
    for (let attempt = 0; (ports.length < cycle || sdk.getState() !== "connected") && attempt < 50; attempt++) await delay(5)
    assert.equal(sdk.getState(), "connected")
    assert.equal(ports.length, cycle)
    ports[cycle - 1].server.disconnect()
  }
  for (let attempt = 0; (ports.length < 8 || sdk.getState() !== "connected") && attempt < 50; attempt++) await delay(5)
  assert.equal(sdk.getState(), "connected")
  assert.equal(ports.length, 8)
})

test("tool JSON schemas encode runtime constraints for scroll, confirm, patterns and safe integers", () => {
  const tools = new Map(createMcpBrowserAgentTools().map((tool) => [tool.name, tool.inputSchema]))
  assert.deepEqual(tools.get("browser_page_scroll")?.not, {
    properties: { deltaX: { const: 0 }, deltaY: { const: 0 } },
    required: ["deltaX", "deltaY"],
  })
  assert.equal(tools.get("browser_page_navigate")?.properties.confirm.const, true)
  assert.equal(typeof tools.get("browser_page_navigate")?.properties.url.pattern, "string")
  assert.equal(typeof tools.get("browser_page_keypress")?.properties.key.pattern, "string")
  const replace = tools.get("browser_editor_content_replace")
  assert.equal(replace?.properties.confirm.const, true)
  assert.equal(replace?.properties.expectedRevision.pattern, "^[a-f0-9]{64}$")
  assert.equal(replace?.properties.expectedSelectionFingerprint.pattern, "^[a-f0-9]{64}$")
  const contentProps = (replace?.properties.content as { properties: Record<string, Record<string, unknown>> }).properties
  assert.equal(contentProps.value.pattern, "^[^\\u0000]*$")
  const refProps = (replace?.properties.reference as { properties: Record<string, Record<string, unknown>> }).properties
  assert.equal(refProps.adapterVersion.maximum, Number.MAX_SAFE_INTEGER)
  assert.equal(refProps.tabId.maximum, Number.MAX_SAFE_INTEGER)
  assert.equal(refProps.origin.maxLength, 256)
  const editorTools = [
    "browser_editor_state_read",
    "browser_editor_selection_read",
    "browser_editor_content_read",
    "browser_editor_content_insert",
    "browser_editor_content_replace",
  ] as const
  const originSamples = [
    ["https://example.com", true],
    ["http://[::1]:8080", true],
    ["http://[::]:8080", true],
    ["http://[2001:db8::1]:8080", true],
    ["http://[1:2:3:4:5:6:7:8]", true],
    ["http://127.0.0.1:3000", true],
    ["http://localhost:3000", true],
    ["https://example.com:8443", true],
    ["https://example.com:65535", true],
    ["HTTPS://example.com", false],
    ["https://EXAMPLE.com", false],
    ["https://example.com:443", false],
    ["http://example.com:80", false],
    ["https://example.com:0", false],
    ["https://example.com:08443", false],
    ["https://example.com:65536", false],
    ["https://example.com.", false],
    ["http://127.1", false],
    ["http://[0:0:0:0:0:0:0:1]", false],
    ["http://[0:0:1:2:3:4:5:6]", false],
    ["http://[0:0:1:2:3:4::]", false],
    ["http://[1:2:3:4:5:6:7::]", false],
    ["http://[::01]", false],
    ["http://[1]", false],
    ["https://example.com/", false],
  ] as const
  for (const toolName of editorTools) {
    const toolRef = (tools.get(toolName)?.properties.reference as { properties: Record<string, Record<string, unknown>> })
      .properties
    const originPattern = new RegExp(String(toolRef.origin.pattern))
    for (const [sample, expected] of originSamples) {
      assert.equal(originPattern.test(sample), expected, `${toolName} origin schema mismatch for ${sample}`)
      assert.equal(editorOrigin(sample), expected, `editorOrigin mismatch for ${sample}`)
      assert.equal(originPattern.test(sample), editorOrigin(sample), `${toolName} schema vs runtime drift for ${sample}`)
    }
  }
})

test("page privacy policy unifies sensitive selection suppression, screenshot suppression and extensible high-impact classification", () => {
  function fakeElement(
    tagName: string,
    opts: {
      attrs?: Record<string, string>
      textContent?: string
      type?: string
      name?: string
      id?: string
      autocomplete?: string
      parents?: PageElementLike[]
    } = {},
  ): PageElementLike {
    const attrs = opts.attrs ?? {}
    const matches = (el: PageElementLike, selector: string) => {
      if (selector === "form") return el.tagName.toLowerCase() === "form"
      if (selector === "[data-browser-client-sensitive]") return el.hasAttribute("data-browser-client-sensitive")
      if (selector.includes("input")) {
        const tag = el.tagName.toLowerCase()
        return (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          el.getAttribute("role") === "textbox" ||
          el.getAttribute("contenteditable") === "true"
        )
      }
      return false
    }
    const self: PageElementLike = {
      tagName,
      textContent: opts.textContent ?? "",
      type: opts.type,
      name: opts.name,
      id: opts.id,
      autocomplete: opts.autocomplete,
      hasAttribute: (name) => Object.hasOwn(attrs, name),
      getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
      closest(selector) {
        for (const candidate of [self, ...(opts.parents ?? [])]) {
          if (matches(candidate, selector)) return candidate
        }
        return null
      },
    }
    return self
  }

  const policy = createPagePrivacyPolicy({
    isSensitiveElement: (el) => el.getAttribute("data-custom-secret") === "yes",
    extraHighImpactPattern: /发布|删除/,
    isHighImpactElement: (el) => el.getAttribute("data-danger-action") === "true",
  })

  const passwordInput = fakeElement("input", { type: "password" })
  const otpInput = fakeElement("input", { type: "text", autocomplete: "one-time-code" })
  const sensitiveBox = fakeElement("div", { attrs: { "data-browser-client-sensitive": "" } })
  const insideSensitiveBox = fakeElement("span", { parents: [sensitiveBox] })
  const customSecret = fakeElement("div", { attrs: { "data-custom-secret": "yes" } })
  const normalParagraph = fakeElement("p", { textContent: "Public summary" })

  assert.equal(policy.isSensitiveElement(passwordInput), true)
  assert.equal(policy.isSensitiveElement(otpInput), true)
  assert.equal(policy.isSensitiveElement(insideSensitiveBox), true)
  assert.equal(policy.isSensitiveElement(customSecret), true)
  assert.equal(policy.isSensitiveElement(normalParagraph), false)

  const docWith = (activeElement: PageElementLike | null, elements: PageElementLike[]): PageDocumentLike => ({
    activeElement,
    querySelector: (selector) =>
      elements.find((el) => el.closest(selector) !== null || el.tagName.toLowerCase() === selector) ?? null,
    querySelectorAll: (selector) =>
      elements.filter((el) => el.closest(selector) !== null || el.tagName.toLowerCase() === selector),
  })

  assert.equal(policy.hasSensitiveContent(docWith(null, [normalParagraph])), false)
  assert.equal(policy.hasSensitiveContent(docWith(null, [normalParagraph, otpInput])), true)
  assert.equal(policy.hasSensitiveContent(docWith(null, [fakeElement("iframe")])), true)
  assert.equal(policy.hasSensitiveContent(docWith(null, [sensitiveBox])), true)

  // Selection inside sensitive activeElement or anchorNode is suppressed.
  assert.equal(
    policy.readSafeSelection(docWith(passwordInput, [passwordInput]), {
      anchorNode: { nodeType: 3, parentElement: normalParagraph },
      focusNode: { nodeType: 3, parentElement: normalParagraph },
      toString: () => "secret-token",
    }),
    "",
  )
  assert.equal(
    policy.readSafeSelection(docWith(null, [insideSensitiveBox]), {
      anchorNode: { nodeType: 3, parentElement: insideSensitiveBox },
      focusNode: { nodeType: 3, parentElement: insideSensitiveBox },
      toString: () => "secret-in-box",
    }),
    "",
  )
  assert.equal(
    policy.readSafeSelection(docWith(null, [normalParagraph]), {
      anchorNode: { nodeType: 3, parentElement: normalParagraph },
      focusNode: { nodeType: 3, parentElement: normalParagraph },
      toString: () => "Public summary",
    }),
    "Public summary",
  )

  // High-impact controls cover native, marked, localized pattern, and custom hooks.
  assert.equal(policy.requiresConfirmation(fakeElement("button", { textContent: "Publish" })), true)
  assert.equal(policy.requiresConfirmation(fakeElement("button", { textContent: "确认发布" })), true)
  assert.equal(policy.requiresConfirmation(fakeElement("div", { attrs: { "data-danger-action": "true" } })), true)
  assert.equal(policy.requiresConfirmation(fakeElement("button", { textContent: "Expand details" })), false)
})

test("pending editor write approval includes both bounded preview and full text for trusted UI review", () => {
  const longText = "a".repeat(320)
  const decoded = decodeResult("editor.write.pending", {
    writes: [
      {
        id: "approval-1",
        reference: {
          adapterId: "plain-text-fixture",
          adapterVersion: 1,
          tabId: 7,
          documentId: "document-one",
          origin,
          instanceId: "instance-one",
        },
        action: "insert",
        preview: longText.slice(0, editorLimits.previewChars),
        fullText: longText,
        length: longText.length,
        start: 0,
        end: 0,
        expiresAt: Date.now() + 10_000,
      },
    ],
  }) as { writes: Array<{ preview: string; fullText?: string; length: number }> }
  assert.equal(decoded.writes[0].preview.length, editorLimits.previewChars)
  assert.equal(decoded.writes[0].fullText, longText)
  assert.equal(decoded.writes[0].length, 320)
  assert.throws(
    () =>
      decodeResult("editor.write.pending", {
        writes: [
          {
            id: "approval-2",
            reference: {
              adapterId: "plain-text-fixture",
              adapterVersion: 1,
              tabId: 7,
              documentId: "document-one",
              origin,
              instanceId: "instance-one",
            },
            action: "insert",
            preview: "mismatch",
            fullText: longText,
            length: longText.length,
            start: 0,
            end: 0,
            expiresAt: Date.now() + 10_000,
          },
        ],
      }),
    { code: "PROTOCOL" },
  )
})

test("Phase 1 tool adapters and Chrome decoders enforce snapshot, ref targeting, and wait boundaries", async () => {
  const request: Parameters<typeof invokeBrowserAgentTool>[0] = async (method, params) => ({ method, params })
  const envelope = { v: 1, kind: "request", id: "id", deadline: Date.now() + 1_000 }
  const target = { snapshotId: "snap_0001", ref: "e12" }

  const valid = [
    { tool: "browser_page_observe", method: "page.observe", input: { includeSnapshot: true, maxElements: 40 } },
    { tool: "browser_page_observe", method: "page.observe", input: { includeScreenshot: false, includeSnapshot: true } },
    { tool: "browser_page_click", method: "page.click", input: { target } },
    { tool: "browser_page_click", method: "page.click", input: { target, confirm: true } },
    { tool: "browser_page_type", method: "page.type", input: { text: "hello", target, replace: true, confirm: true } },
    {
      tool: "browser_page_wait",
      method: "page.wait",
      input: { kind: "text", text: "Saved", present: true, timeoutMs: 2_000 },
    },
    {
      tool: "browser_page_wait",
      method: "page.wait",
      input: { kind: "ref", snapshotId: "snap_0001", ref: "e3", state: "detached", timeoutMs: 100 },
    },
    {
      tool: "browser_page_wait",
      method: "page.wait",
      input: { kind: "ref", snapshotId: "snap_0001", ref: "e3", state: "enabled" },
    },
  ] as const

  for (const { tool, method, input } of valid) {
    assert.deepEqual(await invokeBrowserAgentTool(request, tool, input), { method, params: input })
    assert.equal(decodeIncoming({ ...envelope, method, params: input }).kind, "request")
    if (method === "page.click" || method === "page.type") {
      const action = { action: method.slice("page.".length), ...input }
      assert.deepEqual(decodeAction(action), action)
    }
  }

  let calls = 0
  const neverRequest = async () => {
    calls++
  }
  const invalid = [
    {
      tool: "browser_page_observe",
      method: "page.observe",
      inputs: [{ maxElements: 0 }, { maxElements: 121 }, { maxElements: 1.5 }, { includeSnapshot: "yes" }],
    },
    {
      tool: "browser_page_click",
      method: "page.click",
      inputs: [
        {},
        { x: 10 },
        { x: 10, y: 20, target },
        { target: { snapshotId: "snap_0001", ref: "e0" } },
        { target: { snapshotId: "snap_0001", ref: "button1" } },
        { target: { snapshotId: "short", ref: "e1" } },
        { target: { snapshotId: "bad id 123", ref: "e1" } },
      ],
    },
    {
      tool: "browser_page_type",
      method: "page.type",
      inputs: [
        { text: "hello", target: { snapshotId: "snap_0001", ref: "e0" } },
        { text: "hello", target, confirm: "true" },
      ],
    },
    {
      tool: "browser_page_wait",
      method: "page.wait",
      inputs: [
        {},
        { kind: "text", text: "   " },
        { kind: "text", text: "a\u0000b" },
        { kind: "text", text: "x".repeat(201) },
        { kind: "text", text: "ok", timeoutMs: 99 },
        { kind: "text", text: "ok", timeoutMs: 5_001 },
        { kind: "ref", snapshotId: "snap_0001", ref: "e1", state: "visible" },
        { kind: "ref", snapshotId: "snap_0001", ref: "bad", state: "detached" },
        { kind: "unknown" },
      ],
    },
  ] as const

  for (const { tool, method, inputs } of invalid) {
    for (const input of inputs) {
      await assert.rejects(invokeBrowserAgentTool(neverRequest, tool, input as Record<string, unknown>), {
        code: "INVALID_INPUT",
      })
      assert.throws(() => decodeIncoming({ ...envelope, method, params: input }), { code: "PROTOCOL" })
      if (method === "page.click" || method === "page.type")
        assert.throws(() => decodeAction({ action: method.slice("page.".length), ...input }), { code: "PROTOCOL" })
    }
  }
  assert.equal(calls, 0)
})

test("page privacy policy collects bounded interactive snapshots and suppresses sensitive elements and text", () => {
  type FakeNode = PageElementLike & {
    parentElement: FakeNode | null
    children: FakeNode[]
    querySelector(selector: string): FakeNode | null
    querySelectorAll(selector: string): FakeNode[]
  }
  type FakeNodeOptions = {
    attrs?: Record<string, string>
    type?: string
    name?: string
    id?: string
    autocomplete?: string
    textContent?: string
    value?: string
    disabled?: boolean
    checked?: boolean
    rect?: { left: number; top: number; width: number; height: number }
    children?: FakeNode[]
    shadowChildren?: FakeNode[]
  }
  const matchesFake = (node: PageElementLike, selector: string): boolean => {
    const tag = node.tagName.toLowerCase()
    return selector.split(",").some((raw) => {
      const part = raw.trim()
      if (part === "*") return true
      if (part === tag) return true
      if (part.startsWith("input") && tag === "input") return true
      if (part === "[data-browser-client-sensitive]" && node.hasAttribute("data-browser-client-sensitive")) return true
      if (part === "[data-browser-client-high-impact]" && node.hasAttribute("data-browser-client-high-impact")) return true
      return false
    })
  }
  const makeNode = (tagName: string, opts: FakeNodeOptions = {}): FakeNode => {
    const attrs = { ...(opts.attrs ?? {}) }
    if (opts.type !== undefined) attrs.type = opts.type
    if (opts.id !== undefined) attrs.id = opts.id
    if (opts.name !== undefined) attrs.name = opts.name
    if (opts.autocomplete !== undefined) attrs.autocomplete = opts.autocomplete
    const children = opts.children ?? []
    const self: FakeNode = {
      tagName,
      type: opts.type,
      name: opts.name,
      id: opts.id,
      autocomplete: opts.autocomplete,
      textContent: opts.textContent ?? "",
      value: opts.value,
      disabled: opts.disabled,
      checked: opts.checked,
      parentElement: null,
      children,
      hasAttribute: (n) => Object.hasOwn(attrs, n),
      getAttribute: (n) => (Object.hasOwn(attrs, n) ? attrs[n] : null),
      getBoundingClientRect: () => opts.rect ?? { left: 10, top: 20, width: 120, height: 32 },
      closest(selector) {
        let current: FakeNode | null = self
        while (current) {
          if (matchesFake(current, selector)) return current
          current = current.parentElement
        }
        return null
      },
      querySelectorAll(selector: string) {
        const out: FakeNode[] = []
        const walk = (nodes: FakeNode[]) => {
          for (const node of nodes) {
            if (matchesFake(node, selector)) out.push(node)
            if (node.children.length) walk(node.children)
          }
        }
        walk(children)
        return out
      },
      querySelector(selector: string) {
        return self.querySelectorAll(selector)[0] ?? null
      },
    }
    for (const child of children) {
      child.parentElement = self
    }
    if (opts.shadowChildren) {
      const shadowRoot = {
        host: self,
        querySelector: (sel: string) => opts.shadowChildren!.find((n) => matchesFake(n, sel)) ?? null,
        querySelectorAll: (sel: string) => opts.shadowChildren!.filter((n) => matchesFake(n, sel)),
      }
      ;(self as FakeNode & { shadowRoot?: typeof shadowRoot }).shadowRoot = shadowRoot
    }
    return self
  }

  const publicBtn = makeNode("button", { textContent: "Continue" })
  const publishBtn = makeNode("button", { textContent: "Publish now" })
  const textInput = makeNode("input", {
    type: "text",
    attrs: { "aria-label": "Search query" },
    value: "private-draft-value",
  })
  const passwordInput = makeNode("input", { type: "password", attrs: { "aria-label": "Password" }, value: "s3cr3t" })
  const shadowSecret = makeNode("input", { type: "text", autocomplete: "one-time-code" })
  const shadowHost = makeNode("div", { shadowChildren: [shadowSecret] })
  const hiddenBtn = makeNode("button", { textContent: "Hidden", rect: { left: 0, top: 0, width: 0, height: 0 } })
  const disabledCheck = makeNode("input", { type: "checkbox", attrs: { "aria-label": "Agree" }, disabled: true, checked: true })
  const sensitiveSpan = makeNode("span", {
    attrs: { "data-browser-client-sensitive": "" },
    textContent: "TOP-SECRET-TOKEN",
  })
  const containerWithSecret = makeNode("div", {
    textContent: "Public prefix TOP-SECRET-TOKEN",
    children: [sensitiveSpan],
  })
  const publicParagraph = makeNode("p", { textContent: "Workflow completed cleanly" })
  const body = makeNode("body", {
    children: [
      publicBtn,
      publishBtn,
      textInput,
      passwordInput,
      shadowHost,
      hiddenBtn,
      disabledCheck,
      containerWithSecret,
      publicParagraph,
    ],
  })
  const doc: PageDocumentLike = {
    activeElement: textInput,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  }

  const policy = createPagePrivacyPolicy()
  const { snapshot, refs } = policy.collectInteractiveSnapshot(doc, {
    snapshotId: "snap_0001",
    maxElements: 10,
    viewport: { width: 1280, height: 720 },
  })
  assert.equal(snapshot.snapshotId, "snap_0001")
  assert.equal(snapshot.truncated, false)
  assert.equal(snapshot.suppressedCount, 2) // passwordInput + shadowSecret
  assert.deepEqual(
    snapshot.elements.map((item) => ({
      ref: item.ref,
      role: item.role,
      name: item.name,
      focused: item.focused,
      disabled: item.disabled,
      checked: item.checked,
      requiresConfirmation: item.requiresConfirmation,
    })),
    [
      {
        ref: "e1",
        role: "button",
        name: "Continue",
        focused: undefined,
        disabled: undefined,
        checked: undefined,
        requiresConfirmation: undefined,
      },
      {
        ref: "e2",
        role: "button",
        name: "Publish now",
        focused: undefined,
        disabled: undefined,
        checked: undefined,
        requiresConfirmation: true,
      },
      {
        ref: "e3",
        role: "textbox",
        name: "Search query",
        focused: true,
        disabled: undefined,
        checked: undefined,
        requiresConfirmation: undefined,
      },
      {
        ref: "e4",
        role: "checkbox",
        name: "Agree",
        focused: undefined,
        disabled: true,
        checked: true,
        requiresConfirmation: undefined,
      },
    ],
  )
  // Input value must never leak into accessible name.
  assert.equal(snapshot.elements[2].name.includes("private-draft-value"), false)
  assert.equal(refs.get("e1"), publicBtn)
  assert.equal(refs.get("e3"), textInput)

  // maxElements truncation is deterministic.
  const bounded = policy.collectInteractiveSnapshot(doc, { snapshotId: "snap_0002", maxElements: 2 })
  assert.equal(bounded.snapshot.elements.length, 2)
  assert.equal(bounded.snapshot.truncated, true)

  // Visible text matching works on public nodes and refuses sensitive nodes/subtrees.
  assert.equal(policy.hasVisibleNonSensitiveText(doc, "Workflow completed"), true)
  assert.equal(policy.hasVisibleNonSensitiveText(doc, "TOP-SECRET-TOKEN"), false)

  // Sensitive document fails closed for both snapshot and text wait.
  const sensitiveDocPolicy = createPagePrivacyPolicy({ isSensitiveDocument: () => true })
  const closedSnap = sensitiveDocPolicy.collectInteractiveSnapshot(doc, { snapshotId: "snap_closed" })
  assert.equal(closedSnap.snapshot.elements.length, 0)
  assert.equal(closedSnap.refs.size, 0)
  assert.equal(sensitiveDocPolicy.hasVisibleNonSensitiveText(doc, "Workflow completed"), false)
})

test("Phase 2 tool adapters and Chrome decoders enforce multi-tab and dynamic origin boundaries", async () => {
  const request: Parameters<typeof invokeBrowserAgentTool>[0] = async (method, params) => ({ method, params })
  const envelope = { v: 1, kind: "request", id: "id", deadline: Date.now() + 1_000 }

  assert.deepEqual(await invokeBrowserAgentTool(request, "browser_tabs_list", {}), { method: "tabs.list", params: {} })
  assert.deepEqual(await invokeBrowserAgentTool(request, "browser_tabs_focus", { tabId: 42 }), {
    method: "tabs.focus",
    params: { tabId: 42 },
  })
  assert.deepEqual(
    await invokeBrowserAgentTool(request, "browser_tabs_open", {
      url: "https://example.test/docs",
      active: false,
      confirm: true,
    }),
    { method: "tabs.open", params: { url: "https://example.test/docs", active: false, confirm: true } },
  )
  assert.equal(decodeIncoming({ ...envelope, method: "tabs.list", params: {} }).kind, "request")
  assert.equal(decodeIncoming({ ...envelope, method: "tabs.focus", params: { tabId: 42 } }).kind, "request")
  assert.equal(
    decodeIncoming({ ...envelope, method: "tabs.open", params: { url: "https://example.test/docs", confirm: true } }).kind,
    "request",
  )
  assert.equal(decodeIncoming({ ...envelope, method: "sites.list", params: {} }).kind, "request")
  assert.equal(
    decodeIncoming({ ...envelope, method: "sites.allow", params: { origin: "https://example.test" } }).kind,
    "request",
  )
  assert.equal(
    decodeIncoming({ ...envelope, method: "sites.revoke", params: { origin: "http://127.0.0.1:4173" } }).kind,
    "request",
  )

  assert.equal(isBrowserDynamicOrigin("https://example.test"), true)
  assert.equal(isBrowserDynamicOrigin("https://app.example.test:8443"), true)
  assert.equal(isBrowserDynamicOrigin("http://127.0.0.1:4173"), true)
  assert.equal(isBrowserDynamicOrigin("http://localhost:8080"), true)
  assert.equal(browserOriginMatchPattern("https://app.example.test:8443"), "https://app.example.test/*")
  for (const badOrigin of [
    "http://example.test",
    "https://example.test/path",
    "https://user@example.test",
    "javascript:alert(1)",
    "chrome://extensions",
  ]) {
    assert.equal(isBrowserDynamicOrigin(badOrigin), false)
    assert.throws(() => decodeIncoming({ ...envelope, method: "sites.allow", params: { origin: badOrigin } }), {
      code: "PROTOCOL",
    })
  }

  let calls = 0
  const neverRequest = async () => {
    calls++
  }
  await assert.rejects(invokeBrowserAgentTool(neverRequest, "browser_tabs_list", { tabId: 1 }), { code: "INVALID_INPUT" })
  await assert.rejects(invokeBrowserAgentTool(neverRequest, "browser_tabs_focus", { tabId: -1 }), { code: "INVALID_INPUT" })
  await assert.rejects(invokeBrowserAgentTool(neverRequest, "browser_tabs_focus", { tabId: 1.5 }), { code: "INVALID_INPUT" })
  await assert.rejects(invokeBrowserAgentTool(neverRequest, "browser_tabs_open", { url: "https://example.test/" }), {
    code: "INVALID_INPUT",
    message: "Opening a tab requires confirm=true",
  })
  await assert.rejects(
    invokeBrowserAgentTool(neverRequest, "browser_tabs_open", { url: "javascript:alert(1)", confirm: true }),
    { code: "INVALID_INPUT" },
  )
  assert.throws(() => decodeIncoming({ ...envelope, method: "tabs.focus", params: { tabId: -1 } }), { code: "PROTOCOL" })
  assert.throws(
    () => decodeIncoming({ ...envelope, method: "tabs.open", params: { url: "file:///etc/passwd", confirm: true } }),
    { code: "PROTOCOL" },
  )
  assert.equal(calls, 0)
})

test("Phase 3 Native Messaging framing, stream Port, and MCP JSON-RPC server enforce strict bounds", async (t) => {
  // 1. Native host name validation and transport guard.
  assert.equal(isBrowserNativeHostName("com.example.browser_agent"), true)
  assert.equal(isBrowserNativeHostName("Invalid-Host!"), false)
  assert.equal(isBrowserNativeHostName("..leading"), false)
  assert.throws(() => nativeMessagingTransport("Bad Host"), { code: "CONFIGURATION" })

  // 2. Native Messaging 4-byte LE framing across fragmented and concatenated UTF-8 chunks.
  const first = { v: 1, kind: "result", id: "m1", value: { title: "你好世界 🚀" } }
  const second = { v: 1, kind: "result", id: "m2", value: { ok: true } }
  const frameA = encodeNativeMessageFrame(first)
  const frameB = encodeNativeMessageFrame(second)
  const combined = new Uint8Array(frameA.byteLength + frameB.byteLength)
  combined.set(frameA, 0)
  combined.set(frameB, frameA.byteLength)

  const decoded: unknown[] = []
  const errors: BridgeError[] = []
  const decoder = createNativeMessageDecoder((msg) => decoded.push(msg), { onError: (err) => errors.push(err) })
  // Feed byte-by-byte to exercise partial header and payload reassembly.
  for (let i = 0; i < combined.byteLength; i++) decoder.push(combined.subarray(i, i + 1))
  assert.deepEqual(decoded, [first, second])
  assert.equal(errors.length, 0)

  // Oversize and zero-length frames fail closed.
  const badLen = new Uint8Array(4)
  new DataView(badLen.buffer).setUint32(0, 0, true)
  decoder.push(badLen)
  assert.equal(errors.at(-1)?.code, "PAYLOAD_TOO_LARGE")

  const oversizeDecoderErrors: BridgeError[] = []
  const oversizeDecoder = createNativeMessageDecoder(() => {}, {
    maxBytes: 64,
    onError: (err) => oversizeDecoderErrors.push(err),
  })
  const overHeader = new Uint8Array(4)
  new DataView(overHeader.buffer).setUint32(0, 65, true)
  oversizeDecoder.push(overHeader)
  assert.equal(oversizeDecoderErrors[0]?.code, "PAYLOAD_TOO_LARGE")
  assert.throws(() => encodeNativeMessageFrame({ text: "x".repeat(200) }, 64), { code: "PAYLOAD_TOO_LARGE" })

  // 3. Stream-backed Native Host Port <-> broker.attachNative <-> MCP JSON-RPC 2.0 server round-trip.
  const broker = createBroker({
    instance: extensionId,
    policy: { extensionId, origins: [origin], incognito: false },
    nativeCapabilities: ["workspace.read", "tabs.read"],
    loadGrants: async () => undefined,
    saveGrants: async () => undefined,
    workspace: async () => "Native Host Workspace",
    setWorkspace: async () => undefined,
    activeTab: async () => 7,
    authorizeOrigin: async (target) => target === origin,
    preparePage: async () => "document-one",
    listTabs: async () => [{ tabId: 7, url: `${origin}/workspace`, title: "Home", active: true }],
  })
  t.after(() => broker.close())

  const brokerRx = new Set<(chunk: Uint8Array) => void>()
  const hostRx = new Set<(chunk: Uint8Array) => void>()
  const brokerClose = new Set<() => void>()
  const hostClose = new Set<() => void>()
  const brokerPort = createNativeHostPort({
    write: (frame) => {
      queueMicrotask(() => {
        for (const fn of hostRx) fn(frame)
      })
    },
    onData: (fn) => {
      brokerRx.add(fn)
      return () => brokerRx.delete(fn)
    },
    onClose: (fn) => {
      brokerClose.add(fn)
      return () => brokerClose.delete(fn)
    },
    close: () => {
      queueMicrotask(() => {
        for (const fn of hostClose) fn()
      })
    },
  })
  const hostPort = createNativeHostPort({
    write: (frame) => {
      queueMicrotask(() => {
        for (const fn of brokerRx) fn(frame)
      })
    },
    onData: (fn) => {
      hostRx.add(fn)
      return () => hostRx.delete(fn)
    },
    onClose: (fn) => {
      hostClose.add(fn)
      return () => hostClose.delete(fn)
    },
    close: () => {
      queueMicrotask(() => {
        for (const fn of brokerClose) fn()
      })
    },
  })
  broker.attachNative(brokerPort, "com.example.local_mcp")
  const hostClient = createClient({ connect: () => hostPort, timeoutMs: 1_000 })
  t.after(() => hostClient.close())

  const mcpServer = createMcpBrowserAgentServer((method, params, opts) => hostClient.request(method, params as never, opts), {
    name: "test-mcp-bridge",
    version: "1.0.0",
  })

  const initResp = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" })
  assert.equal((initResp?.result?.serverInfo as { name: string }).name, "test-mcp-bridge")
  assert.equal(await mcpServer.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null)
  assert.deepEqual(await mcpServer.handleMessage({ jsonrpc: "2.0", id: "p1", method: "ping" }), {
    jsonrpc: "2.0",
    id: "p1",
    result: {},
  })

  const listResp = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" })
  assert.equal((listResp?.result?.tools as unknown[]).length, 18)

  const wsResp = await mcpServer.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "browser_workspace_get", arguments: {} },
  })
  assert.equal(wsResp?.result?.isError, false)
  assert.deepEqual(JSON.parse((wsResp?.result?.content as Array<{ text: string }>)[0].text), {
    name: "Native Host Workspace",
  })

  const tabsResp = await mcpServer.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "browser_tabs_list", arguments: {} },
  })
  assert.equal(tabsResp?.result?.isError, false)
  assert.deepEqual(JSON.parse((tabsResp?.result?.content as Array<{ text: string }>)[0].text), {
    tabs: [{ tabId: 7, origin, title: "Home", active: true }],
    truncated: false,
  })

  const badInputResp = await mcpServer.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "browser_tabs_open", arguments: { url: "https://example.test/" } },
  })
  assert.equal(badInputResp?.result?.isError, true)
  assert.equal(JSON.parse((badInputResp?.result?.content as Array<{ text: string }>)[0].text).code, "INVALID_INPUT")

  const unknownMethod = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 6, method: "resources/list" })
  assert.equal(unknownMethod?.error?.code, -32601)
  assert.equal(unknownMethod?.error?.message, "Method not found")
  const invalidReq = await mcpServer.handleMessage("not-an-object")
  assert.equal(invalidReq?.error?.code, -32600)

  // Oversized, deep, batch, and long-method messages fail closed without echoing raw input.
  const longMethod = "x".repeat(200_000)
  const longMethodResp = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 7, method: longMethod })
  assert.equal(longMethodResp?.error?.code, -32600)
  assert((longMethodResp?.error?.message.length ?? 0) < 128)

  const overLimitMethodResp = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 8, method: "m".repeat(65) })
  assert.equal(overLimitMethodResp?.error?.code, -32600)
  assert.equal(overLimitMethodResp?.error?.message, "Invalid JSON-RPC request")

  let nested: Record<string, unknown> = { leaf: true }
  for (let depth = 0; depth < 14; depth++) nested = { nested }
  const deepResp = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 9, method: "ping", params: nested })
  assert.equal(deepResp?.error?.code, -32600)

  const manyNodes = Array.from({ length: 4_100 }, () => 1)
  const nodesResp = await mcpServer.handleMessage({ jsonrpc: "2.0", id: 10, method: "ping", params: { items: manyNodes } })
  assert.equal(nodesResp?.error?.code, -32600)

  const batchResp = await mcpServer.handleMessage([{ jsonrpc: "2.0", id: 11, method: "ping" }])
  assert.equal(batchResp?.error?.code, -32600)
  assert.match(batchResp?.error?.message ?? "", /batch/i)

  const longToolResp = await mcpServer.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "t".repeat(65), arguments: {} },
  })
  assert.equal(longToolResp?.error?.code, -32602)
  assert.equal(longToolResp?.error?.message, "Invalid tool name")

  const hugeResultServer = createMcpBrowserAgentServer(async () => ({ blob: "a".repeat(200_000) }))
  const hugeResultResp = await hugeResultServer.handleMessage({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: { name: "browser_workspace_get", arguments: {} },
  })
  assert.equal(hugeResultResp?.result?.isError, true)
  assert.equal(JSON.parse((hugeResultResp?.result?.content as Array<{ text: string }>)[0].text).code, "PAYLOAD_TOO_LARGE")
})

test("collectInteractiveSnapshot omits controls and labels tainted by sensitive descendants across DOM and Shadow DOM", () => {
  type FakeEl = PageElementLike & {
    parentElement: FakeEl | null
    children: FakeEl[]
    querySelector(selector: string): FakeEl | null
    querySelectorAll(selector: string): FakeEl[]
  }
  const matches = (node: PageElementLike, selector: string): boolean => {
    const tag = node.tagName.toLowerCase()
    return selector.split(",").some((raw) => {
      const part = raw.trim()
      if (part === "*") return true
      if (part === tag) return true
      if (part.startsWith("input") && tag === "input") return true
      if (part === "[data-browser-client-sensitive]" && node.hasAttribute("data-browser-client-sensitive")) return true
      const labelFor = /^label\[for="([^"]+)"\]$/.exec(part)
      if (labelFor && tag === "label" && node.getAttribute("for") === labelFor[1]) return true
      return false
    })
  }
  const makeEl = (
    tagName: string,
    opts: {
      attrs?: Record<string, string>
      id?: string
      type?: string
      textContent?: string
      children?: FakeEl[]
      shadowChildren?: FakeEl[]
    } = {},
  ): FakeEl => {
    const attrs = { ...(opts.attrs ?? {}) }
    if (opts.id !== undefined) attrs.id = opts.id
    if (opts.type !== undefined) attrs.type = opts.type
    const children = opts.children ?? []
    const self: FakeEl = {
      tagName,
      id: opts.id,
      type: opts.type,
      textContent: opts.textContent ?? "",
      parentElement: null,
      children,
      hasAttribute: (n) => Object.hasOwn(attrs, n),
      getAttribute: (n) => (Object.hasOwn(attrs, n) ? attrs[n] : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
      closest(selector) {
        let current: FakeEl | null = self
        while (current) {
          if (matches(current, selector)) return current
          current = current.parentElement
        }
        return null
      },
      querySelectorAll(selector: string) {
        const out: FakeEl[] = []
        const walk = (nodes: FakeEl[]) => {
          for (const node of nodes) {
            if (matches(node, selector)) out.push(node)
            if (node.children.length) walk(node.children)
          }
        }
        walk(children)
        return out
      },
      querySelector(selector: string) {
        return self.querySelectorAll(selector)[0] ?? null
      },
    }
    for (const child of children) child.parentElement = self
    if (opts.shadowChildren) {
      ;(self as FakeEl & { shadowRoot?: unknown }).shadowRoot = {
        host: self,
        querySelector: (sel: string) => opts.shadowChildren!.find((n) => matches(n, sel)) ?? null,
        querySelectorAll: (sel: string) => opts.shadowChildren!.filter((n) => matches(n, sel)),
      }
    }
    return self
  }

  const secretBtn = makeEl("button", {
    textContent: "SECRET-BTN",
    children: [makeEl("span", { attrs: { "data-browser-client-sensitive": "" }, textContent: "SECRET-BTN" })],
  })
  const shadowSecretBtn = makeEl("button", {
    textContent: "Public shell",
    shadowChildren: [makeEl("span", { attrs: { "data-browser-client-sensitive": "" }, textContent: "SHADOW-SECRET" })],
  })
  const taintedLabelFor = makeEl("label", {
    attrs: { for: "code-field" },
    textContent: "OTP SECRET-LABEL",
    children: [makeEl("span", { attrs: { "data-browser-client-sensitive": "" }, textContent: "SECRET-LABEL" })],
  })
  const labelledInput = makeEl("input", { id: "code-field", type: "text" })
  const taintedWrappingLabel = makeEl("label", {
    textContent: "Wrap SECRET-WRAP",
    children: [
      makeEl("span", { attrs: { "data-browser-client-sensitive": "" }, textContent: "SECRET-WRAP" }),
      makeEl("input", { id: "wrap-field", type: "text" }),
    ],
  })
  const taintedAriaSource = makeEl("div", {
    id: "aria-src",
    textContent: "Prefix SECRET-ARIA",
    children: [makeEl("span", { attrs: { "data-browser-client-sensitive": "" }, textContent: "SECRET-ARIA" })],
  })
  const ariaLabelledInput = makeEl("input", {
    id: "aria-field",
    type: "text",
    attrs: { "aria-labelledby": "aria-src" },
  })
  const safeBtn = makeEl("button", { textContent: "Safe continue" })
  const body = makeEl("body", {
    children: [
      secretBtn,
      shadowSecretBtn,
      taintedLabelFor,
      labelledInput,
      taintedWrappingLabel,
      taintedAriaSource,
      ariaLabelledInput,
      safeBtn,
    ],
  })
  const allById = new Map<string, FakeEl>([
    ["aria-src", taintedAriaSource],
    ["code-field", labelledInput],
  ])
  const doc: PageDocumentLike = {
    activeElement: null,
    getElementById: (id) => allById.get(id) ?? null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  }

  const policy = createPagePrivacyPolicy()
  const { snapshot, refs } = policy.collectInteractiveSnapshot(doc, { snapshotId: "snap_descendants" })
  assert.equal(snapshot.suppressedCount, 2) // secretBtn + shadowSecretBtn
  const names = snapshot.elements.map((item) => item.name)
  for (const leaked of ["SECRET-BTN", "SHADOW-SECRET", "SECRET-LABEL", "SECRET-WRAP", "SECRET-ARIA"]) {
    assert.equal(
      names.some((name) => name.includes(leaked)),
      false,
      `Snapshot leaked ${leaked}`,
    )
  }
  assert(snapshot.elements.some((item) => item.name === "Safe continue"))
  assert.equal(refs.size, snapshot.elements.length)
})

test("broker nativeHosts enforces exact hostId allowlist and per-host capability scoping", async (t) => {
  const broker = createBroker({
    instance: extensionId,
    policy: { extensionId, origins: [origin], incognito: false },
    nativeCapabilities: ["workspace.read", "tabs.read", "page.read"],
    nativeHosts: {
      "com.example.reader": ["workspace.read"],
      "com.example.tabs": ["tabs.read"],
    },
    loadGrants: async () => undefined,
    saveGrants: async () => undefined,
    workspace: async () => "Scoped",
    setWorkspace: async () => undefined,
    activeTab: async () => 7,
    authorizeOrigin: async (target) => target === origin,
    preparePage: async () => "document-one",
    listTabs: async () => [{ tabId: 7, url: `${origin}/`, title: "Home", active: true }],
  })
  t.after(() => broker.close())

  const makePair = () => {
    const messages = [new Set<(v: unknown) => void>(), new Set<(v: unknown) => void>()]
    const disconnects = [new Set<() => void>(), new Set<() => void>()]
    let closed = false
    const makePort = (index: number): Port => ({
      postMessage(value) {
        if (closed) throw new Error("closed")
        const wire = JSON.parse(JSON.stringify(value))
        queueMicrotask(() => {
          if (!closed) for (const fn of messages[1 - index]) fn(wire)
        })
      },
      disconnect() {
        if (!closed) {
          closed = true
          queueMicrotask(() => {
            for (const fn of disconnects[1 - index]) fn()
          })
        }
      },
      onMessage: {
        addListener: (fn) => messages[index].add(fn),
        removeListener: (fn) => messages[index].delete(fn),
      },
      onDisconnect: {
        addListener: (fn) => disconnects[index].add(fn),
        removeListener: (fn) => disconnects[index].delete(fn),
      },
    })
    return { server: makePort(1), client: makePort(0), isClosed: () => closed }
  }

  // Unlisted host is disconnected immediately even though nativeCapabilities is populated.
  const unlisted = makePair()
  broker.attachNative(unlisted.server, "com.example.unlisted")
  await delay(10)
  assert.equal(unlisted.isClosed(), true)

  // Reader host gets ONLY workspace.read (nativeCapabilities is overridden when nativeHosts is supplied).
  const readerPair = makePair()
  broker.attachNative(readerPair.server, "com.example.reader")
  const reader = createClient({ connect: () => readerPair.client, timeoutMs: 1_000 })
  t.after(() => reader.close())
  assert.deepEqual(await reader.request("workspace.get", {}), { name: "Scoped" })
  await assert.rejects(reader.request("tabs.list", {}), { code: "NOT_AUTHORIZED" })
  await assert.rejects(reader.request("page.read", {}), { code: "NOT_AUTHORIZED" })

  // Tabs host gets ONLY tabs.read.
  const tabsPair = makePair()
  broker.attachNative(tabsPair.server, "com.example.tabs")
  const tabsClient = createClient({ connect: () => tabsPair.client, timeoutMs: 1_000 })
  t.after(() => tabsClient.close())
  assert.equal((await tabsClient.request("tabs.list", {})).tabs.length, 1)
  await assert.rejects(tabsClient.request("workspace.get", {}), { code: "NOT_AUTHORIZED" })
})
