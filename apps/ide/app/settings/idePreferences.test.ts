import { memoryStorage } from '../../test/memoryStorage'
import { whenSettled } from '~/shared/settled'

import { describe, expect, it } from 'vite-plus/test'
import { buildChannel } from '~/shell/appInfo'
import { createPreferenceStore, preferenceIds } from './idePreferences'
import { IDE_PREFERENCES, type PreferenceDefinition } from './preferenceDefinitions'

describe('preference definitions', () => {
  it('offers the default of each fixed selection and uses distinct storage keys', () => {
    const definitions: PreferenceDefinition[] = Object.values(IDE_PREFERENCES)
    expect(new Set(definitions.map(field => field.key)).size).toBe(preferenceIds.length)
    for (const field of definitions) {
      if (field.options)
        expect(
          field.options.map(option => option.value),
          field.label
        ).toContain(field.default)
    }
  })

  it('publishes the persisted snapshot to listeners immediately and to views after flush', async () => {
    const storage = memoryStorage()
    const store = createPreferenceStore(storage)
    const changes: string[] = []
    const unsubscribe = store.subscribe((snapshot, id) => {
      expect(snapshot).toBe(store.snapshot())
      expect(storage.values.get(IDE_PREFERENCES[id].key)).toBe(String(snapshot[id]))
      changes.push(id)
    })
    store.update('fontSize', 15)
    store.update('fontSize', 15)
    expect(changes).toEqual(['fontSize'])
    expect(store.snapshot().fontSize).toBe(15)
    await whenSettled()
    expect(store.values.fontSize()).toBe(15)
    unsubscribe()
    store.update('fontSize', 16)
    expect(changes).toEqual(['fontSize'])
    store.dispose()
  })

  it('follows the update channel of the installed version by default', () => {
    expect(buildChannel('0.2.0')).toBe('stable')
    expect(buildChannel('development')).toBe('stable')
    for (const version of ['0.2.0-alpha.1', '0.2.0-beta.2', '0.2.0-rc.1'])
      expect(buildChannel(version)).toBe('beta')
    expect(buildChannel('0.2.0-nightly.202701010300')).toBe('nightly')
  })

  it('persists a text preference in its settings section', async () => {
    const storage = memoryStorage()
    const store = createPreferenceStore(storage)
    expect(store.values.previewLocale()).toBe('en_US')
    store.update('previewLocale', 'de_DE')
    await whenSettled()
    store.dispose()
    const reopened = createPreferenceStore(storage)
    expect(reopened.values.previewLocale()).toBe('de_DE')
    expect(IDE_PREFERENCES.previewLocale.section).toBe('preview')
    reopened.dispose()
  })
  it('opens saved groups by default and persists an explicit opt-out across sessions', async () => {
    const storage = memoryStorage()
    const store = createPreferenceStore(storage)
    expect(store.values.openSavedGroupForFile()).toBe(true)
    store.update('openSavedGroupForFile', false)
    await whenSettled()
    store.dispose()
    expect(storage.values.get(IDE_PREFERENCES.openSavedGroupForFile.key)).toBe('false')
    const restored = createPreferenceStore(storage)
    expect(restored.values.openSavedGroupForFile()).toBe(false)
    restored.update('openSavedGroupForFile', true)
    await whenSettled()
    expect(storage.values.get(IDE_PREFERENCES.openSavedGroupForFile.key)).toBe('true')
    restored.dispose()
  })

  it('stores nothing for a preference that was reset', () => {
    const storage = memoryStorage()
    const store = createPreferenceStore(storage)
    const { key, default: initial } = IDE_PREFERENCES.editorMinimap
    store.update('editorMinimap', !initial)
    expect(storage.values.has(key)).toBe(true)
    store.reset('editorMinimap')
    expect(store.values.editorMinimap()).toBe(initial)
    expect(storage.values.has(key)).toBe(false)
    store.dispose()
  })

  it('persists the bounded editor panel cache capacity and accepts disabling it', async () => {
    const storage = memoryStorage()
    const store = createPreferenceStore(storage)
    expect(store.values.editorPanelCacheCapacity()).toBe(256)
    store.update('editorPanelCacheCapacity', 9000)
    await whenSettled()
    expect(store.values.editorPanelCacheCapacity()).toBe(5000)
    store.update('editorPanelCacheCapacity', 0)
    await whenSettled()
    store.dispose()
    const restored = createPreferenceStore(storage)
    expect(restored.values.editorPanelCacheCapacity()).toBe(0)
    restored.dispose()
  })

  it('normalizes stored and live values using the same constraints', async () => {
    const storage = memoryStorage({
      [IDE_PREFERENCES.fontSize.key]: '999',
      [IDE_PREFERENCES.defaultBuildProfile.key]: 'invalid',
      [IDE_PREFERENCES.watchBuilds.key]: 'corrupt',
      [IDE_PREFERENCES.openSavedGroupForFile.key]: 'corrupt'
    })
    const store = createPreferenceStore(storage)
    expect(store.values.fontSize()).toBe(24)
    expect(store.values.defaultBuildProfile()).toBe('dev')
    expect(store.values.watchBuilds()).toBe(true)
    expect(store.values.openSavedGroupForFile()).toBe(true)
    expect(store.values.savedTabGroupSync()).toBe('live')
    store.update('savedTabGroupSync', 'manual')
    store.update('tabSize', 0)
    store.update('worldRenderDistance', NaN)
    await whenSettled()
    expect(store.values.tabSize()).toBe(1)
    expect(store.values.worldRenderDistance()).toBe(3)
    expect(storage.values.get(IDE_PREFERENCES.tabSize.key)).toBe('1')
    expect(storage.values.get(IDE_PREFERENCES.savedTabGroupSync.key)).toBe('manual')
    store.dispose()
    store.update('fontSize', 12)
    await whenSettled()
    expect(storage.values.get(IDE_PREFERENCES.fontSize.key)).toBe('999')
  })
})
