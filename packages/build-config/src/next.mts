import assert from "node:assert/strict"

export function lowResourceVerification(environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment.BROWSER_CLIENT_LOW_RESOURCE
  assert(value === undefined || value === "1", "BROWSER_CLIENT_LOW_RESOURCE must be 1 or unset")
  return value === "1"
}

export function withVerificationResources<T extends { experimental?: { cpus?: number; memoryBasedWorkersCount?: boolean } }>(
  config: T,
  environment: NodeJS.ProcessEnv = process.env,
): T {
  if (!lowResourceVerification(environment)) return config
  return {
    ...config,
    experimental: { ...config.experimental, cpus: 1, memoryBasedWorkersCount: false },
  }
}
