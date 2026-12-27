import { describe, expect, it } from 'vitest'
import { fileParts } from './editorLspPanels'

describe('editor LSP panel file rows', () => {
  it('splits project files like Quick Open: name, directory, and relative path', () => {
    expect(
      fileParts('file:///Users/demo/project/BP/entities/mob.json', 'file:///Users/demo/project/')
    ).toEqual({
      name: 'mob.json',
      directory: 'BP/entities',
      path: 'BP/entities/mob.json'
    })
  })

  it('keeps a short directory tail for files outside the project root', () => {
    expect(
      fileParts('file:///other/deep/nested/path/lib.ts', 'file:///Users/demo/project/')
    ).toEqual({
      name: 'lib.ts',
      directory: '…/nested/path',
      path: '/other/deep/nested/path/lib.ts'
    })
  })
})
