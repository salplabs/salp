import { describe, expect, it } from 'vitest'
import { HostFailure } from '@salplabs/ide-runtime/protocol'
import { isFolderSelectionCancelled } from './folderSelection'

describe('isFolderSelectionCancelled', () => {
  it('recognizes semantic native cancellation and web AbortError across realms', () => {
    expect(isFolderSelectionCancelled(new DOMException('Aborted', 'AbortError'))).toBe(true)
    expect(isFolderSelectionCancelled({ name: 'AbortError' })).toBe(true)
    expect(
      isFolderSelectionCancelled(
        new HostFailure({ code: 'cancelled', message: 'Abgebrochen', paths: [], causes: [] })
      )
    ).toBe(true)
  })
  it('keeps real failures visible even when their messages mention cancellation', () => {
    expect(
      isFolderSelectionCancelled(
        new HostFailure({
          code: 'permission-denied',
          message: 'Folder selection cancelled',
          paths: ['/project'],
          causes: []
        })
      )
    ).toBe(false)
    expect(isFolderSelectionCancelled(new Error('The user aborted a request.'))).toBe(false)
    expect(isFolderSelectionCancelled(new Error('config.json is missing'))).toBe(false)
  })
})
