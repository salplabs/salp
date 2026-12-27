import { expect, it, vi } from 'vitest'
import { mountOwner } from '../../../test/owner'
import { useHorizontalSplitSizes } from './useHorizontalSplitSizes'

it('restores saved widths when the workspace already has split panes on mount', () => {
  const storageKey = 'test-editor-split-widths'
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === storageKey ? '[70,30]' : null)
  })
  const owner = mountOwner(() => useHorizontalSplitSizes({ storageKey, paneCount: () => 2 }))
  try {
    expect(owner.value.sizes()).toEqual([70, 30])
  } finally {
    owner.unmount()
    vi.unstubAllGlobals()
  }
})
