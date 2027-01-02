import { editorCatalog } from '../../../test/editors'
import { IDE_SETTINGS_CATEGORIES, IDE_SETTINGS_SECTIONS } from '../sections'
import type { Settings } from '../settings'
import { testModel } from '../../../test/testState'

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
    registeredActions: [],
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
    editorDefaults: [],
    scriptTypes: {
      state: () => ({ modules: null, updating: false, error: null }),
      connected: () => false,
      load: async () => {},
      update: async () => {}
    }
  }
  return testModel<Settings>(
    () => ({ ...shown, ...(typeof values === 'function' ? values() : values) }),
    { editors: editorCatalog(), ...actions },
    ['categories', 'vanilla', 'scriptTypes', 'profileEdits']
  )
}
