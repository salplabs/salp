import type * as lsp from 'vscode-languageserver-protocol'
import { foldService } from '@codemirror/language'
import { StateEffect, StateField, type Extension } from '@codemirror/state'
import { ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { LSPPlugin } from './plugin'

const setFoldingRanges = StateEffect.define<readonly lsp.FoldingRange[]>()
const foldingRanges = StateField.define<readonly lsp.FoldingRange[]>({
  create: () => [],
  update(value, transaction) {
    if (transaction.docChanged) value = []
    for (const effect of transaction.effects) if (effect.is(setFoldingRanges)) value = effect.value
    return value
  }
})

const serverFoldService = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart)
  const range = state.field(foldingRanges).find(item => item.startLine == line.number - 1)
  if (!range || range.endLine >= state.doc.lines) return null
  const endLine = state.doc.line(range.endLine + 1)
  const from =
    range.startCharacter == null ? line.to : Math.min(line.to, line.from + range.startCharacter)
  const to =
    range.endCharacter == null
      ? endLine.to
      : Math.min(endLine.to, endLine.from + range.endCharacter)
  return from < to ? { from, to } : null
})

const foldingPlugin = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | null = null
    private generation = 0
    private params: lsp.FoldingRangeParams | null = null
    private destroyed = false
    constructor(readonly view: import('@codemirror/view').EditorView) {
      this.schedule(0)
    }
    update(update: ViewUpdate) {
      if (!update.docChanged) return
      this.generation++
      const plugin = LSPPlugin.get(this.view)
      if (plugin && this.params) {
        plugin.client.cancelRequest(this.params)
        this.params = null
      }
      this.schedule(300)
    }
    destroy() {
      this.destroyed = true
      if (this.timer != null) clearTimeout(this.timer)
      const plugin = LSPPlugin.get(this.view)
      if (plugin && this.params) plugin.client.cancelRequest(this.params)
    }
    private schedule(delay: number) {
      if (this.timer != null) clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        this.timer = null
        void this.refresh()
      }, delay)
    }
    private async refresh() {
      const plugin = LSPPlugin.get(this.view)
      if (!plugin) return
      const generation = this.generation
      let params: lsp.FoldingRangeParams | null = null
      try {
        await plugin.client.initializing
        if (this.destroyed || !plugin.client.hasCapability('foldingRangeProvider')) return
        plugin.client.sync()
        params = { textDocument: { uri: plugin.uri } }
        this.params = params
        const ranges = await plugin.client.request<
          lsp.FoldingRangeParams,
          lsp.FoldingRange[] | null
        >('textDocument/foldingRange', params)
        if (!this.destroyed && generation == this.generation) {
          this.view.dispatch({ effects: setFoldingRanges.of(ranges ?? []) })
        }
      } catch (error) {
        if (!this.destroyed && generation == this.generation) {
          plugin.reportError('Folding range request failed', error, { nonBlocking: true })
        }
      } finally {
        if (params && this.params == params) this.params = null
      }
    }
  }
)

/** Use LSP folding ranges as a CodeMirror fold service. */
export function serverFolding(): Extension {
  return [foldingRanges, serverFoldService, foldingPlugin]
}

export const foldingCapabilities = {
  clientCapabilities: {
    textDocument: { foldingRange: { dynamicRegistration: false, lineFoldingOnly: false } }
  }
}
