import { describe, expect, it } from 'vitest'
import { studioFooterHints, type StudioHintState } from './studioFooterHints'

const ids = (state: Partial<StudioHintState> & Pick<StudioHintState, 'tool'>) =>
  studioFooterHints({ hasSelection: false, canAnimate: false, ...state })
    .filter(hint => !hint.group)
    .map(hint => hint.id)

describe('studio footer hints', () => {
  it('describes the modifier gestures of the active tool', () => {
    expect(ids({ tool: 'pencil' })).toEqual([
      'texture.line',
      'texture.pick',
      'texture.secondary',
      'texture.brush-size',
      'texture.pan',
      'texture.zoom'
    ])
    expect(ids({ tool: 'lasso' })).toEqual([
      'texture.add-selection',
      'texture.subtract-selection',
      'texture.pan',
      'texture.zoom'
    ])
    expect(
      studioFooterHints({ tool: 'ellipse', hasSelection: false, canAnimate: false })[0]!.label
    ).toBe('Circle')
  })

  it('adds selection and frame keys when they apply', () => {
    const hints = ids({ tool: 'move', hasSelection: true, canAnimate: true })
    expect(hints).toContain('texture.delete-selection')
    expect(hints).toContain('texture.frames')
    expect(
      studioFooterHints({ tool: 'move', hasSelection: true, canAnimate: false })[0]!.label
    ).toBe('Move selection')
  })
})
