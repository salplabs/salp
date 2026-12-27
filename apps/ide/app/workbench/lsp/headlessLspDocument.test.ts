import { lspLanguageIdFromPath } from '~/workbench/codemirror/editorLanguage'
import { describe, expect, it, vi } from 'vitest'
import {
  closeHeadlessLspDocument,
  syncHeadlessLspDocument,
  type HeadlessLspDocumentState
} from './headlessLspDocument'

function workspace() {
  return {
    openExternalFile: vi.fn(),
    updateExternalFile: vi.fn(),
    closeExternalFile: vi.fn(),
    languageIdForPath: (path: string) => lspLanguageIdFromPath(path)
  }
}

describe('Headless LSP document ownership', () => {
  it('opens JSONC headlessly before Flow requests schema metadata', () => {
    const lsp = workspace()
    const next = syncHeadlessLspDocument(
      { workspace: null, uri: null },
      lsp as never,
      'file:///pack/entity.jsonc',
      'BP/entities/entity.jsonc',
      '{\n  "components": {}\n}'
    )

    expect(lsp.openExternalFile).toHaveBeenCalledWith(
      'file:///pack/entity.jsonc',
      'jsonc',
      '{\n  "components": {}\n}'
    )
    expect(lsp.updateExternalFile).not.toHaveBeenCalled()
    expect(next).toEqual({ workspace: lsp, uri: 'file:///pack/entity.jsonc' })
  })

  it('releases the previous URI when Flow changes documents', () => {
    const first = workspace()
    const second = workspace()
    const initial = syncHeadlessLspDocument(
      { workspace: null, uri: null },
      first as never,
      'file:///one.json',
      'one.json',
      '{}'
    )
    const next = syncHeadlessLspDocument(
      initial,
      second as never,
      'file:///two.json',
      'two.json',
      '{}'
    )

    expect(first.closeExternalFile).toHaveBeenCalledWith('file:///one.json')
    expect(next).toEqual({ workspace: second, uri: 'file:///two.json' })
  })

  it('closes the headless document on Flow unmount', () => {
    const lsp = workspace()
    const state = {
      workspace: lsp,
      uri: 'file:///entity.json'
    } as unknown as HeadlessLspDocumentState

    expect(closeHeadlessLspDocument(state)).toEqual({ workspace: null, uri: null })
    expect(lsp.closeExternalFile).toHaveBeenCalledWith('file:///entity.json')
  })
})
