import { describe, expect, it } from 'vitest'
import { modelEditorFooterHints } from './modelFooterHints'

describe('model editor footer hints', () => {
  it('always includes transform tool shortcuts', () => {
    expect(
      modelEditorFooterHints({
        tool: 'select',
        hasSelection: false,
        animateOpen: false,
        hasKeyframe: false
      })
        .filter(hint => !hint.group)
        .map(hint => hint.id)
    ).toEqual(['model.tool.move', 'model.tool.rotate', 'model.tool.scale'])
  })

  it('adds editing shortcuts while a cube is selected', () => {
    expect(
      modelEditorFooterHints({
        tool: 'move',
        hasSelection: true,
        animateOpen: false,
        hasKeyframe: false
      })
        .filter(hint => !hint.group)
        .map(hint => hint.id)
    ).toEqual([
      'model.tool.move',
      'model.tool.rotate',
      'model.tool.scale',
      'model.focus',
      'model.nudge',
      'model.duplicate',
      'model.delete',
      'model.escape'
    ])
  })

  it('surfaces keyframe navigation in the animation panel', () => {
    expect(
      modelEditorFooterHints({
        tool: 'animate',
        hasSelection: false,
        animateOpen: true,
        hasKeyframe: true
      })
        .filter(hint => !hint.group)
        .map(hint => hint.id)
    ).toEqual([
      'model.tool.move',
      'model.tool.rotate',
      'model.tool.scale',
      'model.animate.prev-key',
      'model.animate.next-key',
      'model.delete',
      'model.escape'
    ])
  })

  it('lists undo and redo under General', () => {
    const hints = modelEditorFooterHints({
      tool: 'select',
      hasSelection: false,
      animateOpen: false,
      hasKeyframe: false
    })
    expect(hints.filter(hint => hint.group === 'General').map(hint => hint.id)).toEqual([
      'model.undo',
      'model.redo'
    ])
  })
})
