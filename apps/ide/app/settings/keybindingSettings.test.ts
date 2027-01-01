import { editorCatalog } from '../../test/editors'
// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { EditorCatalog } from '~/workbench/editor/editorCatalog'
import { resolveKeybinds, setKeybindOverride } from '~/shell/actions/keybinds'
import { createKeybindingSettings } from './keybindingSettings'

it('can rebind commands discovered on a second editor page', async () => {
  const scope = createLifetime()
  const catalog = new EditorCatalog(editorCatalog().definitions)
  const loaded = new Set<string>()
  vi.spyOn(catalog, 'ensure').mockImplementation(async kind => {
    loaded.add(kind)
  })
  vi.spyOn(catalog, 'commands').mockImplementation(() =>
    catalog.definitions.flatMap(({ kind, keybindings }) =>
      loaded.has(kind)
        ? [{ id: kind, actions: [{ id: kind, category: keybindings, title: kind }] }]
        : []
    )
  )
  const { featureKeybinds, keybinds } = scope.run(() => createKeybindingSettings(catalog, () => []))
  const first = featureKeybinds[1]!
  const second = featureKeybinds[2]!
  await keybinds.load(first.id)
  const { actions } = await keybinds.load(second.id)
  const action = actions[0]!
  try {
    expect(keybinds.capture(action.id, { key: 'F7' })).toBe(true)
    expect(resolveKeybinds(action)).toEqual([{ key: 'F7' }])
  } finally {
    setKeybindOverride(action.id, null)
    scope.dispose()
  }
})
