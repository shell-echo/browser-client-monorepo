import type { BrowserAgentCapability } from "./capabilities.mts"
import {
  browserActionLimits,
  BrowserAgentError,
  browserSnapshotLimits,
  formatSafeErrorSummary,
  isBrowserClickCoordinate,
  isBrowserElementTarget,
  isBrowserKey,
  isBrowserMaxElements,
  isBrowserNavigationUrl,
  isBrowserTabId,
  isBrowserWaitCondition,
} from "./capabilities.mts"
import { editorLimits, normalizedOriginPattern, validEditorReference, validEditorWriteInput } from "./editor.mts"

export type BrowserAgentToolName =
  | "browser_bridge_info"
  | "browser_workspace_get"
  | "browser_page_read"
  | "browser_page_observe"
  | "browser_page_click"
  | "browser_page_scroll"
  | "browser_page_type"
  | "browser_page_keypress"
  | "browser_page_navigate"
  | "browser_page_wait"
  | "browser_tabs_list"
  | "browser_tabs_focus"
  | "browser_tabs_open"
  | "browser_editor_state_read"
  | "browser_editor_selection_read"
  | "browser_editor_content_read"
  | "browser_editor_content_insert"
  | "browser_editor_content_replace"

export interface BrowserAgentJsonSchema {
  type: "object"
  properties: Record<string, Record<string, unknown>>
  required?: readonly string[]
  not?: Record<string, unknown>
  oneOf?: readonly Record<string, unknown>[]
  additionalProperties: false
}

export interface BrowserAgentToolDefinition {
  name: BrowserAgentToolName
  description: string
  capability?: BrowserAgentCapability
  method:
    | "bridge.info"
    | "workspace.get"
    | "page.read"
    | "page.observe"
    | "page.click"
    | "page.scroll"
    | "page.type"
    | "page.keypress"
    | "page.navigate"
    | "page.wait"
    | "tabs.list"
    | "tabs.focus"
    | "tabs.open"
    | "editor.state.read"
    | "editor.selection.read"
    | "editor.content.read"
    | "editor.content.insert"
    | "editor.content.replace"
  inputSchema: BrowserAgentJsonSchema
}

export interface BrowserAgentRequestOptions {
  signal?: AbortSignal
}

export type BrowserAgentRequest = (
  method: BrowserAgentToolDefinition["method"],
  params: Record<string, unknown>,
  options?: BrowserAgentRequestOptions,
) => Promise<unknown>

export interface BrowserAgentToolFilterOptions {
  /** Restrict exported tools to capabilities actually supported by the connected runtime (always retains capability-free `browser_bridge_info`). */
  capabilities?: readonly BrowserAgentCapability[]
}

export interface McpBrowserAgentTool {
  name: BrowserAgentToolName
  description: string
  inputSchema: BrowserAgentJsonSchema
}

export interface OpenAiBrowserAgentTool {
  type: "function"
  function: {
    name: BrowserAgentToolName
    description: string
    parameters: BrowserAgentJsonSchema
  }
}

export interface LangChainBrowserAgentTool {
  name: BrowserAgentToolName
  description: string
  schema: BrowserAgentJsonSchema
  invoke(input: unknown, options?: BrowserAgentRequestOptions): Promise<unknown>
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

const emptySchema = deepFreeze({
  type: "object",
  properties: Object.freeze({}),
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const elementTargetSchema = deepFreeze({
  type: "object",
  properties: {
    snapshotId: {
      type: "string",
      minLength: 8,
      maxLength: browserSnapshotLimits.maxSnapshotIdLength,
      pattern: "^[A-Za-z0-9_-]{8,64}$",
      description: "Snapshot identifier returned by browser_page_observe with includeSnapshot=true.",
    },
    ref: {
      type: "string",
      minLength: 2,
      maxLength: browserSnapshotLimits.maxRefLength,
      pattern: "^e[1-9][0-9]{0,4}$",
      description: "Element handle returned by the matching interactive snapshot (for example, e1).",
    },
  },
  required: ["snapshotId", "ref"],
  additionalProperties: false,
} as const)
const observeSchema = deepFreeze({
  type: "object",
  properties: {
    includeScreenshot: { type: "boolean", description: "Include a compressed viewport image when safe." },
    includeSnapshot: {
      type: "boolean",
      description: "Include a bounded interactive element snapshot with short ref handles (sensitive fields are omitted).",
    },
    maxElements: {
      type: "integer",
      minimum: 1,
      maximum: browserSnapshotLimits.maxElements,
      description: `Maximum number of visible interactive elements to include (1-${browserSnapshotLimits.maxElements}, default ${browserSnapshotLimits.defaultMaxElements}).`,
    },
  },
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const clickSchema = deepFreeze({
  type: "object",
  properties: {
    x: {
      type: "number",
      minimum: 0,
      maximum: browserActionLimits.clickCoordinate,
      description: "Viewport X coordinate. Provide either (x, y) or target, never both.",
    },
    y: {
      type: "number",
      minimum: 0,
      maximum: browserActionLimits.clickCoordinate,
      description: "Viewport Y coordinate. Provide either (x, y) or target, never both.",
    },
    target: elementTargetSchema,
    confirm: { type: "boolean", description: "Required for submit, send, purchase, delete and other high-impact controls." },
  },
  oneOf: [
    { required: ["x", "y"], not: { required: ["target"] } },
    { required: ["target"], not: { anyOf: [{ required: ["x"] }, { required: ["y"] }] } },
  ],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const scrollSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({
    deltaX: { type: "integer", minimum: -2000, maximum: 2000 },
    deltaY: { type: "integer", minimum: -2000, maximum: 2000 },
  }),
  required: ["deltaX", "deltaY"],
  not: Object.freeze({
    properties: Object.freeze({
      deltaX: { const: 0 },
      deltaY: { const: 0 },
    }),
    required: ["deltaX", "deltaY"],
  }),
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const typeSchema = deepFreeze({
  type: "object",
  properties: {
    text: {
      type: "string",
      maxLength: 4096,
      description: "Plain text up to 4096 UTF-16 code units.",
    },
    replace: { type: "boolean" },
    target: elementTargetSchema,
    confirm: {
      type: "boolean",
      description: "Required when focusing or typing into a control classified as high-impact.",
    },
  },
  required: ["text"],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const keypressSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({
    key: {
      type: "string",
      minLength: 1,
      maxLength: browserActionLimits.keyLength,
      pattern: "^[\\p{L}\\p{N}\\p{P}\\p{S} ]+$",
      description:
        "A key name or a character (up to 32 UTF-16 code units). Use letters, numbers, punctuation, symbols or spaces.",
    },
    confirm: { type: "boolean", description: "Required when Enter would submit a high-impact form." },
  }),
  required: ["key"],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
// Lexical URL pre-filter shared by navigate and tabs.open schemas; runtime
// isBrowserNavigationUrl() additionally enforces WHATWG URL host/IPv6 semantics.
const NAVIGATION_URL_PATTERN =
  "^[Hh][Tt][Tt][Pp][Ss]?://(?:\\[[0-9A-Fa-f:.]+\\]|[^\\s\\x00-\\x1f\\x7f-\\x9f@\\\\/?#:]+)(?::(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?(?:[/?#][^\\s\\x00-\\x1f\\x7f-\\x9f]*)?$"

const navigateSchema = deepFreeze({
  type: "object",
  properties: {
    url: {
      type: "string",
      format: "uri",
      maxLength: browserActionLimits.navigationUrlLength,
      pattern: NAVIGATION_URL_PATTERN,
      description:
        "An HTTP or HTTPS URL without embedded credentials, whitespace/control characters, empty ports, or port 0 / leading-zero ports (up to 2048 UTF-16 code units).",
    },
    confirm: {
      type: "boolean",
      const: true,
      description: "Navigation always requires explicit confirmation (must be true).",
    },
  },
  required: ["url", "confirm"],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const waitSchema = deepFreeze({
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["text", "ref"],
      description: "Wait for visible non-sensitive text ('text') or an observed element handle state ('ref').",
    },
    text: {
      type: "string",
      minLength: 1,
      maxLength: browserSnapshotLimits.maxWaitTextLength,
      pattern: "^(?=[\\s\\S]*\\S)[^\\u0000]*$",
      description: "Non-empty, non-whitespace visible text to wait for when kind='text' (up to 200 UTF-16 code units).",
    },
    present: {
      type: "boolean",
      description: "When kind='text', wait for text to appear (true, default) or disappear (false).",
    },
    snapshotId: {
      type: "string",
      minLength: 8,
      maxLength: browserSnapshotLimits.maxSnapshotIdLength,
      pattern: "^[A-Za-z0-9_-]{8,64}$",
      description: "Snapshot identifier when kind='ref'.",
    },
    ref: {
      type: "string",
      minLength: 2,
      maxLength: browserSnapshotLimits.maxRefLength,
      pattern: "^e[1-9][0-9]{0,4}$",
      description: "Element handle when kind='ref'.",
    },
    state: {
      type: "string",
      enum: ["detached", "enabled", "disabled"],
      description: "Target element state to wait for when kind='ref'.",
    },
    timeoutMs: {
      type: "integer",
      minimum: browserSnapshotLimits.minWaitMs,
      maximum: browserSnapshotLimits.maxWaitMs,
      description: `Bounded wait duration in milliseconds (${browserSnapshotLimits.minWaitMs}-${browserSnapshotLimits.maxWaitMs}, default ${browserSnapshotLimits.defaultWaitMs}).`,
    },
  },
  required: ["kind"],
  oneOf: [
    {
      properties: { kind: { const: "text" } },
      required: ["kind", "text"],
      not: { anyOf: [{ required: ["snapshotId"] }, { required: ["ref"] }, { required: ["state"] }] },
    },
    {
      properties: { kind: { const: "ref" } },
      required: ["kind", "snapshotId", "ref", "state"],
      not: { anyOf: [{ required: ["text"] }, { required: ["present"] }] },
    },
  ],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const referenceSchema = deepFreeze({
  type: "object",
  properties: {
    adapterId: { type: "string", minLength: 1, maxLength: 80, pattern: "^[a-z][a-z0-9._-]{0,79}$" },
    adapterVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    tabId: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    documentId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9_-]{1,128}$" },
    origin: {
      type: "string",
      format: "uri",
      maxLength: 256,
      pattern: normalizedOriginPattern,
      description: "Normalized lowercase HTTP or HTTPS origin matching URL.origin (no default, zero, or leading-zero ports).",
    },
    instanceId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9_-]{1,128}$" },
  },
  required: ["adapterId", "adapterVersion", "tabId", "documentId", "origin", "instanceId"],
  additionalProperties: false,
} as const)
const editorReadSchema = deepFreeze({
  type: "object",
  properties: { reference: referenceSchema },
  required: ["reference"],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)
const editorWriteSchema = deepFreeze({
  type: "object",
  properties: {
    reference: referenceSchema,
    content: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["text"] },
        value: {
          type: "string",
          maxLength: editorLimits.inputChars,
          pattern: "^[^\\u0000]*$",
          description: "Plain text up to 4096 UTF-16 code units without NUL characters.",
        },
      },
      required: ["format", "value"],
      additionalProperties: false,
    },
    expectedRevision: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
    expectedSelectionFingerprint: { type: "string", minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$" },
    confirm: {
      type: "boolean",
      const: true,
      description: "Must be true to request a separate confirmation in the extension.",
    },
  },
  required: ["reference", "content", "confirm"],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)

const tabsFocusSchema = Object.freeze({
  type: "object",
  properties: {
    tabId: {
      type: "integer",
      minimum: 0,
      maximum: 2_147_483_647,
      description: "Authorized tab ID previously returned by browser_tabs_list.",
    },
  },
  required: ["tabId"],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)

const tabsOpenSchema = Object.freeze({
  type: "object",
  properties: {
    url: {
      type: "string",
      format: "uri",
      minLength: 1,
      maxLength: browserActionLimits.navigationUrlLength,
      pattern: NAVIGATION_URL_PATTERN,
      description:
        "HTTP or HTTPS URL within an allowed origin (no credentials, whitespace/control characters, empty ports, or port 0 / leading-zero ports). Web sessions are restricted to their approved origin; new tabs do not inherit grants.",
    },
    active: {
      type: "boolean",
      description: "Whether to activate the newly opened tab. Defaults to true.",
    },
    confirm: {
      type: "boolean",
      const: true,
      description: "Must be true to open a new browser tab.",
    },
  },
  required: ["url", "confirm"],
  additionalProperties: false,
} satisfies BrowserAgentJsonSchema)

export const browserAgentToolDefinitions: readonly BrowserAgentToolDefinition[] = deepFreeze([
  {
    name: "browser_bridge_info",
    description: "Inspect the connected browser bridge version and execution context.",
    method: "bridge.info",
    inputSchema: emptySchema,
  },
  Object.freeze({
    name: "browser_workspace_get",
    description: "Read the bounded workspace value from the approved browser extension.",
    capability: "workspace.read",
    method: "workspace.get",
    inputSchema: emptySchema,
  }),
  Object.freeze({
    name: "browser_page_read",
    description: "Read the title, URL and current selection from the approved top-level document.",
    capability: "page.read",
    method: "page.read",
    inputSchema: emptySchema,
  }),
  Object.freeze({
    name: "browser_page_observe",
    description:
      "Observe the approved page viewport, scroll position, an optional interactive element snapshot with ref handles, and a compressed screenshot when no sensitive fields are present.",
    capability: "page.observe",
    method: "page.observe",
    inputSchema: observeSchema,
  }),
  Object.freeze({
    name: "browser_page_click",
    description:
      "Click a viewport coordinate or an observed element ref target in the approved page. High-impact controls require confirm=true.",
    capability: "page.click",
    method: "page.click",
    inputSchema: clickSchema,
  }),
  Object.freeze({
    name: "browser_page_scroll",
    description: "Scroll the approved page by bounded viewport deltas.",
    capability: "page.scroll",
    method: "page.scroll",
    inputSchema: scrollSchema,
  }),
  Object.freeze({
    name: "browser_page_type",
    description:
      "Type into the currently focused non-sensitive text field or focus and type into an observed element ref target in the approved page.",
    capability: "page.type",
    method: "page.type",
    inputSchema: typeSchema,
  }),
  Object.freeze({
    name: "browser_page_keypress",
    description: "Dispatch a bounded keyboard key to the focused approved page control.",
    capability: "page.keypress",
    method: "page.keypress",
    inputSchema: keypressSchema,
  }),
  Object.freeze({
    name: "browser_page_navigate",
    description: "Navigate the approved tab to an allowed origin; confirm=true is mandatory and web sessions stay same-origin.",
    capability: "page.navigate",
    method: "page.navigate",
    inputSchema: navigateSchema,
  }),
  Object.freeze({
    name: "browser_page_wait",
    description:
      "Wait up to 5 seconds for non-sensitive visible text or an observed element ref state change in the approved document.",
    capability: "page.wait",
    method: "page.wait",
    inputSchema: waitSchema,
  }),
  Object.freeze({
    name: "browser_tabs_list",
    description:
      "List bounded summaries (tabId, origin, truncated title, active) for tabs within the caller's authorized origin policy.",
    capability: "tabs.read",
    method: "tabs.list",
    inputSchema: emptySchema,
  }),
  Object.freeze({
    name: "browser_tabs_focus",
    description: "Focus an existing browser tab within the caller's authorized origin policy.",
    capability: "tabs.control",
    method: "tabs.focus",
    inputSchema: tabsFocusSchema,
  }),
  Object.freeze({
    name: "browser_tabs_open",
    description:
      "Open a new browser tab within an allowed origin; confirm=true is mandatory and the new tab does not inherit existing grants.",
    capability: "tabs.control",
    method: "tabs.open",
    inputSchema: tabsOpenSchema,
  }),
  Object.freeze({
    name: "browser_editor_state_read",
    description: "Read the registered editor state for the approved document.",
    capability: "editor.state.read",
    method: "editor.state.read",
    inputSchema: Object.freeze({ ...editorReadSchema, required: [] }),
  }),
  Object.freeze({
    name: "browser_editor_selection_read",
    description: "Read the bounded selection from the registered editor.",
    capability: "editor.selection.read",
    method: "editor.selection.read",
    inputSchema: editorReadSchema,
  }),
  Object.freeze({
    name: "browser_editor_content_read",
    description: "Read bounded content from a separately approved editor with a revision and fingerprint.",
    capability: "editor.content.read",
    method: "editor.content.read",
    inputSchema: editorReadSchema,
  }),
  Object.freeze({
    name: "browser_editor_content_insert",
    description:
      "Insert bounded plain text after user confirmation in the extension. Reread on conflict or an unknown result. This tool never retries.",
    capability: "editor.content.insert",
    method: "editor.content.insert",
    inputSchema: editorWriteSchema,
  }),
  Object.freeze({
    name: "browser_editor_content_replace",
    description:
      "Replace the registered selection with bounded plain text after user confirmation and a revision check. Reread on conflict or an unknown result. This tool never retries.",
    capability: "editor.content.replace",
    method: "editor.content.replace",
    inputSchema: Object.freeze({ ...editorWriteSchema, required: [...editorWriteSchema.required, "expectedRevision"] }),
  }),
])

export class BrowserAgentToolError extends BrowserAgentError<"UNKNOWN_TOOL" | "INVALID_INPUT"> {
  constructor(code: "UNKNOWN_TOOL" | "INVALID_INPUT", message: string) {
    super(code, message)
    this.name = "BrowserAgentToolError"
  }
}

function definition(name: string) {
  const value = browserAgentToolDefinitions.find((item) => item.name === name)
  if (!value) throw new BrowserAgentToolError("UNKNOWN_TOOL", `Unknown browser Agent tool: ${name}`)
  return value
}

function objectInput(input: unknown): Record<string, unknown> {
  if (input === undefined) return {}
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new BrowserAgentToolError("INVALID_INPUT", "Browser Agent tool input must be an object")
  const proto = Object.getPrototypeOf(input)
  if (proto !== Object.prototype && proto !== null)
    throw new BrowserAgentToolError("INVALID_INPUT", "Browser Agent tool input must be a plain object")
  return input as Record<string, unknown>
}
function exact(input: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(input).every((key) => allowed.includes(key))
}
function validateInput(item: BrowserAgentToolDefinition, input: unknown): Record<string, unknown> {
  const value = objectInput(input)
  switch (item.name) {
    case "browser_bridge_info":
    case "browser_workspace_get":
    case "browser_page_read":
    case "browser_tabs_list":
      if (Object.keys(value).length)
        throw new BrowserAgentToolError("INVALID_INPUT", "This browser Agent tool does not accept parameters")
      break
    case "browser_page_observe":
      if (
        !exact(value, ["includeScreenshot", "includeSnapshot", "maxElements"]) ||
        (value.includeScreenshot !== undefined && typeof value.includeScreenshot !== "boolean") ||
        (value.includeSnapshot !== undefined && typeof value.includeSnapshot !== "boolean") ||
        (value.maxElements !== undefined && !isBrowserMaxElements(value.maxElements))
      )
        throw new BrowserAgentToolError("INVALID_INPUT", "Invalid observation options")
      break
    case "browser_page_click": {
      const hasCoords = value.x !== undefined || value.y !== undefined
      const hasTarget = value.target !== undefined
      const validCoords = hasCoords && !hasTarget && isBrowserClickCoordinate(value.x) && isBrowserClickCoordinate(value.y)
      const validTarget = hasTarget && !hasCoords && isBrowserElementTarget(value.target)
      if (
        !exact(value, ["x", "y", "target", "confirm"]) ||
        (!validCoords && !validTarget) ||
        (value.confirm !== undefined && typeof value.confirm !== "boolean")
      )
        throw new BrowserAgentToolError("INVALID_INPUT", "Provide either valid click coordinates or an element ref target")
      break
    }
    case "browser_page_scroll":
      if (
        !exact(value, ["deltaX", "deltaY"]) ||
        !Number.isSafeInteger(value.deltaX) ||
        !Number.isSafeInteger(value.deltaY) ||
        (Number(value.deltaX) === 0 && Number(value.deltaY) === 0) ||
        Math.abs(Number(value.deltaX)) > 2000 ||
        Math.abs(Number(value.deltaY)) > 2000
      )
        throw new BrowserAgentToolError("INVALID_INPUT", "Invalid scroll delta")
      break
    case "browser_page_type":
      if (
        !exact(value, ["text", "replace", "target", "confirm"]) ||
        typeof value.text !== "string" ||
        value.text.length > 4096 ||
        (value.replace !== undefined && typeof value.replace !== "boolean") ||
        (value.target !== undefined && !isBrowserElementTarget(value.target)) ||
        (value.confirm !== undefined && typeof value.confirm !== "boolean")
      )
        throw new BrowserAgentToolError("INVALID_INPUT", "Invalid text input")
      break
    case "browser_page_keypress":
      if (
        !exact(value, ["key", "confirm"]) ||
        !isBrowserKey(value.key) ||
        (value.confirm !== undefined && typeof value.confirm !== "boolean")
      )
        throw new BrowserAgentToolError("INVALID_INPUT", "Invalid keypress")
      break
    case "browser_page_navigate":
      if (!exact(value, ["url", "confirm"]) || !isBrowserNavigationUrl(value.url))
        throw new BrowserAgentToolError("INVALID_INPUT", "Use an HTTP or HTTPS URL without embedded credentials")
      if (value.confirm !== true) throw new BrowserAgentToolError("INVALID_INPUT", "Navigation requires confirm=true")
      break
    case "browser_page_wait":
      if (!isBrowserWaitCondition(value)) throw new BrowserAgentToolError("INVALID_INPUT", "Invalid wait condition")
      break
    case "browser_tabs_focus":
      if (!exact(value, ["tabId"]) || !isBrowserTabId(value.tabId))
        throw new BrowserAgentToolError("INVALID_INPUT", "Invalid tab ID")
      break
    case "browser_tabs_open":
      if (
        !exact(value, ["url", "active", "confirm"]) ||
        !isBrowserNavigationUrl(value.url) ||
        (value.active !== undefined && typeof value.active !== "boolean")
      )
        throw new BrowserAgentToolError("INVALID_INPUT", "Use an HTTP or HTTPS URL without embedded credentials")
      if (value.confirm !== true) throw new BrowserAgentToolError("INVALID_INPUT", "Opening a tab requires confirm=true")
      break
    case "browser_editor_state_read":
      // A subsequent state read accepts the same reference as other reads; undefined is treated as omitted.
      if (!exact(value, ["reference"]) || (value.reference !== undefined && !validEditorReference(value.reference)))
        throw new BrowserAgentToolError("INVALID_INPUT", "Invalid editor reference")
      break
    case "browser_editor_selection_read":
    case "browser_editor_content_read":
      if (!exact(value, ["reference"]) || !validEditorReference(value.reference))
        throw new BrowserAgentToolError("INVALID_INPUT", "An editor reference is required")
      break
    case "browser_editor_content_insert":
    case "browser_editor_content_replace":
      if (!validEditorWriteInput(value, item.name === "browser_editor_content_replace"))
        throw new BrowserAgentToolError("INVALID_INPUT", "Invalid editor write input")
      break
  }
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

function filteredDefinitions(options?: BrowserAgentToolFilterOptions): readonly BrowserAgentToolDefinition[] {
  if (!options?.capabilities) return browserAgentToolDefinitions
  const allowed = new Set<BrowserAgentCapability>(options.capabilities)
  return browserAgentToolDefinitions.filter((item) => item.capability === undefined || allowed.has(item.capability))
}

export function createMcpBrowserAgentTools(options?: BrowserAgentToolFilterOptions): readonly McpBrowserAgentTool[] {
  return filteredDefinitions(options).map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema: structuredClone(inputSchema),
  }))
}

function toOpenAiParameters(schema: BrowserAgentJsonSchema): BrowserAgentJsonSchema {
  // OpenAI function calling rejects top-level JSON Schema combinators (`oneOf`, `not`).
  // Preserve `type: "object"`, `properties`, `required`, and `additionalProperties: false`
  // while runtime `validateInput()` continues enforcing exact mutual exclusion.
  const copy = structuredClone(schema)
  delete copy.oneOf
  delete copy.not
  return copy
}

export function createOpenAiBrowserAgentTools(options?: BrowserAgentToolFilterOptions): readonly OpenAiBrowserAgentTool[] {
  return filteredDefinitions(options).map(({ name, description, inputSchema }) => ({
    type: "function",
    function: { name, description, parameters: toOpenAiParameters(inputSchema) },
  }))
}

export function createLangChainBrowserAgentTools(
  request: BrowserAgentRequest,
  options?: BrowserAgentToolFilterOptions,
): readonly LangChainBrowserAgentTool[] {
  return filteredDefinitions(options).map((item) => ({
    name: item.name,
    description: item.description,
    schema: structuredClone(item.inputSchema),
    async invoke(input, callOptions) {
      return request(item.method, validateInput(item, input), callOptions)
    },
  }))
}

export async function invokeBrowserAgentTool(
  request: BrowserAgentRequest,
  name: string,
  input: unknown = {},
  options?: BrowserAgentRequestOptions,
) {
  const item = definition(name)
  return request(item.method, validateInput(item, input), options)
}

export interface McpJsonRpcRequest {
  jsonrpc: "2.0"
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface McpJsonRpcResponse {
  jsonrpc: "2.0"
  id: string | number | null
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

export interface McpBrowserAgentServerOptions extends BrowserAgentToolFilterOptions {
  name?: string
  version?: string
  protocolVersion?: string
}

export const mcpJsonRpcLimits = Object.freeze({
  maxMessageBytes: 131_072,
  /** Response budget includes 16 KiB of JSON-RPC / MCP content framing headroom above the 128 KiB bridge payload cap. */
  maxResponseBytes: 147_456,
  maxDepth: 12,
  maxNodes: 4_096,
  maxMethodLength: 64,
  maxToolNameLength: 64,
  maxIdLength: 128,
})

function snapshotBoundedMcpJson(
  value: unknown,
  maxBytes: number = mcpJsonRpcLimits.maxMessageBytes,
  options?: { omitUndefinedProperties?: boolean },
): { ok: true; value: unknown } | { ok: false; reason: "too-large" | "invalid" } {
  const omitUndefined = options?.omitUndefinedProperties === true
  try {
    let nodes = 0
    let budget = 0
    const seen = new Map<object, { state: "visiting" } | { state: "done"; value: unknown }>()
    const charge = (chars: number): boolean => {
      budget += chars
      return budget <= maxBytes
    }
    const cloneClean = (
      item: unknown,
      depth: number,
    ): { ok: true; value: unknown } | { ok: false; reason: "too-large" | "invalid" } => {
      if (++nodes > mcpJsonRpcLimits.maxNodes || depth > mcpJsonRpcLimits.maxDepth) return { ok: false, reason: "too-large" }
      if (typeof item === "string")
        return item.length <= maxBytes && charge(item.length + 2)
          ? { ok: true, value: item }
          : { ok: false, reason: "too-large" }
      if (item === null || typeof item === "boolean")
        return charge(5) ? { ok: true, value: item } : { ok: false, reason: "too-large" }
      if (typeof item === "number")
        return !Number.isFinite(item)
          ? { ok: false, reason: "invalid" }
          : charge(24)
            ? { ok: true, value: item }
            : { ok: false, reason: "too-large" }
      if (Array.isArray(item)) {
        if (item.length > mcpJsonRpcLimits.maxNodes || !charge(2)) return { ok: false, reason: "too-large" }
        const out: unknown[] = []
        for (let i = 0; i < item.length; i++) {
          if (!charge(1)) return { ok: false, reason: "too-large" }
          const child = cloneClean(item[i], depth + 1)
          if (!child.ok) return child
          out.push(child.value)
        }
        return { ok: true, value: out }
      }
      if (!item || typeof item !== "object") return { ok: false, reason: "invalid" }
      const rec = item as Record<string, unknown>
      const keys = Object.keys(rec)
      if (keys.length > mcpJsonRpcLimits.maxNodes || !charge(2)) return { ok: false, reason: "too-large" }
      const out: Record<string, unknown> = {}
      for (const key of keys) {
        if (!charge(key.length + 4)) return { ok: false, reason: "too-large" }
        const child = cloneClean(rec[key], depth + 1)
        if (!child.ok) return child
        out[key] = child.value
      }
      return { ok: true, value: out }
    }
    const clone = (
      item: unknown,
      depth: number,
    ): { ok: true; value: unknown } | { ok: false; reason: "too-large" | "invalid" } => {
      if (++nodes > mcpJsonRpcLimits.maxNodes || depth > mcpJsonRpcLimits.maxDepth) return { ok: false, reason: "too-large" }
      if (typeof item === "string")
        return item.length <= maxBytes && charge(item.length + 2)
          ? { ok: true, value: item }
          : { ok: false, reason: "too-large" }
      if (item === null || typeof item === "boolean")
        return charge(5) ? { ok: true, value: item } : { ok: false, reason: "too-large" }
      if (typeof item === "number")
        return !Number.isFinite(item)
          ? { ok: false, reason: "invalid" }
          : charge(24)
            ? { ok: true, value: item }
            : { ok: false, reason: "too-large" }
      if (typeof item === "object") {
        const prior = seen.get(item)
        if (prior) {
          if (prior.state === "visiting") return { ok: false, reason: "invalid" }
          nodes--
          return cloneClean(prior.value, depth)
        }
      }
      if (Array.isArray(item)) {
        const length = item.length
        if (!Number.isSafeInteger(length) || length < 0) return { ok: false, reason: "invalid" }
        if (length > mcpJsonRpcLimits.maxNodes || !charge(2)) return { ok: false, reason: "too-large" }
        const ownKeys = Reflect.ownKeys(item)
        if (ownKeys.length !== length + 1) return { ok: false, reason: "invalid" }
        const ownKeySet = new Set<PropertyKey>(ownKeys)
        if (ownKeySet.size !== length + 1 || !ownKeySet.has("length")) return { ok: false, reason: "invalid" }
        // Validate the exact own-key set and every index descriptor BEFORE invoking any getter.
        const descs: PropertyDescriptor[] = []
        for (let i = 0; i < length; i++) {
          const indexKey = String(i)
          if (!ownKeySet.has(indexKey)) return { ok: false, reason: "invalid" }
          const desc = Object.getOwnPropertyDescriptor(item, indexKey)
          if (!desc || !desc.enumerable) return { ok: false, reason: "invalid" }
          descs.push(desc)
        }
        seen.set(item, { state: "visiting" })
        const out: unknown[] = []
        for (let i = 0; i < length; i++) {
          if (!charge(1)) return { ok: false, reason: "too-large" }
          const desc = descs[i]
          const rawChild = desc.get ? Reflect.apply(desc.get, item, []) : desc.value
          const child = clone(rawChild, depth + 1)
          if (!child.ok) return child
          out.push(child.value)
        }
        seen.set(item, { state: "done", value: out })
        return { ok: true, value: out }
      }
      if (!item || typeof item !== "object" || Object.getPrototypeOf(item) !== Object.prototype)
        return { ok: false, reason: "invalid" }
      const ownKeys = Reflect.ownKeys(item)
      if (ownKeys.length > mcpJsonRpcLimits.maxNodes || !charge(2)) return { ok: false, reason: "too-large" }
      // Validate every own key and descriptor BEFORE invoking any getter so getters cannot rewrite hidden flags.
      const entries: Array<[string, PropertyDescriptor]> = []
      for (const ownKey of ownKeys) {
        if (typeof ownKey !== "string" || ["__proto__", "constructor", "prototype"].includes(ownKey))
          return { ok: false, reason: "invalid" }
        const desc = Object.getOwnPropertyDescriptor(item, ownKey)
        if (!desc || !desc.enumerable) return { ok: false, reason: "invalid" }
        entries.push([ownKey, desc])
      }
      seen.set(item, { state: "visiting" })
      const out: Record<string, unknown> = {}
      for (const [ownKey, desc] of entries) {
        const rawChild = desc.get ? Reflect.apply(desc.get, item, []) : desc.value
        if (omitUndefined && rawChild === undefined) continue
        if (ownKey.length > maxBytes || !charge(ownKey.length + 4)) return { ok: false, reason: "too-large" }
        const child = clone(rawChild, depth + 1)
        if (!child.ok) return child
        out[ownKey] = child.value
      }
      seen.set(item, { state: "done", value: out })
      return { ok: true, value: out }
    }
    const result = clone(value, 0)
    if (!result.ok) return result
    if (new TextEncoder().encode(JSON.stringify(result.value)).length > maxBytes) return { ok: false, reason: "too-large" }
    return result
  } catch {
    return { ok: false, reason: "invalid" }
  }
}

function validMcpBase64Payload(payload: string): boolean {
  if (payload.length === 0 || payload.length % 4 !== 0) return false
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/.test(payload)
}

function projectMcpObservationMetadata(obs: Record<string, unknown>): Record<string, unknown> {
  const metadata: Record<string, unknown> = {}
  const rawPage = obs.page
  if (rawPage && typeof rawPage === "object" && !Array.isArray(rawPage)) {
    const p = rawPage as Record<string, unknown>
    const page: Record<string, unknown> = {}
    if (typeof p.title === "string") page.title = p.title
    if (typeof p.url === "string") page.url = p.url
    if (typeof p.selection === "string") page.selection = p.selection
    if (Object.keys(page).length > 0) metadata.page = page
  }
  const rawViewport = obs.viewport
  if (rawViewport && typeof rawViewport === "object" && !Array.isArray(rawViewport)) {
    const vp = rawViewport as Record<string, unknown>
    const viewport: Record<string, unknown> = {}
    if (typeof vp.width === "number" && Number.isFinite(vp.width)) viewport.width = vp.width
    if (typeof vp.height === "number" && Number.isFinite(vp.height)) viewport.height = vp.height
    if (typeof vp.scrollX === "number" && Number.isFinite(vp.scrollX)) viewport.scrollX = vp.scrollX
    if (typeof vp.scrollY === "number" && Number.isFinite(vp.scrollY)) viewport.scrollY = vp.scrollY
    if (typeof vp.devicePixelRatio === "number" && Number.isFinite(vp.devicePixelRatio))
      viewport.devicePixelRatio = vp.devicePixelRatio
    if (Object.keys(viewport).length > 0) metadata.viewport = viewport
  }
  if (typeof obs.sensitiveFields === "boolean") metadata.sensitiveFields = obs.sensitiveFields
  if (
    obs.screenshotSuppressedReason === "sensitive-fields" ||
    obs.screenshotSuppressedReason === "unavailable" ||
    obs.screenshotSuppressedReason === "too-large"
  )
    metadata.screenshotSuppressedReason = obs.screenshotSuppressedReason
  const rawSnap = obs.snapshot
  if (rawSnap && typeof rawSnap === "object" && !Array.isArray(rawSnap)) {
    const s = rawSnap as Record<string, unknown>
    const snap: Record<string, unknown> = {}
    if (typeof s.snapshotId === "string") snap.snapshotId = s.snapshotId
    if (typeof s.truncated === "boolean") snap.truncated = s.truncated
    if (typeof s.suppressedCount === "number" && Number.isSafeInteger(s.suppressedCount) && s.suppressedCount >= 0)
      snap.suppressedCount = s.suppressedCount
    if (Array.isArray(s.elements)) {
      const elements: Array<Record<string, unknown>> = []
      for (const item of s.elements) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue
        const el = item as Record<string, unknown>
        const projected: Record<string, unknown> = {}
        if (typeof el.ref === "string") projected.ref = el.ref
        if (typeof el.role === "string") projected.role = el.role
        if (typeof el.name === "string") projected.name = el.name
        if (el.bounds && typeof el.bounds === "object" && !Array.isArray(el.bounds)) {
          const b = el.bounds as Record<string, unknown>
          if (
            typeof b.x === "number" &&
            Number.isFinite(b.x) &&
            typeof b.y === "number" &&
            Number.isFinite(b.y) &&
            typeof b.width === "number" &&
            Number.isFinite(b.width) &&
            typeof b.height === "number" &&
            Number.isFinite(b.height)
          )
            projected.bounds = { x: b.x, y: b.y, width: b.width, height: b.height }
        }
        if (typeof el.disabled === "boolean") projected.disabled = el.disabled
        if (typeof el.checked === "boolean") projected.checked = el.checked
        if (typeof el.focused === "boolean") projected.focused = el.focused
        if (typeof el.requiresConfirmation === "boolean") projected.requiresConfirmation = el.requiresConfirmation
        if (Object.keys(projected).length > 0) elements.push(projected)
      }
      snap.elements = elements
    }
    if (Object.keys(snap).length > 0) metadata.snapshot = snap
  }
  return metadata
}

function buildMcpToolContent(
  toolName: string,
  result: unknown,
  options?: { suppressScreenshot?: boolean },
): Array<Record<string, unknown>> {
  if (toolName === "browser_page_observe") {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return [{ type: "text", text: "{}" }]
    }
    const obs = result as Record<string, unknown>
    const metadata = projectMcpObservationMetadata(obs)
    const suppressShot =
      options?.suppressScreenshot === true ||
      (obs.sensitiveFields !== undefined && obs.sensitiveFields !== false) ||
      obs.screenshotSuppressedReason !== undefined
    const shot = suppressShot ? undefined : obs.screenshot
    if (shot && typeof shot === "object" && !Array.isArray(shot)) {
      const shotRec = shot as Record<string, unknown>
      const rawDataUrl = shotRec.dataUrl
      const dataUrl = typeof rawDataUrl === "string" ? rawDataUrl : ""
      const match = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
      const shotMeta: Record<string, unknown> = {}
      if (
        typeof shotRec.width === "number" &&
        Number.isSafeInteger(shotRec.width) &&
        shotRec.width >= 1 &&
        shotRec.width <= 8_192
      )
        shotMeta.width = shotRec.width
      if (
        typeof shotRec.height === "number" &&
        Number.isSafeInteger(shotRec.height) &&
        shotRec.height >= 1 &&
        shotRec.height <= 8_192
      )
        shotMeta.height = shotRec.height
      if (
        typeof shotRec.pixelRatio === "number" &&
        Number.isFinite(shotRec.pixelRatio) &&
        shotRec.pixelRatio > 0 &&
        shotRec.pixelRatio <= 8
      )
        shotMeta.pixelRatio = shotRec.pixelRatio
      if (shotRec.mimeType === "image/jpeg" || shotRec.mimeType === "image/png") shotMeta.mimeType = shotRec.mimeType
      if (Object.keys(shotMeta).length > 0) metadata.screenshot = shotMeta
      if (match && validMcpBase64Payload(match[2]) && shotMeta.mimeType === match[1]) {
        const [, mimeType, base64Data] = match
        return [
          { type: "text", text: JSON.stringify(metadata) },
          { type: "image", data: base64Data, mimeType },
        ]
      }
    }
    return [{ type: "text", text: JSON.stringify(metadata) }]
  }
  const serialized = JSON.stringify(result)
  return [{ type: "text", text: typeof serialized === "string" ? serialized : "null" }]
}

function isRpcId(value: unknown): value is string | number | null {
  return (
    value === null ||
    (typeof value === "string" && value.length <= mcpJsonRpcLimits.maxIdLength) ||
    (typeof value === "number" && Number.isSafeInteger(value))
  )
}

/**
 * Dependency-free single-request MCP JSON-RPC 2.0 handler backed by the shared
 * Browser Agent tool catalog. Batch array requests are explicitly rejected to
 * match newer MCP specification revisions. External hosts (stdio / Native
 * Messaging / IDE) wire their own transport while keeping all validation and
 * authorization in the extension broker.
 */
export function createMcpBrowserAgentServer(request: BrowserAgentRequest, options: McpBrowserAgentServerOptions = {}) {
  const serverInfo = {
    name: options.name ?? "browser-client-agent",
    version: options.version ?? "0.1.0",
  }
  const protocolVersion = options.protocolVersion ?? "2024-11-05"
  const filterOptions = options.capabilities ? { capabilities: Object.freeze([...options.capabilities]) } : undefined
  const enabledToolNames = new Set(filteredDefinitions(filterOptions).map((item) => item.name))

  function finalize(response: McpJsonRpcResponse): McpJsonRpcResponse {
    const snap = snapshotBoundedMcpJson(response, mcpJsonRpcLimits.maxResponseBytes)
    if (snap.ok) return snap.value as McpJsonRpcResponse
    const safeId = isRpcId(response.id) ? response.id : null
    return { jsonrpc: "2.0", id: safeId, error: { code: -32603, message: "Response exceeds size limit" } }
  }

  async function handleMessage(
    rawMessage: unknown,
    callOptions?: BrowserAgentRequestOptions,
  ): Promise<McpJsonRpcResponse | null> {
    const msgSnap = snapshotBoundedMcpJson(rawMessage)
    if (!msgSnap.ok) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } }
    }
    const message = msgSnap.value
    if (Array.isArray(message)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "JSON-RPC batch requests are not supported" },
      }
    }
    if (!message || typeof message !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } }
    }
    const raw = message as Record<string, unknown>
    const hasId = Object.hasOwn(raw, "id") && raw.id !== undefined
    const id = hasId && isRpcId(raw.id) ? raw.id : null
    if (
      raw.jsonrpc !== "2.0" ||
      typeof raw.method !== "string" ||
      raw.method.length === 0 ||
      raw.method.length > mcpJsonRpcLimits.maxMethodLength ||
      (hasId && !isRpcId(raw.id))
    ) {
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid JSON-RPC request" } }
    }
    if (!hasId) {
      // Notifications never receive a JSON-RPC response.
      return null
    }
    switch (raw.method) {
      case "initialize":
        return finalize({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo,
          },
        })
      case "ping":
        return finalize({ jsonrpc: "2.0", id, result: {} })
      case "tools/list":
        return finalize({ jsonrpc: "2.0", id, result: { tools: createMcpBrowserAgentTools(filterOptions) } })
      case "tools/call": {
        const params = raw.params
        if (!params || typeof params !== "object" || Array.isArray(params)) {
          return finalize({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid tools/call parameters" } })
        }
        const record = params as Record<string, unknown>
        if (
          typeof record.name !== "string" ||
          record.name.length === 0 ||
          record.name.length > mcpJsonRpcLimits.maxToolNameLength
        ) {
          return finalize({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid tool name" } })
        }
        try {
          const item = definition(record.name)
          if (!enabledToolNames.has(item.name)) {
            return finalize({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ code: "UNSUPPORTED", message: `Tool ${item.name} is not enabled for this runtime` }),
                  },
                ],
                isError: true,
              },
            })
          }
          const rawArgs = record.arguments ?? {}
          const suppressScreenshot =
            item.name === "browser_page_observe" &&
            rawArgs !== null &&
            typeof rawArgs === "object" &&
            !Array.isArray(rawArgs) &&
            (rawArgs as Record<string, unknown>).includeScreenshot === false
          const rawResult = await invokeBrowserAgentTool(request, item.name, rawArgs, callOptions)
          const resultSnap = snapshotBoundedMcpJson(rawResult, mcpJsonRpcLimits.maxResponseBytes, {
            omitUndefinedProperties: true,
          })
          if (!resultSnap.ok) {
            const errorBody =
              resultSnap.reason === "too-large"
                ? { code: "PAYLOAD_TOO_LARGE", message: "Tool response exceeds size limit" }
                : { code: "INTERNAL", message: "Browser Agent tool failed" }
            return finalize({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(errorBody) }],
                isError: true,
              },
            })
          }
          const okResponse: McpJsonRpcResponse = {
            jsonrpc: "2.0",
            id,
            result: {
              content: buildMcpToolContent(item.name, resultSnap.value, { suppressScreenshot }),
              isError: false,
            },
          }
          const okSnap = snapshotBoundedMcpJson(okResponse, mcpJsonRpcLimits.maxResponseBytes)
          if (okSnap.ok) return okSnap.value as McpJsonRpcResponse
          return finalize({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ code: "PAYLOAD_TOO_LARGE", message: "Tool response exceeds size limit" }),
                },
              ],
              isError: true,
            },
          })
        } catch (error) {
          const summary = formatSafeErrorSummary(error)
          return finalize({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(summary) }],
              isError: true,
            },
          })
        }
      }
      default:
        return finalize({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } })
    }
  }

  return {
    handleMessage,
    listTools: () => createMcpBrowserAgentTools(filterOptions),
  }
}
