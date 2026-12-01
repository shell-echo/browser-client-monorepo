/* eslint-disable no-restricted-globals */
import assert from "node:assert/strict"
import type { BrowserContext, Page } from "playwright"
import type { Until } from "./contracts.mts"
import type { Capability } from "../../packages/extension-sdk/src/protocol.mts"

export async function verifyEditorBridge(context: BrowserContext, options: Page, fixtureOrigin: string, until: Until) {
  const site = await context.newPage()
  const extensionId = new URL(options.url()).hostname
  const field = site.getByRole("textbox", { name: "Draft" })
  const confirmation = (preview: string) =>
    options
      .getByRole("region", { name: "Pending editor write", exact: true })
      .filter({ has: options.getByText(preview, { exact: true }) })
      .getByRole("button", { name: "Confirm editor write", exact: true })
  const confirmed = async (preview: string) => {
    const button = confirmation(preview)
    await button.click({ timeout: 7_000 })
    await button.waitFor({ state: "hidden", timeout: 7_000 })
  }
  const connect = async () => {
    await site.goto(new URL("/editor", fixtureOrigin).href)
    await site.evaluate((id) => window.__bridgeTest!.connect(id), extensionId)
  }
  async function grant(capabilities: Capability[]) {
    await site.evaluate(
      (capabilities) => window.__bridgeTest!.client!.request("access.request", { capabilities }),
      capabilities,
    )
    await options.getByRole("button", { name: "Allow this page", exact: true }).click()
    await until(
      () =>
        site.evaluate((capabilities) => capabilities.every((item) => window.__bridgeTest!.access.includes(item)), capabilities),
      "Editor access approval",
    )
  }
  const state = () => site.evaluate(() => window.__bridgeTest!.client!.request("editor.state.read", {}))
  const selection = async () => {
    const { reference } = await state()
    return site.evaluate((reference) => window.__bridgeTest!.client!.request("editor.selection.read", { reference }), reference)
  }
  const requestWrite = (input: {
    text: string
    selection: Awaited<ReturnType<typeof selection>>
    method: "editor.content.insert" | "editor.content.replace"
  }) =>
    site.evaluate(async ({ text, selection, method }) => {
      try {
        const value = await window.__bridgeTest!.client!.request(method, {
          reference: selection.reference,
          content: { format: "text", value: text },
          expectedRevision: selection.documentRevision,
          expectedSelectionFingerprint: selection.fingerprint,
          confirm: true,
        })
        return { revision: value.revision }
      } catch (error) {
        return { code: (error as { code: string }).code }
      }
    }, input)
  try {
    await connect()
    await assert.rejects(state(), /Approve this capability/)
    await grant(["editor.state.read", "editor.selection.read"])
    const initial = await state()
    assert.equal(initial.ready, true)
    assert.equal(
      await site.evaluate(async (reference) => {
        try {
          await window.__bridgeTest!.client!.request("editor.content.read", { reference })
          return "unexpected"
        } catch (error) {
          return (error as { code: string }).code
        }
      }, initial.reference),
      "NOT_AUTHORIZED",
    )
    await field.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(6, 10))
    const selected = await selection()
    assert.equal(selected.text, "beta")
    await grant([
      "editor.state.read",
      "editor.selection.read",
      "editor.content.read",
      "editor.content.insert",
      "editor.content.replace",
    ])
    const content = await site.evaluate(
      (reference) => window.__bridgeTest!.client!.request("editor.content.read", { reference }),
      initial.reference,
    )
    assert.equal(content.text, "Alpha beta gamma")
    const pending = requestWrite({ text: "BETA", selection: selected, method: "editor.content.replace" })
    await confirmation("BETA").waitFor({ timeout: 7_000 })
    assert.equal(await field.inputValue(), "Alpha beta gamma")
    await confirmed("BETA")
    const replaced = await pending
    assert.equal(await field.inputValue(), "Alpha BETA gamma")
    assert.equal(replaced.revision, (await state()).revision, replaced.code)
    const insertion = requestWrite({ text: "!", selection: await selection(), method: "editor.content.insert" })
    await confirmed("!")
    const inserted = await insertion
    assert.equal(inserted.revision, (await state()).revision, inserted.code)
    assert.equal(await field.inputValue(), "Alpha BETA! gamma")

    const staleSelection = await selection()
    const conflict = requestWrite({ text: "Reject stale draft", selection: staleSelection, method: "editor.content.replace" })
    await confirmation("Reject stale draft").waitFor({ timeout: 7_000 })
    await field.fill("Human edit survives")
    await confirmed("Reject stale draft")
    assert.equal((await conflict).code, "REVISION_CONFLICT")
    assert.equal(await field.inputValue(), "Human edit survives")

    const staleRange = await selection()
    const rangeConflict = requestWrite({ text: "Reject stale range", selection: staleRange, method: "editor.content.replace" })
    await confirmation("Reject stale range").waitFor({ timeout: 7_000 })
    await field.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(1, 5))
    await confirmed("Reject stale range")
    assert.equal((await rangeConflict).code, "SELECTION_CONFLICT")
    assert.equal(await field.inputValue(), "Human edit survives")

    const replacedNode = requestWrite({
      text: "Reject old editor",
      selection: await selection(),
      method: "editor.content.replace",
    })
    await confirmation("Reject old editor").waitFor({ timeout: 7_000 })
    await field.evaluate((field: HTMLTextAreaElement) => {
      const replacement = field.cloneNode(true) as HTMLTextAreaElement
      replacement.value = field.value
      replacement.setSelectionRange(field.selectionStart, field.selectionEnd)
      field.replaceWith(replacement)
    })
    await options.getByRole("button", { name: "Confirm editor write", exact: true }).last().click({ timeout: 7_000 })
    const replacementResult = await replacedNode
    assert.equal(replacementResult.code, "DOCUMENT_CHANGED")
    assert.equal(await field.inputValue(), "Human edit survives")

    await field.evaluate((field) => field.setAttribute("data-editor-ready", "false"))
    assert.equal((await state()).ready, false)
    await assert.rejects(selection(), /editor is not ready/)
    await connect()
    await assert.rejects(state(), /Approve this capability/)
    await grant(["editor.state.read", "editor.selection.read"])
    assert.notEqual((await state()).reference.documentId, initial.reference.documentId)
    await assert.rejects(
      site.evaluate(
        (reference) => window.__bridgeTest!.client!.request("editor.selection.read", { reference }),
        initial.reference,
      ),
      /editor reference is no longer current/,
    )
  } finally {
    await site.close()
  }
}
