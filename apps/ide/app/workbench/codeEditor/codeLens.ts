import { codeLens } from '@salpland/pegea/extensions/codeLens'
import { offsetOf } from '@salpland/pegea-lsp'
import { fileRow } from './languageCommands'
import type { CodeEditor } from './codeEditor'

export function attachLens(editor: CodeEditor) {
  const { view, model, panels } = editor
  const client = editor.client!
  const { connection, project } = client
  const file = editor.features!.file
  const { uri } = file
  const root = project.rootUri.endsWith('/') ? project.rootUri : project.rootUri + '/'
  const de = document.documentElement.lang.startsWith('de')
  let pending: AbortController | undefined
  const lens = codeLens(view, {
    places: async signal => {
      const result = await connection
        .request('textDocument/codeLens', { textDocument: { uri } })
        .orUndefined(signal)
      if (!result || signal.aborted) return
      const lines = new Int32Array(result.length),
        positions = new Int32Array(result.length),
        ids = new Int32Array(result.length)
      for (let i = 0; i < result.length; i++) {
        const { range, data } = result[i]!
        lines[i] = range.start.line
        positions[i] = offsetOf(model.text, range.start)
        ids[i] = Number(data)
      }
      return { lines, positions, ids }
    },
    counts: (rows, signal) =>
      connection.request('salp/codeLensCounts', { uri, rows }).orUndefined(signal),
    label: n =>
      n +
      (de
        ? n === 1
          ? ' verknüpfte Datei'
          : ' verknüpfte Dateien'
        : n === 1
          ? ' connected file'
          : ' connected files'),
    open: async (_, id) => {
      pending?.abort()
      const { signal } = (pending = new AbortController())
      const text = model.text
      const result = await connection
        .request('salp/lensReferences', { uri, rows: [id] })
        .orUndefined(signal)
      if (!result || signal.aborted || editor.file !== file || model.text !== text) return
      if (!result.length) return lens.refresh()
      // The server returns one navigable position per other project file.
      // The picker needs only names and folders, never the contents of every file.
      const index = await panels.choose(
        {
          title: de ? 'Verknüpfte Dateien' : 'Connected files',
          icon: 'file',
          emptyMessage: '',
          items: result.map(({ uri, range }) => fileRow(uri, root, range.start))
        },
        signal
      )
      const target = index === null ? undefined : result[index]
      if (target && !signal.aborted && editor.file === file)
        client.openFile(target.uri, target.range.start)
    }
  })
  const stop = client.diagnostics.subscribe(other => {
    if (other !== uri) lens.refresh()
  })
  return {
    get title() {
      return lens.title
    },
    show: lens.show,
    dispose() {
      pending?.abort()
      stop()
      lens.dispose()
    }
  }
}
