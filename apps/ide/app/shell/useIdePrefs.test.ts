import { whenSettled } from '~/runtime/settled'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('format-on-save preferences', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defaults every file type on and persists them independently', async () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    })

    const { useIdePrefs } = await import('./useIdePrefs')
    const { updatePreference } = await import('~/utils/idePreferences')
    const prefs = useIdePrefs()
    expect(prefs.previewLocale()).toBe('en_US')
    expect(prefs.formatOnSaveJson()).toBe(true)
    expect(prefs.formatOnSaveJsonc()).toBe(true)
    expect(prefs.formatOnSaveMcfunction()).toBe(true)
    expect(prefs.formatOnSaveScript()).toBe(true)

    updatePreference('formatOnSaveJson', false)
    await whenSettled()
    expect(values.get('salp-ide-format-json-on-save')).toBe('false')
    expect(values.get('salp-ide-format-jsonc-on-save')).toBeUndefined()

    updatePreference('formatOnSaveJsonc', false)
    await whenSettled()
    expect(values.get('salp-ide-format-jsonc-on-save')).toBe('false')

    updatePreference('previewLocale', 'de_DE')
    await whenSettled()
    expect(values.get('salp-ide-preview-locale')).toBe('de_DE')
  })
})
