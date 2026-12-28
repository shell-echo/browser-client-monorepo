export interface AuditAdvisory {
  url?: string
  module_name?: string
  title?: string
  severity?: string
  findings?: { version: string }[]
}
interface AuditResponse {
  metadata?: { vulnerabilities?: unknown }
  advisories?: Record<string, AuditAdvisory>
  error?: unknown
}
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile, realpath } from "node:fs/promises"
import { createRequire } from "node:module"
import { join } from "node:path"
import semver from "semver"
import { parse } from "yaml"
import { parsePnpmLockfile } from "./lockfile.mts"

export const bracesAdvisory = "https://github.com/advisories/GHSA-vfj7-8cjw-p6xm"
export const deepmergeAdvisory = "https://github.com/advisories/GHSA-gcqx-w48m-w2h4"

export async function verifyBracesPatch(root: string) {
  const workspace = parse(await readFile(join(root, "pnpm-workspace.yaml"), "utf8"))
  const lock = parsePnpmLockfile<{
    patchedDependencies?: Record<string, string>
    snapshots: Record<string, unknown>
  }>(await readFile(join(root, "pnpm-lock.yaml"), "utf8"))
  const patch = "patches/braces@3.0.3.patch"
  assert.equal(workspace.patchedDependencies?.["braces@3.0.3"], patch, "Local braces patch is not registered")
  const hash = createHash("sha256")
    .update(await readFile(join(root, patch)))
    .digest("hex")
  assert.equal(lock.patchedDependencies?.["braces@3.0.3"], hash, "braces patch does not match the lockfile")
  const snapshots = Object.keys(lock.snapshots).filter((name) => name.startsWith("braces@"))
  assert.deepEqual(snapshots, [`braces@3.0.3(patch_hash=${hash})`], "Found a braces version without the local patch")

  // Resolve the same dependency chain used by shadcn, through pnpm's real paths.
  const cli = createRequire(await realpath(join(root, "node_modules/shadcn/package.json")))
  const glob = createRequire(cli.resolve("fast-glob/package.json"))
  const match = createRequire(glob.resolve("micromatch/package.json"))
  const braces = match("braces")
  assert.equal(match("braces/package.json").version, "3.0.3")
  for (const open of ["{", "("]) {
    const close = open === "{" ? "}" : ")"
    const pattern = open.repeat(4000) + "a" + close.repeat(4000)
    for (const method of ["parse", "compile", "expand", "stringify"]) {
      assert.throws(
        () => braces[method](pattern),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "ERR_BRACES_DEPTH",
        `${method} does not limit ${open} nesting depth`,
      )
    }
  }
  assert.deepEqual(braces.expand("src/{web,admin}.{ts,tsx}"), ["src/web.ts", "src/web.tsx", "src/admin.ts", "src/admin.tsx"])
  assert.equal(braces.stringify(braces.parse("src/{a,b}.ts")), "src/{a,b}.ts")
  return { verified: true, version: "3.0.3", patchHash: hash }
}

export async function verifyDeepmergePatch(root: string) {
  const workspace = parse(await readFile(join(root, "pnpm-workspace.yaml"), "utf8"))
  const lock = parsePnpmLockfile<{
    patchedDependencies?: Record<string, string>
    snapshots: Record<string, unknown>
  }>(await readFile(join(root, "pnpm-lock.yaml"), "utf8"))
  const patch = "patches/deepmerge@4.3.1.patch"
  assert.equal(workspace.patchedDependencies?.["deepmerge@4.3.1"], patch, "Local deepmerge patch is not registered")
  const hash = createHash("sha256")
    .update(await readFile(join(root, patch)))
    .digest("hex")
  assert.equal(lock.patchedDependencies?.["deepmerge@4.3.1"], hash, "deepmerge patch does not match the lockfile")
  assert.deepEqual(
    Object.keys(lock.snapshots).filter((name) => name.startsWith("deepmerge@")),
    [`deepmerge@4.3.1(patch_hash=${hash})`],
    "Found a deepmerge version without the local patch",
  )
  const cli = createRequire(await realpath(join(root, "node_modules/shadcn/package.json")))
  const registry = createRequire(cli.resolve("@shadcn/registry"))
  for (const consumer of [cli, registry]) {
    assert.equal(consumer("deepmerge/package.json").version, "4.3.1")
    // Check both distributed entry points, not just the upstream source file.
    for (const entry of ["deepmerge", "deepmerge/dist/umd.js"]) {
      const merge = consumer(entry)
      const payload = JSON.parse('{"__proto__":{"isAdmin":true}}')
      const safe = (result: Record<string, unknown>) => {
        assert.equal(Object.getPrototypeOf(result), Object.prototype)
        assert.equal(result.isAdmin, undefined, `${entry} permits inherited attacker properties`)
        assert.equal(Object.hasOwn(result, "__proto__"), false)
      }
      safe(merge(Object.create(null), payload))
      safe(merge(payload, { enabled: true }))
      safe(merge(payload, payload))
      for (const session of [null, undefined, false, 0, ""]) {
        safe(merge({ session }, { session: payload }).session)
      }
      safe(merge({ list: [] }, { list: [payload] }).list[0])
      const symbol = Symbol("retained")
      const date = new Date(0)
      const target = { nested: { before: 1 }, list: [1], date, [symbol]: "symbol" }
      const source = { nested: { after: 2 }, list: [2] }
      assert.deepEqual(merge(target, source), {
        nested: { before: 1, after: 2 },
        list: [1, 2],
        date,
        [symbol]: "symbol",
      })
      assert.deepEqual(target.nested, { before: 1 }, "deepmerge must not mutate its target")
      assert.deepEqual(merge.all([{ before: 1 }, { after: 2 }]), { before: 1, after: 2 })
      assert.deepEqual(merge({ list: [1] }, { list: [2] }, { arrayMerge: (_target: unknown[], next: unknown[]) => next }), {
        list: [2],
      })
      assert.equal(merge({}, { nested: source }, { clone: false }).nested, source)
    }
  }
  return { verified: true, version: "4.3.1", patchHash: hash }
}

export function classifyAudit(
  value: unknown,
  receipt?: { verified?: boolean; version?: string },
  deepmergeReceipt?: { verified?: boolean; version?: string },
) {
  const audit = value as AuditResponse
  assert(
    audit.metadata?.vulnerabilities && typeof audit.metadata.vulnerabilities === "object" && audit.advisories && !audit.error,
    "Dependency audit response is invalid or the registry request failed",
  )
  const counts = audit.metadata.vulnerabilities as Record<string, unknown>
  const reportedTotal = ["info", "low", "moderate", "high", "critical"].reduce(
    (sum, level) => sum + (typeof counts[level] === "number" ? counts[level] : 0),
    0,
  )
  const advisoryList = Object.values(audit.advisories)
  if (reportedTotal > 0) {
    assert(advisoryList.length > 0, "Dependency audit reported vulnerabilities without advisory details")
  }
  const mitigated = [],
    unresolved = []
  for (const advisory of advisoryList) {
    const patched = [
      { receipt, url: bracesAdvisory, name: "braces" },
      { receipt: deepmergeReceipt, url: deepmergeAdvisory, name: "deepmerge" },
    ].some(
      ({ receipt: verified, url, name }) =>
        verified?.verified === true &&
        advisory.url === url &&
        advisory.module_name === name &&
        (advisory.findings?.length ?? 0) > 0 &&
        advisory.findings!.every((finding) => finding.version === verified.version),
    )
    if (patched) mitigated.push(advisory)
    else unresolved.push(advisory)
  }
  return { mitigated, unresolved }
}

const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export interface ExactPackageSpec {
  name: string
  version: string
}

export type ParsedWorkspaceOverride =
  | { kind: "peer"; selector: string; parentName: string; parentVersion: string; peerName: string; target: string }
  | { kind: "version"; selector: string; name: string; range: string; target: string }

export function parseExactPackageSpec(spec: string): ExactPackageSpec | null {
  if (typeof spec !== "string" || /\s|\*/.test(spec)) return null
  const at = spec.lastIndexOf("@")
  if (at <= 0) return null
  const name = spec.slice(0, at)
  const version = spec.slice(at + 1)
  if (!NPM_PACKAGE_NAME.test(name) || semver.valid(version) !== version) return null
  return { name, version }
}

function isBoundedVersionRange(range: string): boolean {
  if (range.length === 0) return false
  const normalized = semver.validRange(range)
  if (!normalized || normalized === "*") return false
  const parsed = new semver.Range(range)
  return (
    parsed.set.length > 0 &&
    parsed.set.every((branch) => {
      const hasExact = branch.some((c) => c.operator === "" && c.value !== "")
      if (hasExact) return true
      const hasLower = branch.some((c) => c.operator === ">" || c.operator === ">=")
      const hasUpper = branch.some((c) => c.operator === "<" || c.operator === "<=")
      return hasLower && hasUpper
    })
  )
}

export function parseScopedWorkspaceOverride(selector: string, target: unknown): ParsedWorkspaceOverride | null {
  if (typeof selector !== "string" || typeof target !== "string") return null
  if (selector.length === 0 || target.trim().length === 0 || /\s/.test(selector)) return null
  if (selector.endsWith(":peer")) {
    const parts = selector.split(">")
    if (parts.length !== 2) return null
    const parent = parseExactPackageSpec(parts[0])
    const peerName = parts[1].slice(0, -":peer".length)
    const normalizedTarget = semver.validRange(target)
    if (!parent || !NPM_PACKAGE_NAME.test(peerName) || !normalizedTarget || normalizedTarget === "*") return null
    return { kind: "peer", selector, parentName: parent.name, parentVersion: parent.version, peerName, target }
  }
  if (selector.includes(">")) return null
  const at = selector.lastIndexOf("@")
  if (at <= 0) return null
  const name = selector.slice(0, at)
  const range = selector.slice(at + 1)
  if (!NPM_PACKAGE_NAME.test(name) || !isBoundedVersionRange(range) || semver.valid(target) !== target) return null
  return { kind: "version", selector, name, range, target }
}

export interface WorkspacePolicyGovernanceSummary {
  versionOverrides: number
  peerRelaxations: number
  releaseAgeExclusions: number
}

export async function verifyWorkspacePolicyGovernance(root: string): Promise<WorkspacePolicyGovernanceSummary> {
  const workspace = parse(await readFile(join(root, "pnpm-workspace.yaml"), "utf8")) as {
    overrides?: unknown
    minimumReleaseAgeExclude?: unknown
  } | null
  assert(workspace && typeof workspace === "object" && !Array.isArray(workspace), "Invalid pnpm-workspace.yaml")

  const [enSecurityDoc, zhSecurityDoc] = await Promise.all([
    readFile(join(root, "docs/security.md"), "utf8"),
    readFile(join(root, "docs/zh-CN/security.md"), "utf8"),
  ])

  let versionOverrides = 0
  let peerRelaxations = 0
  if (workspace.overrides !== undefined) {
    assert(
      workspace.overrides !== null && typeof workspace.overrides === "object" && !Array.isArray(workspace.overrides),
      "pnpm-workspace.yaml overrides must be a key/value map",
    )
    for (const [selector, target] of Object.entries(workspace.overrides)) {
      const parsed = parseScopedWorkspaceOverride(selector, target)
      assert(
        parsed !== null,
        `Workspace override ${JSON.stringify(selector)} -> ${JSON.stringify(target)} must be explicitly scoped with an exact target version or exact parent peer relaxation`,
      )
      const docToken = `\`${selector}\``
      assert(
        enSecurityDoc.includes(docToken) && zhSecurityDoc.includes(docToken),
        `Workspace override ${docToken} must document its scope and exit criteria in both docs/security.md and docs/zh-CN/security.md`,
      )
      if (parsed.kind === "peer") peerRelaxations += 1
      else versionOverrides += 1
    }
  }

  let releaseAgeExclusions = 0
  if (workspace.minimumReleaseAgeExclude !== undefined) {
    assert(Array.isArray(workspace.minimumReleaseAgeExclude), "pnpm-workspace.yaml minimumReleaseAgeExclude must be an array")
    const seen = new Set<string>()
    for (const entry of workspace.minimumReleaseAgeExclude) {
      assert(typeof entry === "string", "minimumReleaseAgeExclude entries must be strings")
      assert(
        parseExactPackageSpec(entry) !== null,
        `minimumReleaseAgeExclude entry ${JSON.stringify(entry)} must pin an exact name@semver without wildcards`,
      )
      assert(!seen.has(entry), `Duplicate minimumReleaseAgeExclude entry: ${entry}`)
      seen.add(entry)
      releaseAgeExclusions += 1
    }
  }

  return { versionOverrides, peerRelaxations, releaseAgeExclusions }
}

export interface StaleWorkspaceRulesReport {
  staleVersionOverrides: string[]
  stalePeerRelaxations: string[]
  staleReleaseAgeExclusions: string[]
}

export async function inspectStaleWorkspaceRules(root: string): Promise<StaleWorkspaceRulesReport> {
  const workspace = parse(await readFile(join(root, "pnpm-workspace.yaml"), "utf8")) as {
    overrides?: Record<string, unknown>
    minimumReleaseAgeExclude?: unknown[]
  } | null
  const lock = parsePnpmLockfile<{ packages?: Record<string, unknown> }>(await readFile(join(root, "pnpm-lock.yaml"), "utf8"))
  const lockedPackages = new Set(Object.keys(lock.packages ?? {}))

  const staleVersionOverrides: string[] = []
  const stalePeerRelaxations: string[] = []
  if (workspace?.overrides && typeof workspace.overrides === "object" && !Array.isArray(workspace.overrides)) {
    for (const [selector, target] of Object.entries(workspace.overrides)) {
      const parsed = parseScopedWorkspaceOverride(selector, target)
      if (!parsed) continue
      if (parsed.kind === "peer") {
        if (!lockedPackages.has(`${parsed.parentName}@${parsed.parentVersion}`)) stalePeerRelaxations.push(selector)
      } else {
        if (!lockedPackages.has(`${parsed.name}@${parsed.target}`)) staleVersionOverrides.push(selector)
      }
    }
  }

  const staleReleaseAgeExclusions: string[] = []
  if (Array.isArray(workspace?.minimumReleaseAgeExclude)) {
    for (const entry of workspace.minimumReleaseAgeExclude) {
      if (typeof entry === "string" && parseExactPackageSpec(entry) && !lockedPackages.has(entry)) {
        staleReleaseAgeExclusions.push(entry)
      }
    }
  }

  return { staleVersionOverrides, stalePeerRelaxations, staleReleaseAgeExclusions }
}
