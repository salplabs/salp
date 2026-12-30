import { memoryStorage } from '../../test/memoryStorage'
import { whenSettled } from '~/runtime/settled'

import { describe, expect, it } from 'vite-plus/test'
import { createPreferenceStore, IDE_PREFERENCES } from './idePreferences'

describe('preference definitions', () => {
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

  it('carries an old build method answer over to the profile Build tests with', () => {
    const chosen = memoryStorage({ 'salp-ide-build-method': 'server' })
    const store = createPreferenceStore(chosen)
    expect(store.values.askBuildProfile()).toBe(false)
    expect(store.values.defaultBuildProfile()).toBe('server')
    expect(chosen.values.has('salp-ide-build-method')).toBe(false)

    // Not answered yet: Build still asks.
    const unanswered = memoryStorage({ 'salp-ide-build-method': 'ask' })
    expect(createPreferenceStore(unanswered).values.askBuildProfile()).toBe(true)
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
