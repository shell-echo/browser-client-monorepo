import type { AppIdentity, Application, PackageManifest, TemplateVersions, Target } from "./contracts.mts"
import assert from "node:assert/strict"
import { readFile, readdir, lstat, realpath } from "node:fs/promises"
import { join } from "node:path"
import { parseDocument } from "yaml"
import {
  appTypes,
  assertAppId,
  buildApplication as application,
  identityOf,
  integrationVersion,
  parseAppsConfig,
} from "../../packages/build-config/src/registry.mts"

export type { AppDefinition, AppIdentity, Application, AppsConfig } from "./contracts.mts"
export { appTypes, assertAppId, application, identityOf, integrationVersion, parseAppsConfig }

export async function readAppsConfig(root: string) {
  return parseAppsConfig(await readSourceFile(join(root, "apps.config.json")))
}
async function readSourceFile(path: string) {
  const info = await lstat(path)
  assert(info.isFile() && !info.isSymbolicLink(), `Configuration must be a regular file: ${path}`)
  return readFile(path, "utf8")
}
export async function readVersions(root: string): Promise<TemplateVersions> {
  return JSON.parse(await readSourceFile(join(root, "template-versions.json")))
}
export async function readApplications(root: string, { directories = true } = {}): Promise<Application[]> {
  const config = await readAppsConfig(root)
  const versions = await readVersions(root)
  assert.equal(versions.schemaVersion, 2, "Application records require migration")
  assert(versions.applications && typeof versions.applications === "object", "Missing application identity records")
  assert.deepEqual(
    Object.keys(versions.applications).sort(),
    Object.keys(config.apps).sort(),
    "Application configuration and identity records differ; use app add/remove/restore",
  )
  const result = Object.entries(config.apps).map(([id, definition]) => application(id, definition, versions.applications![id]!))
  assert.equal(new Set(result.map((app) => app.instanceId)).size, result.length, "Duplicate application identities")
  if (!directories) return result
  const workspace = parseDocument(await readSourceFile(join(root, "pnpm-workspace.yaml")))
  assert.equal(workspace.errors.length, 0, "Invalid pnpm workspace configuration")
  assert.deepEqual(
    [...(workspace.toJS().packages ?? [])].sort(),
    ["apps/*", "packages/*"],
    "Managed applications require the supported apps/* and packages/* workspace layout",
  )
  const rootManifest: PackageManifest = JSON.parse(await readSourceFile(join(root, "package.json")))
  const names = new Set<string>(rootManifest.name ? [rootManifest.name.toLowerCase()] : [])
  const realRoot = await realpath(root)
  for (const parent of ["apps", "packages"]) {
    const base = join(root, parent)
    assert(
      !(await lstat(base)).isSymbolicLink() && (await realpath(base)) === join(realRoot, parent),
      `Invalid workspace directory: ${parent}`,
    )
    const directories = new Set<string>()
    for (const entry of await readdir(base, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink(), `Workspace symlink is not supported: ${parent}/${entry.name}`)
      if (!entry.isDirectory()) continue
      assert(!directories.has(entry.name.toLowerCase()), `Case-insensitive workspace directory collision: ${entry.name}`)
      directories.add(entry.name.toLowerCase())
      if (parent === "apps" && !Object.hasOwn(config.apps, entry.name)) {
        const marker = await lstat(join(base, entry.name, "app-identity.json")).catch((error) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
          throw error
        })
        assert(!marker, `Unregistered managed application: ${entry.name}; restore its registry entry or use app remove`)
      }
      let manifest: PackageManifest
      try {
        manifest = JSON.parse(await readSourceFile(join(base, entry.name, "package.json")))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      assert(
        typeof manifest.name === "string" && !names.has(manifest.name.toLowerCase()),
        `Missing or duplicate workspace name: ${parent}/${entry.name}`,
      )
      names.add(manifest.name.toLowerCase())
    }
  }
  for (const app of result) {
    const path = join(root, app.path)
    assert(
      (await lstat(path)).isDirectory() && (await realpath(path)) === join(realRoot, app.path),
      `Invalid application directory: ${app.id}`,
    )
    const manifest: PackageManifest = JSON.parse(await readSourceFile(join(path, "package.json")))
    assert.equal(manifest.name, app.packageName, `Application package name mismatch: ${app.id}`)
    const identity: AppIdentity = JSON.parse(await readSourceFile(join(path, "app-identity.json")))
    assert.deepEqual(identity, identityOf(app), `Application identity differs from its record: ${app.id}`)
  }
  return result
}
export async function assertAvailablePackageName(root: string, id: string) {
  const packageName = `@browser-client/${id}`
  const target = packageName.toLowerCase()
  const rootManifest: PackageManifest = JSON.parse(await readSourceFile(join(root, "package.json")))
  assert(
    !rootManifest.name || rootManifest.name.toLowerCase() !== target,
    `Workspace package name is already in use: ${packageName}`,
  )
  for (const parent of ["apps", "packages"]) {
    const base = join(root, parent)
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      let manifest: PackageManifest
      try {
        manifest = JSON.parse(await readSourceFile(join(base, entry.name, "package.json")))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      assert(
        typeof manifest.name !== "string" || manifest.name.toLowerCase() !== target,
        `Workspace package name is already in use by ${parent}/${entry.name}: ${packageName}`,
      )
    }
  }
}
export function selectApplications(apps: Application[], selector = "all") {
  if (selector === "all") return apps
  const app = apps.find((entry) => entry.id === selector)
  assert(app, `Unknown application: ${selector}`)
  return [app]
}
export function toolchainFor(type: Target | "ui") {
  return type === "web" ? "next" : "vite"
}
