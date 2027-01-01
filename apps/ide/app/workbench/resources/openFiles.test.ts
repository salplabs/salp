import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { expect, it } from 'vitest'
import { OpenFiles } from './openFiles'

it('gives all users of a file the same object, which a rename moves', () => {
  const files = new OpenFiles()
  const first = files.use('BP/a.json')
  const second = files.use('./BP/a.json')
  const other = files.use('BP/ab.json')
  expect(second.file).toBe(first.file)
  files.move(new WorkspaceMove('BP/a.json', 'BP/b.json'))
  files.move(new WorkspaceMove('BP', 'RP'))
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
  files.move(new WorkspaceMove('a', 'b'))
  expect(second.file.path).toBe('b')
  second.release()
  files.move(new WorkspaceMove('b', 'c'))
  expect(second.file.path).toBe('b')
  expect(files.use('b').file).not.toBe(second.file)
})

it('moves both files when one is renamed to the path of another', () => {
  const files = new OpenFiles()
  // An undone file that a studio had created, for example.
  const undone = files.use('b')
  const renamed = files.use('a')
  files.move(new WorkspaceMove('a', 'b'))
  undone.release()
  const opened = files.use('b')
  files.move(new WorkspaceMove('b', 'c'))
  expect([renamed.file.path, opened.file.path]).toEqual(['c', 'c'])
})

it('finds the moved file once the deleted one at its path has closed', () => {
  const files = new OpenFiles()
  const deleted = files.use('a')
  const moved = files.use('b')
  files.move(new WorkspaceMove('b', 'a'))
  expect(files.at('a')).toBe(deleted.file)
  deleted.release()
  expect(files.at('a')).toBe(moved.file)
  expect(files.use('a').file).toBe(moved.file)
})

it('releases read-only views independently, also after adopting a writable copy', () => {
  const files = new OpenFiles()
  const first = files.use('a', true)
  const second = files.use('./a', true)
  first.release()
  first.release()
  expect(second.file.readonly).toBe(true)
  files.move(new WorkspaceMove('a', 'b', [], true))
  expect(second.file.readonly).toBe(false)
  const copy = files.use('b', true)
  second.release()
  expect(copy.file.readonly).toBe(true)
  copy.release()
  expect(files.isReadonly('b')).toBe(false)
})

it('invalidates an unfinished open even if the original path is used again', () => {
  const files = new OpenFiles()
  const pending = files.captureLocation('a/file')
  files.move(new WorkspaceMove('ab', 'b'))
  expect(pending()).toBe(true)
  files.move(new WorkspaceMove('a', 'b'))
  files.move(new WorkspaceMove('b', 'a'))
  expect(pending()).toBe(false)
  const next = files.captureLocation('a/file')
  expect(next()).toBe(true)
  files.removed('a')
  expect(next()).toBe(false)
})
