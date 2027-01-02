import { editorCatalog } from '../../test/editors'
// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { editorDefaultsStore } from '~/files/editorDefaults'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { resetPreference, updatePreference, usePreferenceValues } from './preferences'
import { APP_PREFERENCES } from './preferenceDefinitions'
import type { SettingsDependencies } from './settings'
import { createSettings } from './settings'

import type { MachineSettings, MinecraftInstall } from '@salplabs/protocol'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { useMinecraftSync } from '~/minecraft/useMinecraftSync'

const native = vi.hoisted(() => ({
  listMinecraftInstalls: vi.fn(async (): Promise<MinecraftInstall[]> => []),
  readMachineSettings: vi.fn(),
  writeMachineSettings: vi.fn(),
  pickNativeMinecraftDirectory: vi.fn(async () => '/later')
}))
vi.mock('@salplabs/ide-runtime/desktop', () => native)

function fixture() {
  const scope = createLifetime()
  let stored: MachineSettings = {
    minecraft: { kind: 'off' },
    minecraftPreview: { kind: 'folder', path: '/test' }
  }
  native.readMachineSettings.mockImplementation(async () => stored)
  native.pickNativeMinecraftDirectory.mockClear()
  native.writeMachineSettings
    .mockClear()
    .mockImplementation(async (next: MachineSettings) => (stored = next))
  const runBuild = vi.fn(async () => {})
  const project = { origin: 'native', locationKey: '/project' } as OpenedProject
  const minecraftSync = scope.run(() =>
    useMinecraftSync({
      project: () => project,
      projectNow: () => project,
      native: () => true,
      toast: { add: vi.fn() },
      profile: () => 'dev',
      preview: () => true,
      configureSession: async () => {},
      runBuild
    })
  )
  const page = {
    languageService: { connection: () => null },
    library: {
      workspace: { runtimeKind: () => 'tauri', project: () => null, buildProfile: () => 'dev' }
    },
    shell: {
      dialogs: { settingsOpen: () => true, settingsSection: () => 'worlds' },
      hasProject: () => false,
      buildProfiles: () => [],
      packIds: () => [],
      extensions: {
        themeOptions: () => [],
        globalThemes: () => ({}),
        workspaceThemes: () => ({})
      },
      appActions: { registry: { list: () => [] } },
      minecraftSync
    },
    editor: { documents: { editors: editorCatalog(), tabState: { revision: () => 0 } } },
    output: { host: { server: { available: false } } },
    liveReload: { status: () => null, error: () => null }
  } as unknown as SettingsDependencies
  const model = scope.run(() =>
    createSettings(page, { preference: 'system' } as Parameters<typeof createSettings>[1])
  )
  return { scope, minecraftSync, runBuild, model }
}

it('forgets a reset preference so future defaults can apply', () => {
  const { scope, model } = fixture()
  const { key } = APP_PREFERENCES.previewLocale
  try {
    model.change('previewLocale', 'de_DE')
    expect(localStorage.getItem(key)).toBe('de_DE')
    model.reset('previewLocale')
    expect(localStorage.getItem(key)).toBeNull()
  } finally {
    resetPreference('previewLocale')
    scope.dispose()
  }
})

it('keeps both editor choices made before the workflow change renders', () => {
  const { scope, model } = fixture()
  const defaults = editorDefaultsStore()
  const original = defaults.snapshot()
  try {
    model.setEditorDefault('geometry', 'text')
    model.setEditorDefault('particle', 'text')
    expect(defaults.snapshot()).toMatchObject({ geometry: 'text', particle: 'text' })
  } finally {
    defaults.replace(original)
    resetPreference('editorWorkflow')
    scope.dispose()
  }
})

it('clears the release when the edition is changed twice before rendering', async () => {
  const { scope, model } = fixture()
  try {
    model.change('vanillaEdition', 'preview')
    model.change('vanillaVersion', '1.26.70.21')
    model.reset('vanillaEdition')
    await whenSettled()
    expect(usePreferenceValues().vanillaVersion()).toBe('')
  } finally {
    resetPreference('vanillaEdition')
    resetPreference('vanillaVersion')
    scope.dispose()
  }
})

it('resets both machine destinations to automatic without overlapping settings writes', async () => {
  const { scope, model, minecraftSync } = fixture()
  try {
    await minecraftSync.loadInstalls()
    await whenSettled()
    const rows = model.fields().filter(field => field.id.startsWith('machine.'))
    expect(rows.map(row => row.value)).toEqual(['off', 'folder'])
    for (const row of rows) model.reset(row.id)
    await vi.waitFor(() =>
      expect(minecraftSync.settings()).toEqual({
        minecraft: { kind: 'auto' },
        minecraftPreview: { kind: 'auto' }
      })
    )
  } finally {
    scope.dispose()
  }
})

it('clears a Preview release when resetting the Vanilla Packs edition to Stable', async () => {
  const { scope, model } = fixture()
  try {
    updatePreference('vanillaEdition', 'preview')
    updatePreference('vanillaVersion', '1.26.70.21')
    await whenSettled()
    const values = usePreferenceValues()
    expect(values.vanillaVersion()).toBe('1.26.70.21')
    model.reset('vanillaEdition')
    await whenSettled()
    expect(values.vanillaEdition()).toBe('stable')
    expect(values.vanillaVersion()).toBe('')
  } finally {
    resetPreference('vanillaEdition')
    resetPreference('vanillaVersion')
    scope.dispose()
  }
})

it.each(['Settings', 'Run menu'])(
  'keeps a later folder choice from the %s after both destinations are reset',
  async source => {
    const { scope, model, minecraftSync, runBuild } = fixture()
    const first = Promise.withResolvers<void>()
    runBuild.mockReturnValueOnce(first.promise)
    try {
      await minecraftSync.loadInstalls()
      await whenSettled()
      model.reset('machine.minecraft')
      model.reset('machine.minecraftPreview')
      await vi.waitFor(() => expect(runBuild).toHaveBeenCalled())
      if (source === 'Settings') model.change('machine.minecraftPreview', 'choose')
      else void minecraftSync.chooseFolder()
      await vi.waitFor(() => expect(native.pickNativeMinecraftDirectory).toHaveBeenCalledOnce())
      first.resolve()
      await vi.waitFor(() => expect(runBuild).toHaveBeenCalledTimes(3))
      expect(minecraftSync.settings()).toEqual({
        minecraft: { kind: 'auto' },
        minecraftPreview: { kind: 'folder', path: '/later' }
      })
    } finally {
      first.resolve()
      scope.dispose()
    }
  }
)

it('names the Blockintosh profile that Automatic builds into', async () => {
  native.listMinecraftInstalls.mockResolvedValueOnce([
    { edition: 'stable', launcher: 'blockintosh', profile: 'Survival', comMojang: '/com.mojang' }
  ])
  const { scope, model, minecraftSync } = fixture()
  try {
    await minecraftSync.loadInstalls()
    await whenSettled()
    const field = model.fields().find(row => row.id === 'machine.minecraft')
    const automatic = field?.options?.find(option => option.value === 'auto')
    expect(automatic?.description).toBe('Blockintosh profile “Survival”: /com.mojang')
  } finally {
    scope.dispose()
  }
})

it('shows the active environment override beside a saved Off setting', async () => {
  native.listMinecraftInstalls.mockResolvedValueOnce([
    { edition: 'stable', launcher: 'environment', comMojang: '/override' }
  ])
  const { scope, model, minecraftSync } = fixture()
  try {
    await minecraftSync.loadInstalls()
    await whenSettled()
    const field = model.fields().find(row => row.id === 'machine.minecraft')
    expect(field?.value).toBe('off')
    expect(field?.description).toContain('SALP_COM_MOJANG_PATH')
    expect(field?.description).toContain('/override')
  } finally {
    scope.dispose()
  }
})
