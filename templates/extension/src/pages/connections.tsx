import { useEffect, useRef, useState } from "react"
import {
  chromeTransport,
  createClient,
  type AccessRequest,
  type BridgeClient,
  type EditorWriteApproval,
  type PageInfo,
} from "@browser-client/extension-sdk"
import { Button } from "@browser-client/ui/components/button"
import { Card, CardContent, CardHeader } from "@browser-client/ui/components/card"
import { ThemeSwitcher } from "@browser-client/ui/components/theme-switcher"
import { isExtensionContext } from "../lib/settings"

export function ConnectionPanel() {
  const client = useRef<BridgeClient | null>(null)
  const generationRef = useRef(0)
  const [requests, setRequests] = useState<AccessRequest[]>([])
  const [writes, setWrites] = useState<EditorWriteApproval[]>([])
  const [expandedWrites, setExpandedWrites] = useState<Record<string, boolean>>({})
  const [writeDetails, setWriteDetails] = useState<Record<string, string>>({})
  const [grants, setGrants] = useState<AccessRequest[]>([])
  const [workspace, setWorkspace] = useState("")
  const [page, setPage] = useState<PageInfo | null>(null)
  const [error, setError] = useState("")
  const [status, setStatus] = useState("Disconnected")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!isExtensionContext()) return
    let current = true
    let hasRequests = false
    let grantCount = 0
    let grantRevision = -1
    let hasWrites = false
    let refreshing = false
    let pendingSnapshot: { pending: number; grants: number; grantRevision?: number } | null = null
    const sdk = createClient({ connect: chromeTransport(), reconnect: true })
    const refresh = async (snapshot: { pending: number; grants: number; grantRevision?: number }) => {
      if (refreshing) {
        pendingSnapshot = snapshot
        return
      }
      const generation = generationRef.current
      refreshing = true
      try {
        const needRequests = snapshot.pending > 0
        const revisionChanged = snapshot.grantRevision !== undefined && snapshot.grantRevision !== grantRevision
        const needGrants = snapshot.grants > 0 && (hasRequests || snapshot.grants !== grantCount || revisionChanged)
        const needWrites = snapshot.grants > 0 || hasWrites
        const [pending, approved, pendingWrites] = await Promise.all([
          needRequests ? sdk.request("access.pending", {}) : Promise.resolve({ requests: [] as AccessRequest[] }),
          needGrants
            ? sdk.request("access.grants", {})
            : snapshot.grants === 0
              ? Promise.resolve({ grants: [] as AccessRequest[] })
              : Promise.resolve(null),
          needWrites ? sdk.request("editor.write.pending", {}) : Promise.resolve({ writes: [] as EditorWriteApproval[] }),
        ])
        if (current && generation === generationRef.current) {
          hasRequests = pending.requests.length > 0
          setRequests(pending.requests)
          if (approved) {
            grantCount = approved.grants.length
            setGrants(approved.grants)
          }
          if (snapshot.grantRevision !== undefined) grantRevision = snapshot.grantRevision
          hasWrites = pendingWrites.writes.length > 0
          setWrites(pendingWrites.writes)
          const activeWriteIds = new Set(pendingWrites.writes.map((item) => item.id))
          setWriteDetails((previous) => {
            const entries = Object.entries(previous).filter(([id]) => activeWriteIds.has(id))
            return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries)
          })
          setExpandedWrites((previous) => {
            const entries = Object.entries(previous).filter(([id]) => activeWriteIds.has(id))
            return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries)
          })
          setError("")
        }
      } catch (reason) {
        if (current && generation === generationRef.current)
          setError(reason instanceof Error ? reason.message : "Unable to load connections")
      } finally {
        refreshing = false
        // Any pendingSnapshot remaining here arrived after the latest disconnect reset.
        if (current && pendingSnapshot) {
          const next = pendingSnapshot
          pendingSnapshot = null
          void refresh(next)
        }
      }
    }
    const stopState = sdk.onState((state) => {
      if (state !== "connected") {
        generationRef.current++
        pendingSnapshot = null
        hasRequests = false
        grantCount = 0
        grantRevision = -1
        hasWrites = false
        if (current) {
          setRequests([])
          setGrants([])
          setWrites([])
          setExpandedWrites({})
          setWriteDetails({})
          setPage(null)
          setWorkspace("")
        }
      }
      if (current) setStatus(state)
    })
    const stopAccess = sdk.subscribe("access", (value) => {
      if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        typeof value.pending === "number" &&
        typeof value.grants === "number"
      )
        void refresh({
          pending: value.pending,
          grants: value.grants,
          grantRevision: typeof value.grantRevision === "number" ? value.grantRevision : undefined,
        })
    })
    const stopWorkspace = sdk.subscribe("workspace", (value) => {
      if (current && value && typeof value === "object" && !Array.isArray(value) && typeof value.name === "string")
        setWorkspace(value.name)
    })
    client.current = sdk
    return () => {
      current = false
      if (client.current === sdk) client.current = null
      stopAccess()
      stopWorkspace()
      stopState()
      sdk.close()
    }
  }, [])
  async function act(action: (sdk: BridgeClient, isCurrent: () => boolean) => Promise<unknown>) {
    const sdk = client.current
    if (!sdk) return
    const generation = generationRef.current
    const isCurrent = () => client.current === sdk && generationRef.current === generation
    setBusy(true)
    setError("")
    try {
      await action(sdk, isCurrent)
    } catch (reason) {
      if (isCurrent()) setError(reason instanceof Error ? reason.message : "Extension request failed")
    } finally {
      if (client.current === sdk) setBusy(false)
    }
  }
  return (
    <Card id="connections">
      <CardHeader>
        <h2 className="text-base font-medium">Connections</h2>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p role="status">
          Connection: {status}
          {workspace ? ` · ${workspace}` : ""}
        </p>
        {!isExtensionContext() ? (
          <p>Load the extension to manage website access.</p>
        ) : (
          <>
            <p className="break-all">
              Extension ID: <code data-extension-id>{chrome.runtime.id}</code>
            </p>
            <p className="text-muted-foreground">
              Approve only a website you recognize. Access belongs to this page and expires within one hour. Navigation ends
              access.
            </p>
            {requests.length === 0 && <p>No pending access requests.</p>}
            {requests.map((request) => (
              <div key={request.id} className="space-y-2 rounded-lg border p-3">
                <p className="font-medium break-all">{request.origin}</p>
                <p>
                  Tab {request.tabId} requests: {request.capabilities.join(", ")}
                </p>
                {request.editor && (
                  <p>
                    Editor adapter: {request.editor.id} v{request.editor.version}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  {[
                    request.capabilities.includes("editor.content.read") ? "Includes full-content read" : null,
                    request.capabilities.some((c) => c === "editor.content.insert" || c === "editor.content.replace")
                      ? "Includes editor write (each write requires confirmation)"
                      : null,
                    `Request expires at ${new Date(request.expiresAt).toLocaleTimeString()}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void act((sdk) => sdk.request("access.decide", { id: request.id, allow: true }))}
                  >
                    Allow this page
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act((sdk) => sdk.request("access.decide", { id: request.id, allow: false }))}
                  >
                    Deny
                  </Button>
                </div>
              </div>
            ))}
            {writes.map((write) => (
              <section key={write.id} className="space-y-2 rounded-lg border p-3" aria-label="Pending editor write">
                <p className="font-medium">Review editor {write.action}</p>
                <p className="break-all">
                  {write.reference.origin} · tab {write.reference.tabId}
                </p>
                <p>
                  {write.reference.adapterId} v{write.reference.adapterVersion} · {write.length} characters · plain text
                </p>
                <p>Target {write.action === "replace" ? `offsets ${write.start}–${write.end}` : `offset ${write.end}`}</p>
                <p>
                  Revision and selection captured at review; both are rechecked before writing. Expires at{" "}
                  {new Date(write.expiresAt).toLocaleTimeString()}.
                </p>
                <p className="max-h-40 overflow-auto break-words whitespace-pre-wrap">
                  {(expandedWrites[write.id] ? (writeDetails[write.id] ?? write.fullText ?? write.preview) : write.preview) ||
                    "Empty text"}
                </p>
                {write.preview.length < write.length && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{expandedWrites[write.id] ? "Showing full text." : "Preview truncated."}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (expandedWrites[write.id]) {
                          setExpandedWrites((previous) => ({ ...previous, [write.id]: false }))
                          return
                        }
                        if (writeDetails[write.id] !== undefined || write.fullText !== undefined) {
                          setExpandedWrites((previous) => ({ ...previous, [write.id]: true }))
                          return
                        }
                        void act(async (sdk, isCurrent) => {
                          const detail = await sdk.request("editor.write.detail", { id: write.id })
                          if (!isCurrent()) return
                          setWriteDetails((previous) => ({ ...previous, [write.id]: detail.fullText }))
                          setExpandedWrites((previous) => ({ ...previous, [write.id]: true }))
                        })
                      }}
                    >
                      {expandedWrites[write.id] ? "Show preview" : `Show full text (${write.length} characters)`}
                    </Button>
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void act((sdk) => sdk.request("editor.write.decide", { id: write.id, allow: true }))}
                  >
                    Confirm editor write
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act((sdk) => sdk.request("editor.write.decide", { id: write.id, allow: false }))}
                  >
                    Decline editor write
                  </Button>
                </div>
              </section>
            ))}
            {grants.map((grant) => (
              <div key={grant.id} className="space-y-2 rounded-lg border p-3">
                <p className="break-all">
                  {grant.origin} · tab {grant.tabId}
                </p>
                <p>{grant.capabilities.join(", ")}</p>
                {grant.editor && (
                  <p className="text-xs text-muted-foreground">
                    Editor adapter: {grant.editor.id} v{grant.editor.version}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">Expires at {new Date(grant.expiresAt).toLocaleTimeString()}</p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void act((sdk) => sdk.request("access.revoke", { id: grant.id }))}
                >
                  Revoke access
                </Button>
              </div>
            ))}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void act(async (sdk, isCurrent) => {
                  const value = await sdk.request("page.read", {})
                  if (isCurrent()) setPage(value)
                })
              }
            >
              Read selected page
            </Button>
            {page && (
              <dl className="space-y-2 break-words">
                <dt className="font-medium">Page title</dt>
                <dd>{page.title}</dd>
                <dt className="font-medium">Selected text</dt>
                <dd className="whitespace-pre-wrap">{page.selection || "No text selected"}</dd>
              </dl>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </CardContent>
    </Card>
  )
}
export function ConnectionsPage() {
  return (
    <div className="min-h-svh bg-background p-4">
      <header className="mb-6 flex items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Browser connection</h1>
        <ThemeSwitcher />
      </header>
      <main>
        <ConnectionPanel />
      </main>
    </div>
  )
}
