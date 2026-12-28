import { expect, it } from 'vite-plus/test'
import { EditorDocument, UndoHistory } from '../model/document'
import { singleSelection } from '../model/selection'
import { loadFile, toBlob } from './files'

it('loads a file in parts and writes the same bytes', async () => {
  // Both a multi-byte character and a line ending fall on the boundary between two parts.
  const source = `${'x'.repeat((1 << 20) - 1)}é\r\n${'y'.repeat((1 << 20) - 4)}\r\nend\r\n`
  const file = new Blob([source])
  const history = new UndoHistory()
  const document = new EditorDocument('', undefined, history)
  const ending = await loadFile(file, document)
  expect(ending).toBe('\r\n')
  expect(document.text.lines).toBe(4)
  expect((await toBlob(document.text, ending).text()) === source).toBe(true)
  expect(history.undo(document, singleSelection(0))).toBe(null)
})
