import { describe, expect, it } from 'vitest'
import { HOTBAR_SIZE, STARTER_BLOCKS, studioState } from './studioState'

describe('persisted studio state', () => {
  it('starts with a usable tool and starter blocks', () => {
    const state = studioState({})
    expect(state.tool).toBe('pencil')
    expect(state.hotbar.slots).toHaveLength(HOTBAR_SIZE)
    expect(state.hotbar.slots[0]?.name).toBe(STARTER_BLOCKS[0]!.name)
    expect(state.grid).toBe(true)
  })

  it('repairs malformed values without dropping valid ones', () => {
    const viewState: Record<string, unknown> = {
      studio: {
        tool: 'laser',
        hotbar: {
          active: 42,
          slots: [null, { name: 'minecraft:glass', states: {}, version: 1 }, 'bad']
        },
        selection: { min: { x: 0, y: 0, z: 0 }, max: { x: 1.5, y: 0, z: 0 } },
        options: { brush: { radius: 5 } },
        history: { entries: [{ label: 'Fill', count: 3 }], index: 9 }
      }
    }
    const state = studioState(viewState)
    expect(state.tool).toBe('pencil')
    expect(state.hotbar.active).toBe(HOTBAR_SIZE - 1)
    expect(state.hotbar.slots[1]?.name).toBe('minecraft:glass')
    expect(state.hotbar.slots[2]).toBeNull()
    expect(state.selection).toBeNull()
    expect(state.options.brush).toMatchObject({ radius: 5, shape: 'sphere' })
    expect(state).not.toHaveProperty('history')
    expect(viewState.studio).toBe(state)
  })
})
