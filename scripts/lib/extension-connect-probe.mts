import ts from "typescript"

const PROBE_HELPER_BLOCK = `
type __BrowserClientConnectProbe = {
  mountId: string
  mountCount: number
  connectCount: number
  disconnectCount: number
  activeConnections: number
  initialHook?: unknown
}
type __BrowserClientProbePort = {
  postMessage(message: unknown): void
  disconnect(): void
  onMessage: { addListener(listener: (message: unknown) => void): void; removeListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void; removeListener(listener: () => void): void }
}
function __browserClientGetConnectProbe(): __BrowserClientConnectProbe {
  const scope = globalThis as typeof globalThis & { __browserClientConnectProbe?: __BrowserClientConnectProbe }
  return (scope.__browserClientConnectProbe ??= {
    mountId: crypto.randomUUID(),
    mountCount: 0,
    connectCount: 0,
    disconnectCount: 0,
    activeConnections: 0,
  })
}
function __browserClientRecordMount<T>(handle: T): T {
  const probe = __browserClientGetConnectProbe()
  probe.mountCount += 1
  probe.initialHook ??= handle
  return handle
}
function __browserClientWrapConnect<T extends __BrowserClientProbePort>(fn: () => T): () => __BrowserClientProbePort {
  return () => {
    const probe = __browserClientGetConnectProbe()
    const rawPort = fn()
    probe.connectCount += 1
    probe.activeConnections += 1
    let closed = false
    const markClosed = () => {
      if (closed) return
      closed = true
      probe.disconnectCount += 1
      probe.activeConnections -= 1
    }
    rawPort.onDisconnect.addListener(markClosed)
    return {
      onMessage: rawPort.onMessage,
      onDisconnect: rawPort.onDisconnect,
      postMessage: (message: unknown) => rawPort.postMessage(message),
      disconnect: () => {
        markClosed()
        rawPort.disconnect()
      },
    }
  }
}
`

function findMountDomPageAgentCall(sourceFile: ts.SourceFile): {
  call: ts.CallExpression
  connectProp: ts.MethodDeclaration | ts.PropertyAssignment | ts.ShorthandPropertyAssignment
} | null {
  let match: {
    call: ts.CallExpression
    connectProp: ts.MethodDeclaration | ts.PropertyAssignment | ts.ShorthandPropertyAssignment
  } | null = null
  const visit = (node: ts.Node) => {
    if (match) return
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "mountDomPageAgent" &&
      node.arguments.length === 1 &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      for (const prop of node.arguments[0].properties) {
        if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "connect") {
          match = { call: node, connectProp: prop }
          return
        }
        if (
          ts.isMethodDeclaration(prop) &&
          !prop.modifiers?.length &&
          !prop.asteriskToken &&
          ((ts.isIdentifier(prop.name) && prop.name.text === "connect") ||
            (ts.isStringLiteral(prop.name) && prop.name.text === "connect"))
        ) {
          match = { call: node, connectProp: prop }
          return
        }
        if (
          ts.isPropertyAssignment(prop) &&
          ((ts.isIdentifier(prop.name) && prop.name.text === "connect") ||
            (ts.isStringLiteral(prop.name) && prop.name.text === "connect"))
        ) {
          match = { call: node, connectProp: prop }
          return
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return match
}

/**
 * Instruments a disposable verification copy of `src/content.ts` via TypeScript AST
 * so real Chromium acceptance can inspect isolated-world mount identity and Port counts
 * without breaking expression positions (e.g. `export const agent = mountDomPageAgent(...)`).
 */
export function instrumentContentConnectProbe(source: string): { instrumented: boolean; code: string } {
  const sourceFile = ts.createSourceFile("content.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found = findMountDomPageAgentCall(sourceFile)
  if (!found) return { instrumented: false, code: source }

  const { call, connectProp } = found
  const edits: Array<{ start: number; end: number; text: string }> = []

  if (ts.isShorthandPropertyAssignment(connectProp)) {
    edits.push({
      start: connectProp.getStart(sourceFile),
      end: connectProp.getEnd(),
      text: "connect: __browserClientWrapConnect(connect)",
    })
  } else if (ts.isMethodDeclaration(connectProp)) {
    if (!connectProp.body) return { instrumented: false, code: source }
    const signatureAndBody = source.slice(connectProp.name.getEnd(), connectProp.getEnd())
    edits.push({
      start: connectProp.getStart(sourceFile),
      end: connectProp.getEnd(),
      text: `connect: __browserClientWrapConnect(function${signatureAndBody})`,
    })
  } else {
    const init = connectProp.initializer
    const rawInit = source.slice(init.getStart(sourceFile), init.getEnd())
    edits.push({
      start: init.getStart(sourceFile),
      end: init.getEnd(),
      text: `__browserClientWrapConnect(${rawInit})`,
    })
  }

  edits.push({ start: call.getStart(sourceFile), end: call.getStart(sourceFile), text: "__browserClientRecordMount(" })
  edits.push({ start: call.getEnd(), end: call.getEnd(), text: ")" })

  // Apply non-overlapping edits from right to left (inserting at call.getStart after inner edits).
  edits.sort((a, b) => b.start - a.start || b.end - a.end)
  let updated = source
  for (const edit of edits) {
    updated = updated.slice(0, edit.start) + edit.text + updated.slice(edit.end)
  }
  updated = `${updated}\n${PROBE_HELPER_BLOCK}`

  const parsed = ts.createSourceFile("content.ts", updated, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const diagnostics = (parsed as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics
  if (diagnostics && diagnostics.length > 0) {
    throw new Error("AST connect probe instrumentation produced invalid TypeScript")
  }
  return { instrumented: true, code: updated }
}
