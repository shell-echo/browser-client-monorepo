import type { Grant, Session } from "./broker-identity.mts"
import { BridgeError, fail } from "./protocol.mts"

export interface ActiveOperation {
  session: Session
  grant?: Grant
  origins: Set<string>
  abort: (code?: "NOT_AUTHORIZED" | "PAUSED") => void
}

export function createOperationTracker(getPauseState: () => { paused: boolean; pauseSeq: number }) {
  const activeOps = new Set<ActiveOperation>()

  return {
    abortForPredicate(predicate: (op: ActiveOperation) => boolean, code: "NOT_AUTHORIZED" | "PAUSED" = "NOT_AUTHORIZED") {
      for (const op of activeOps) if (predicate(op)) op.abort(code)
    },
    matchesOrigin(op: ActiveOperation, matcher: (origin: string) => boolean): boolean {
      if (op.session.identity.kind === "web" && matcher(op.session.identity.origin)) return true
      for (const origin of op.origins) if (matcher(origin)) return true
      return false
    },
    track(session: Session, parentSignal: AbortSignal, config: { grant?: Grant; origins?: readonly string[]; label: string }) {
      const startPauseSeq = getPauseState().pauseSeq
      const controller = new AbortController()
      let abortReason: "NOT_AUTHORIZED" | "PAUSED" | undefined
      const onParentAbort = () => controller.abort()
      parentSignal.addEventListener("abort", onParentAbort, { once: true })
      if (parentSignal.aborted) controller.abort()
      const origins = new Set<string>(config.origins ?? [])
      if (session.identity.kind === "web") origins.add(session.identity.origin)
      const entry: ActiveOperation = {
        session,
        grant: config.grant,
        origins,
        abort: (code: "NOT_AUTHORIZED" | "PAUSED" = "NOT_AUTHORIZED") => {
          abortReason ??= code
          controller.abort()
        },
      }
      activeOps.add(entry)
      return {
        entry,
        signal: controller.signal,
        addOrigin(origin: string) {
          origins.add(origin)
        },
        rethrowIfAborted() {
          const state = getPauseState()
          if (
            abortReason === "PAUSED" ||
            (session.identity.kind !== "ui" && (state.paused || state.pauseSeq !== startPauseSeq))
          )
            fail("PAUSED", "Browser Agent automation was paused in the extension")
          if (abortReason === "NOT_AUTHORIZED") fail("NOT_AUTHORIZED", `Access was revoked during ${config.label}`)
        },
        dispose() {
          activeOps.delete(entry)
          parentSignal.removeEventListener("abort", onParentAbort)
        },
      }
    },
  }
}

export function createTabTurnScheduler() {
  const actionTails = new Map<string, Promise<void>>()

  return async function withTabTurn<T>(
    tabId: number,
    signal: AbortSignal,
    rethrowIfAborted: () => void,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = `tab:${tabId}`
    const prior = actionTails.get(key) ?? Promise.resolve()
    let previousDone = false
    void prior.then(() => {
      previousDone = true
    })
    let release!: () => void
    const turn = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prior.then(() => turn)
    actionTails.set(key, tail)
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new BridgeError("CANCELLED", "Request cancelled"))
          return
        }
        const onAbort = () => reject(new BridgeError("CANCELLED", "Request cancelled"))
        signal.addEventListener("abort", onAbort, { once: true })
        void prior.then(() => {
          signal.removeEventListener("abort", onAbort)
          resolve()
        })
      })
      rethrowIfAborted()
      if (signal.aborted) fail("CANCELLED", "Request cancelled")
      return await work()
    } finally {
      release()
      if (previousDone) {
        if (actionTails.get(key) === tail) actionTails.delete(key)
      } else {
        void prior.then(() => {
          if (actionTails.get(key) === tail) actionTails.delete(key)
        })
      }
    }
  }
}

export function createBrokerRateLimiter() {
  const buckets = new Map<string, { tokens: number; at: number }>()
  let globalTokens = 120
  let globalAt = Date.now()
  let uiGlobalTokens = 120
  let uiGlobalAt = Date.now()

  return {
    consume(session: Session): boolean {
      const now = Date.now()
      if (session.identity.kind === "ui") {
        uiGlobalTokens = Math.min(120, uiGlobalTokens + Math.max(0, now - uiGlobalAt) / 10)
        uiGlobalAt = now
        // Packaged extension UI fans out up to 5 read RPCs per revision refresh; allow 90 burst / 20s refill
        // while remaining bounded by uiGlobalTokens (120 burst / 100s refill).
        session.tokens = Math.min(90, session.tokens + Math.max(0, now - session.tokenAt) / 50)
        session.tokenAt = now
        if (uiGlobalTokens < 1 || session.tokens < 1) return false
        uiGlobalTokens--
        session.tokens--
        return true
      }
      globalTokens = Math.min(120, globalTokens + Math.max(0, now - globalAt) / 10)
      globalAt = now
      const bucket = buckets.get(session.identity.key) ?? { tokens: 30, at: now }
      bucket.tokens = Math.min(30, bucket.tokens + Math.max(0, now - bucket.at) / 200)
      bucket.at = now
      buckets.set(session.identity.key, bucket)
      session.tokens = Math.min(30, session.tokens + Math.max(0, now - session.tokenAt) / 200)
      session.tokenAt = now
      if (globalTokens < 1 || bucket.tokens < 1 || session.tokens < 1) return false
      globalTokens--
      bucket.tokens--
      session.tokens--
      return true
    },
    hasCapacityForNonUiKey(key: string): boolean {
      if (buckets.size < 128 || buckets.has(key)) return true
      const now = Date.now()
      for (const [entryKey, bucket] of buckets) if (now - bucket.at > 60_000) buckets.delete(entryKey)
      return buckets.size < 128
    },
    bucketCount(): number {
      return buckets.size
    },
  }
}
