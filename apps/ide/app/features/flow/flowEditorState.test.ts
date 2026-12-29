import { describe, expect, it } from 'vitest'
import { flowEditorViewState, withRecent } from './flowEditorState'

describe('what a flow pane remembers', () => {
  it('starts with a minimap, snapping and no place', () => {
    expect(flowEditorViewState()).toEqual({
      viewport: null,
      hasMinimap: true,
      isSnapping: true,
      showsKeys: false,
      favorites: [],
      recent: []
    })
  })

  it('ignores what an older version or a broken file left behind', () => {
    expect(
      flowEditorViewState({
        viewport: { x: 18, y: -4, scale: 0 },
        hasMinimap: false,
        favorites: ['minecraft:health', 4],
        recent: 'minecraft:health',
        flowDraftNodes: [{ id: 'one' }]
      })
    ).toEqual({
      viewport: null,
      hasMinimap: false,
      isSnapping: true,
      showsKeys: false,
      favorites: ['minecraft:health'],
      recent: []
    })
  })

  it('keeps the last eight things that were added, each once', () => {
    expect(withRecent(['a', 'b', 'c'], 'b')).toEqual(['b', 'a', 'c'])
    expect(withRecent([...'abcdefgh'], 'i')).toEqual([...'iabcdefg'])
  })
})
