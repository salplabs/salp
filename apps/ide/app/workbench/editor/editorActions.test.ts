import { describe, expect, it } from 'vitest'
import {
  keybindParts,
  resolveEditorActionEntries,
  resolveActionGroups,
  resolveActionValue
} from './editorActions'

describe('editor action contracts', () => {
  it('resolves dynamic values and submenu groups', () => {
    let active = false
    const action = {
      id: 'model.camera.view',
      title: () => (active ? 'Close perspective' : 'Perspective'),
      icon: 'i-lucide-camera',
      submenu: () => [
        { id: 'views', actions: [{ id: 'front', title: 'Front', icon: 'i-lucide-square' }] }
      ]
    }
    expect(resolveActionValue(action.title, '')).toBe('Perspective')
    active = true
    expect(resolveActionValue(action.title, '')).toBe('Close perspective')
    expect(resolveActionGroups(action)).toHaveLength(1)
  })

  it('does not render a handler-less submenu parent as its own child', () => {
    const action = {
      id: 'model.camera.view',
      title: 'Perspective',
      icon: 'i-lucide-camera',
      submenu: [
        {
          id: 'views',
          actions: [{ id: 'model.camera.view', title: 'Perspective', icon: 'i-lucide-camera' }]
        }
      ]
    }
    expect(resolveActionGroups(action)).toEqual([])
  })

  it('formats editor keybinds', () => {
    expect(keybindParts({ key: 'z', primary: true, shift: true }, false)).toEqual([
      'ctrl',
      'shift',
      'Z'
    ])
  })

  it('keeps meaningful dividers and hides tab-bar-only exclusions', () => {
    const entries = resolveEditorActionEntries({
      id: 'model',
      actions: [],
      entries: [
        { type: 'divider' },
        { id: 'first', title: 'First', icon: 'i-lucide-a', surfaces: { tabBar: false } },
        { type: 'divider' },
        { id: 'second', title: 'Second', icon: 'i-lucide-b' },
        { type: 'divider' }
      ]
    })
    expect(entries.map(entry => ('type' in entry ? entry.type : entry.id))).toEqual(['second'])
  })
})
