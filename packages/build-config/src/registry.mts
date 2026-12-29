import assert from "node:assert/strict"

export const appTypes = ["web", "admin", "extension"] as const
export type RegistryTarget = (typeof appTypes)[number]
export const integrationVersion = 1

export interface RegistryAppDefinition {
  type: RegistryTarget
  port: number
}

export interface RegistryAppsConfig {
  $schema?: string
  schemaVersion: 1
  apps: Record<string, RegistryAppDefinition>
}

export interface RegistryAppIdentity {
  instanceId: string
  type: RegistryTarget
  legacy: boolean
  integrationVersion: number
}

export interface RegistryApplication extends RegistryAppDefinition, RegistryAppIdentity {
  id: string
  path: string
  packageName: string
}

const RESERVED_IDS = new Set([
  "all",
  "list",
  "doctor",
  "add",
  "remove",
  "restore",
  "recover",
  "con",
  "prn",
  "aux",
  "nul",
  "constructor",
  "prototype",
])

function assertObject(value: unknown): asserts value is Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), "Expected a configuration object")
}

export function assertAppId(id: string) {
  assert(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) && id.length <= 48, `Invalid application identifier: ${id}`)
  assert(!RESERVED_IDS.has(id) && !/^(com|lpt)[0-9]$/.test(id), `Reserved application identifier: ${id}`)
}

// Strict RFC 8259 duplicate-key check run after `JSON.parse` confirms syntax validity.
export function assertNoDuplicateJsonKeys(source: string) {
  let index = 0
  const length = source.length

  const skipWhitespace = () => {
    while (index < length) {
      const code = source.charCodeAt(index)
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1
      else break
    }
  }

  const readString = (): string => {
    const start = index
    assert.equal(source[index], '"', "Invalid apps.config.json")
    index += 1
    while (index < length) {
      const ch = source[index]
      if (ch === "\\") {
        index += 2
        continue
      }
      if (ch === '"') {
        index += 1
        return JSON.parse(source.slice(start, index)) as string
      }
      index += 1
    }
    assert.fail("Invalid apps.config.json")
  }

  const readValue = () => {
    skipWhitespace()
    const ch = source[index]
    if (ch === "{") {
      index += 1
      skipWhitespace()
      const keys = new Set<string>()
      if (source[index] === "}") {
        index += 1
        return
      }
      while (index < length) {
        skipWhitespace()
        const key = readString()
        assert(!keys.has(key), `Duplicate configuration key: ${key}`)
        keys.add(key)
        skipWhitespace()
        assert.equal(source[index], ":", "Invalid apps.config.json")
        index += 1
        readValue()
        skipWhitespace()
        if (source[index] === ",") {
          index += 1
          continue
        }
        assert.equal(source[index], "}", "Invalid apps.config.json")
        index += 1
        return
      }
      assert.fail("Invalid apps.config.json")
    }
    if (ch === "[") {
      index += 1
      skipWhitespace()
      if (source[index] === "]") {
        index += 1
        return
      }
      while (index < length) {
        readValue()
        skipWhitespace()
        if (source[index] === ",") {
          index += 1
          continue
        }
        assert.equal(source[index], "]", "Invalid apps.config.json")
        index += 1
        return
      }
      assert.fail("Invalid apps.config.json")
    }
    if (ch === '"') {
      readString()
      return
    }
    while (index < length) {
      const c = source[index]
      if (c === "," || c === "}" || c === "]" || c === " " || c === "\t" || c === "\n" || c === "\r") break
      index += 1
    }
  }

  readValue()
  skipWhitespace()
  assert.equal(index, length, "Invalid apps.config.json")
}

export function assertAppPort(port: unknown, label: string): asserts port is number {
  assert(
    typeof port === "number" && Number.isSafeInteger(port) && port >= 1024 && port <= 65535,
    `Invalid development port: ${label}`,
  )
}

export function assertInstanceId(value: unknown, label?: string): asserts value is string {
  assert(typeof value === "string" && /^[a-z0-9-]{1,80}$/.test(value), `Invalid instance identity: ${label ?? String(value)}`)
}

export function assertLegacyFlag(value: unknown, label?: string): asserts value is boolean {
  assert.equal(typeof value, "boolean", label ? `Invalid legacy storage policy: ${label}` : "Invalid legacy storage policy")
}

export function parseAppsConfig(source: string): RegistryAppsConfig {
  const config: unknown = JSON.parse(source)
  assertNoDuplicateJsonKeys(source)
  assertObject(config)
  assert(
    Object.keys(config).every((key) => ["$schema", "schemaVersion", "apps"].includes(key)),
    "Unknown apps configuration field",
  )
  assert.equal(config.schemaVersion, 1, "Unsupported apps configuration schema")
  if (config.$schema !== undefined) assert.equal(typeof config.$schema, "string")
  assertObject(config.apps)
  const ports = new Set<number>()
  for (const [id, definition] of Object.entries(config.apps)) {
    assertAppId(id)
    assertObject(definition)
    assert.deepEqual(Object.keys(definition).sort(), ["port", "type"], `Unexpected application fields: ${id}`)
    assert(
      appTypes.some((type) => type === definition.type),
      `Unknown application type: ${id}`,
    )
    assertAppPort(definition.port, id)
    assert(!ports.has(definition.port), `Duplicate development port: ${definition.port}`)
    ports.add(definition.port)
  }
  return config as unknown as RegistryAppsConfig
}

export function identityOf(app: RegistryAppIdentity): RegistryAppIdentity {
  return { instanceId: app.instanceId, type: app.type, legacy: app.legacy, integrationVersion: app.integrationVersion }
}

export function buildApplication(
  id: string,
  definition: RegistryAppDefinition,
  identity: RegistryAppIdentity,
): RegistryApplication {
  assertAppId(id)
  assertObject(identity)
  assert(appTypes.includes(definition.type), `Unknown application type: ${id}`)
  assertAppPort(definition.port, id)
  assert.equal(identity.type, definition.type, `Application type changed: ${id}; use an explicit migration`)
  assertInstanceId(identity.instanceId, id)
  assertLegacyFlag(identity.legacy, id)
  assert.equal(identity.integrationVersion, integrationVersion, `Unsupported application integration: ${id}`)
  return {
    ...definition,
    ...identityOf(identity),
    id,
    path: `apps/${id}`,
    packageName: `@browser-client/${id}`,
  }
}
