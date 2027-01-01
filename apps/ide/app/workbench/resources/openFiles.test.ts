import { expect, it } from 'vitest'
import { OpenFiles } from './openFiles'

it('gives all users of a file the same object, which a rename moves', () => {
  const files = new OpenFiles()
  const first = files.use('BP/a.json')
  const second = files.use('./BP/a.json')
  const other = files.use('BP/ab.json')
  expect(second.file).toBe(first.file)
  files.move('BP/a.json', 'BP/b.json')
  files.move('BP', 'RP')
  expect(first.file.path).toBe('RP/b.json')
  expect(other.file.path).toBe('RP/ab.json')
  expect(files.use('RP/b.json').file).toBe(first.file)
  expect(files.use('BP/a.json').file).not.toBe(first.file)
})

it('keeps a file as long as somebody uses it', () => {
  const files = new OpenFiles()
  const first = files.use('a')
  const second = files.use('a')
  first.release()
  first.release()
  files.move('a', 'b')
  expect(second.file.path).toBe('b')
  second.release()
  files.move('b', 'c')
  expect(second.file.path).toBe('b')
  expect(files.use('b').file).not.toBe(second.file)
})

it('moves both files when one is renamed to the path of another', () => {
  const files = new OpenFiles()
  // An undone file that a studio had created, for example.
  const undone = files.use('b')
  const renamed = files.use('a')
  files.move('a', 'b')
  undone.release()
  const opened = files.use('b')
  files.move('b', 'c')
  expect([renamed.file.path, opened.file.path]).toEqual(['c', 'c'])
})
