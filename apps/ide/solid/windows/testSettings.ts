import { IDE_SETTINGS_CATEGORIES, IDE_SETTINGS_SECTIONS } from '../../app/utils/idePreferences'
import type { Settings } from '../runtime/windows/settings'
import { testModel } from '../testState'

/** Settings in tests: `values` in place of what an open window with nothing to list would show. */
export function testSettings(
  values: object | (() => object),
  actions: Parameters<typeof testModel<Settings>>[1] = {}
) {
  const shown = {
    open: true,
    initialSection: null,
    hasProject: true,
    sections: IDE_SETTINGS_SECTIONS,
    categories: IDE_SETTINGS_CATEGORIES,
    featureKeybinds: [],
    fields: [],
    themes: [],
    globalThemes: { light: null, dark: null },
    workspaceThemes: { light: null, dark: null },
    colorMode: 'system',
    buildProfile: 'dev',
    buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
    profiles: [],
    packs: [],
    reloadPolicy: null,
    server: null,
    editorDefaults: []
  }
  return testModel<Settings>(
    () => ({ ...shown, ...(typeof values === 'function' ? values() : values) }),
    actions,
    ['categories', 'featureKeybinds', 'vanilla', 'keybinds', 'profileEdits']
  )
}
