import { createEditorPageHandlers } from "@browser-client/extension-sdk/editor"
import type { EditorAdapterRegistration } from "@browser-client/extension-sdk/editor"

// The template intentionally ships without a product or fixture adapter.
// An application adds reviewed registrations in this module when it needs one.
export const editorAdapters: readonly EditorAdapterRegistration[] = []
export const { editorIdentity, editorCommit, isRegisteredEditorTarget } = createEditorPageHandlers(editorAdapters)
