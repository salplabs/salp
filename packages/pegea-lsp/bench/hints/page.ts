import { EditorDocument, EditorModel, EditorView } from '@salpland/pegea'
import { ServerLabels } from '../../src/labels'

const model = new EditorModel(new EditorDocument('entry = translation\n'.repeat(50000)))
const view = new EditorView(document.getElementById('editor')!, model)
view.scrollToLine(24000)
view.flush()
let labels: ServerLabels | undefined

/** Time conversion and publication only. The server reply is already decoded. */
async function measure(dense = 1) {
  labels?.dispose()
  view.flush()
  const file = { document: model.document, uri: 'file:///translations.lang' }
  let start = 0,
    count = 0
  const connection = {
    capabilities: { inlayHintProvider: true },
    request(
      _method: string,
      { range }: { range: { start: { line: number }; end: { line: number } } }
    ) {
      count = (range.end.line - range.start.line + 1) * dense
      const hints = Array.from({ length: count }, (_, i) => ({
        position: { line: range.start.line + Math.floor(i / dense), character: 5 },
        label: 'Hint ' + i
      }))
      return {
        cancel() {},
        orUndefined() {
          start = performance.now()
          return Promise.resolve(hints)
        }
      }
    }
  }
  labels = new ServerLabels(view, file as never, connection as never)
  return new Promise(resolve => {
    const published = () => {
      const set = view.rows.labels[0]!
      if (!set.length) return setTimeout(published)
      resolve({ count, shown: set.length, ms: performance.now() - start })
    }
    // Mark listeners run synchronously when the server answer is published.
    view.rows.labels[0]!.listeners.push(published)
  })
}
function clear() {
  labels?.dispose()
  labels = undefined
  view.flush()
}
Object.assign(window, { measure, clear })
