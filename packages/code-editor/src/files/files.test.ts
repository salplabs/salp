import { expect, it } from 'vite-plus/test'
import { EditorModel } from '../model/editorModel'
import { loadFile, toBlob } from './files'

it('loads a file in parts and writes the same bytes', async () => {
  // Both a multi-byte character and a line ending fall on the boundary between two parts.
  const source = `${'x'.repeat((1 << 20) - 1)}é\r\n${'y'.repeat((1 << 20) - 4)}\r\nend\r\n`
  const file = new Blob([source])
  const model = new EditorModel()
  const ending = await loadFile(file, model)
  expect(ending).toBe('\r\n')
  expect(model.text.lines).toBe(4)
  expect((await toBlob(model.text, ending).text()) === source).toBe(true)
  expect(model.undo()).toBe(false)
})
