// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { resolveKeybind, setKeybindOverride } from './keybinds'
import { createEditorPanelActionGroup } from '~/workbench/editorPanels/editorPanels'

it('preserves shortcut overrides while separating feature command identities', () => {
  const panels = [
    {
      id: 'inspector',
      label: 'Inspector',
      placement: 'right' as const,
      minSize: 100,
      maxSize: 300,
      defaultSize: 200
    }
  ]
  const first = createEditorPanelActionGroup(panels, null, { namespace: 'dialogue' }).actions[0]!
  const second = createEditorPanelActionGroup(panels, null, { namespace: 'flow' }).actions[0]!
  expect(first.id).not.toBe(second.id)
  setKeybindOverride('editor.panel.inspector', [{ key: 'i', primary: true }])
  try {
    expect(resolveKeybind(first)).toEqual({ key: 'i', primary: true })
    expect(resolveKeybind(second)).toEqual({ key: 'i', primary: true })
  } finally {
    setKeybindOverride('editor.panel.inspector', null)
  }
})
