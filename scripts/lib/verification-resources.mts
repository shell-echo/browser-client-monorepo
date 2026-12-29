import assert from "node:assert/strict"
import { getPriority, setPriority } from "node:os"
import { lowResourceVerification, withVerificationResources } from "../../packages/build-config/src/next.mts"

export { lowResourceVerification, withVerificationResources }

export function lowResourceEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...environment,
    BROWSER_CLIENT_LOW_RESOURCE: "1",
    TURBO_CONCURRENCY: "1",
    RAYON_NUM_THREADS: "1",
    UV_THREADPOOL_SIZE: "1",
    GOMAXPROCS: "1",
  }
}

export function lowerVerificationPriority() {
  // Lower this wrapper only; its children inherit the scheduling priority.
  // Failure stops startup instead of silently running at normal priority.
  setPriority(0, 19)
  return getPriority()
}

export function verificationTestConcurrency(environment: NodeJS.ProcessEnv = process.env) {
  return lowResourceVerification(environment) ? 1 : 2
}

const tasks = new Set([
  "check",
  "test",
  "test:browser",
  "test:web-admin",
  "test:extension",
  "test:reinit",
  "test:apps",
  "test:accessibility",
  "audit:security",
  "lint:scripts",
  "typecheck:scripts",
  "format:check",
])

export function verificationTask(args: string[]) {
  const [task, ...rest] = args
  assert(tasks.has(task), "Choose a supported verification task; see pnpm verify:low --help")
  const instanceTask = ["test:browser", "test:web-admin", "test:extension"].includes(task)
  assert(rest.length <= (instanceTask ? 1 : 0), "Unexpected verification arguments")
  if (rest.length)
    assert(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(rest[0]) && rest[0].length <= 48, "Invalid verification instance")
  return [task, ...rest]
}
