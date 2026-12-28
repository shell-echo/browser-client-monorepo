import type { PagePrivacyPolicyOptions } from "@browser-client/extension-sdk/page-policy"
import { webMatches, webOrigins } from "../bridge-policy.ts"
import { editorAdapters, editorCommit, editorIdentity, isRegisteredEditorTarget } from "./editor-adapters.ts"

/**
 * Single application-level Browser Agent policy assembly entry.
 * Downstream projects customize static site origins (`../bridge-policy.ts`),
 * reviewed editor adapters (`./editor-adapters.ts`), and page privacy hooks
 * (`privacyPolicyOptions` / `isProtectedTarget`) in one place.
 */
export const extensionAgentPolicy = {
  staticOrigins: webOrigins,
  staticMatches: webMatches,
  editorAdapters,
  editorIdentity,
  editorCommit,
  privacyPolicyOptions: {} satisfies PagePrivacyPolicyOptions,
  // Registered editors require explicit editor.* grants rather than general page reads, screenshots, snapshots, or waits.
  isProtectedTarget: (element: unknown) => element instanceof Element && isRegisteredEditorTarget(element),
} as const
