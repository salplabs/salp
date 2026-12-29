import { codeLens } from '@salpland/pegea/extensions/codeLens'
import { offsetOf } from '@salpland/pegea-lsp'
import type { CodeEditor } from './codeEditor'

async function wait<T>(
  signal: AbortSignal,
  call: { cancel(): void; orUndefined(): Promise<T | undefined> }
) {
  const cancel = () => call.cancel()
  signal.addEventListener('abort', cancel)
  try {
    return await call.orUndefined()
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export function attachLens(editor: CodeEditor) {
  const { view, model, commands } = editor
  const client = editor.client!
  const { connection, project } = client
  const file = editor.features!.file
  const { uri } = file
  const path = project.toProjectPath(uri)
  const flow = path && /(?:^|\/)entities\/[^/]+\.jsonc?$/i.test(path) && project.flowFor?.(path)
  const de = document.documentElement.lang.startsWith('de')
  const calls = uri.endsWith('.mcfunction')
  const lens = codeLens(view, {
    places: async signal => {
      const result = await wait(
        signal,
        connection.request('textDocument/codeLens', { textDocument: { uri } })
      )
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
      wait(signal, connection.request('salp/codeLensCounts', { uri, rows })),
    label: n =>
      !n
        ? de
          ? calls
            ? 'Keine bekannten Aufrufe'
            : 'Keine bekannten JSON-Verwendungen'
          : calls
            ? 'No known usages'
            : 'No known JSON usages'
        : calls
          ? de
            ? n + ' Aufruf' + (n === 1 ? '' : 'e')
            : 'Called from ' + n + (n === 1 ? ' place' : ' places')
          : n +
            (de
              ? n === 1
                ? ' JSON-Verwendung'
                : ' JSON-Verwendungen'
              : n === 1
                ? ' JSON usage'
                : ' JSON usages'),
    flow: flow
      ? { title: de ? 'In Flow Studio öffnen' : 'Open in Flow Studio', open: flow }
      : undefined,
    open: async (_, id) => {
      const text = model.text
      const result = await connection
        .request('salp/lensReferences', { uri, rows: [id] })
        .orUndefined()
      if (result && editor.file === file && model.text === text)
        await commands.showReferences(result)
    }
  })
  const stop = client.diagnostics.subscribe(other => {
    if (other !== uri) lens.refresh()
  })
  return {
    show: lens.show,
    dispose() {
      stop()
      lens.dispose()
    }
  }
}
