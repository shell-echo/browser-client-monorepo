import { parseAllDocuments, stringify } from "yaml"

function parseLockfileDocuments(content: string): Record<string, unknown>[] {
  const docs = parseAllDocuments(content)
  for (const doc of docs) {
    if (doc.errors.length > 0) throw doc.errors[0]
  }
  return docs
    .map((doc) => doc.toJS() as Record<string, unknown> | null)
    .filter((doc): doc is Record<string, unknown> => doc !== null && typeof doc === "object" && !Array.isArray(doc))
}

function selectMainLockfileIndex(parsed: Record<string, unknown>[]): number {
  if (parsed.length <= 1) return 0
  const index = parsed.findLastIndex(
    (doc) =>
      "catalogs" in doc ||
      "settings" in doc ||
      "patchedDependencies" in doc ||
      "overrides" in doc ||
      (doc.importers &&
        typeof doc.importers === "object" &&
        Object.values(doc.importers as Record<string, Record<string, unknown>>).some(
          (importer) => !importer || !("packageManagerDependencies" in importer),
        )),
  )
  return index >= 0 ? index : parsed.length - 1
}

/**
 * Parse a pnpm lockfile across both single-document (pnpm <=11) and
 * multi-document (pnpm 12+, where a leading document locks
 * packageManagerDependencies) formats.
 */
export function parsePnpmLockfile<T = Record<string, unknown>>(content: string): T {
  const parsed = parseLockfileDocuments(content)
  if (parsed.length === 0) return {} as T
  return parsed[selectMainLockfileIndex(parsed)] as T
}

/**
 * Mutate the main workspace document of a pnpm lockfile while preserving any
 * leading pnpm 12+ packageManagerDependencies document.
 */
export function updatePnpmLockfile<T extends Record<string, unknown> = Record<string, unknown>>(
  content: string,
  mutate: (main: T) => void,
): string {
  const parsed = parseLockfileDocuments(content)
  if (parsed.length === 0) {
    const empty = {} as T
    mutate(empty)
    return stringify(empty)
  }
  mutate(parsed[selectMainLockfileIndex(parsed)] as T)
  return parsed.map((doc) => stringify(doc).trimEnd()).join("\n---\n") + "\n"
}
