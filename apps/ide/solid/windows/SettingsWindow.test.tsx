import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import {
  createPreferenceStore,
  IDE_PREFERENCES,
  IDE_SETTINGS_CATEGORIES,
  IDE_SETTINGS_SECTIONS,
  UPDATES_SETTINGS_SECTION
} from '../../app/utils/idePreferences'
import { editorPanelLayoutCache } from '../../app/workbench/panels/editorPanelLayoutCache'
import type { SettingsField, SettingsModel, SettingsSnapshot } from './contracts'
import { SettingFieldRow } from './SettingsFields'
import { SettingsWindow } from './SettingsWindow'

function commandStubs(
  overrides: Partial<SettingsModel['commands']> = {}
): SettingsModel['commands'] {
  return {
    close() {},
    clearEditorPanelCache() {},
    preference() {},
    resetPreference() {},
    editorDefault() {},
    chooseWorkflow() {},
    colorMode() {},
    buildProfile() {},
    reloadPolicy() {},
    theme() {},
    loadKeybindPage: async () => ({ title: '', actions: [] }),
    draftKeybind: () => ({ keys: [], complete: false, conflicts: [] }),
    capture: () => false,
    removeKeybind() {},
    resetKeybind() {},
    vanilla: {
      loadReleases() {},
      loadStorage() {},
      removeStorage() {},
      request() {},
      refresh() {}
    },
    updates: { check() {}, download() {}, installVersion() {}, openReleases() {}, restart() {} },
    server: {
      updateSettings() {},
      loadVersions() {},
      openLocalNetworkSettings() {},
      manageWorlds() {}
    },
    ...overrides
  }
}

it('associates settings descriptions with shared controls and preserves secrets and numeric bounds', async () => {
  const changed = vi.fn()
  const fields: SettingsField[] = [
    {
      id: 'name',
      section: 'editor',
      kind: 'text',
      label: 'Display name',
      description: 'Shown in generated files',
      value: 'Example'
    },
    {
      id: 'token',
      section: 'editor',
      kind: 'secret',
      label: 'Access token',
      description: 'Used to authenticate requests',
      value: 'private-token'
    },
    {
      id: 'count',
      section: 'editor',
      kind: 'number',
      label: 'Preview count',
      description: 'Number of previews to render',
      value: '3',
      min: 1,
      max: 3
    },
    {
      id: 'enabled',
      section: 'editor',
      kind: 'boolean',
      label: 'Show previews',
      description: 'Display previews alongside files',
      value: true
    },
    {
      id: 'mode',
      section: 'editor',
      kind: 'select',
      label: 'Preview mode',
      description: 'Choose the preview renderer',
      value: 'fast',
      options: [
        { label: 'Fast', value: 'fast' },
        { label: 'Detailed', value: 'detailed' }
      ]
    }
  ]
  const view = render(() =>
    fields.map(field => <SettingFieldRow field={field} onChange={changed} />)
  )
  try {
    flush()
    const name = view.getByRole('textbox', { name: 'Display name' })
    expect(name.id).toMatch(/^setting-name-/)
    expect(name.closest('[role=group]')?.getAttribute('aria-describedby')).toBeTruthy()
    fireEvent.input(name, { target: { value: 'Renamed' } })
    expect(changed).toHaveBeenLastCalledWith('name', 'Renamed')

    const secret = view.container.querySelector<HTMLInputElement>('input[type=password]')!
    expect(view.getByText('Access token').closest('label')?.htmlFor).toBe(secret.id)
    expect(secret.value).toBe('private-token')
    expect(
      document.getElementById(secret.closest('[role=group]')!.getAttribute('aria-describedby')!)
        ?.textContent
    ).toBe('Used to authenticate requests')
    fireEvent.input(secret, { target: { value: 'new-token' } })
    expect(changed).toHaveBeenLastCalledWith('token', 'new-token')

    // ui-sdk's number input is a text field; its bounds show on the stepper at the limit.
    const number = view.getByRole('textbox', { name: 'Preview count' })
    expect(view.getByRole('button', { name: 'Increase value' }).hasAttribute('data-disabled')).toBe(
      true
    )
    fireEvent.click(view.getByRole('button', { name: 'Decrease value' }))
    flush()
    expect(changed).toHaveBeenLastCalledWith('count', 2)
    fireEvent.input(number, { target: { value: '' } })
    flush()
    expect(changed).toHaveBeenLastCalledWith('count', null)

    fireEvent.click(view.getByRole('switch', { name: 'Show previews' }))
    flush()
    expect(changed).toHaveBeenLastCalledWith('enabled', false)
    // Two short options render as a segmented control.
    fireEvent.click(
      within(view.getByRole('radiogroup', { name: 'Preview mode' })).getByRole('radio', {
        name: 'Detailed'
      })
    )
    flush()
    expect(changed).toHaveBeenLastCalledWith('mode', 'detailed')
  } finally {
    view.unmount()
  }
})

it('offers an explicit editor cache clear action without closing settings or touching open-editor state', async () => {
  const cache = editorPanelLayoutCache()
  const openLayout = {
    sizes: { outline: 320 },
    open: { outline: true },
    collapsed: { outline: false },
    activeMobileTab: 'outline'
  }
  cache.save(
    { workspace: 'settings-cache', editor: 'json-form', resource: 'BP/test.json' },
    openLayout
  )
  const close = vi.fn()
  const clear = vi.fn(() => cache.clear())
  const model: SettingsModel = {
    getSnapshot: () => ({
      open: true,
      hasProject: false,
      colorMode: 'system',
      buildProfile: 'dev',
      buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
      sections: IDE_SETTINGS_SECTIONS,
      categories: IDE_SETTINGS_CATEGORIES,
      initialSection: null,
      server: null,
      fields: [],
      themes: [],
      globalThemes: { light: null, dark: null },
      workspaceThemes: { light: null, dark: null }
    }),
    subscribe: () => () => {},
    commands: commandStubs({ close, clearEditorPanelCache: clear })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    fireEvent.click(await screen.findByRole('button', { name: 'Files & Tabs' }))
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Clear cached editor panel layouts' }))
    expect(clear).toHaveBeenCalledTimes(1)
    expect(cache.stats().entries).toBe(0)
    expect(openLayout.sizes.outline).toBe(320)
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy()
  } finally {
    view.unmount()
    cache.clear('settings-cache')
  }
})

it('closes Settings before navigating to server worlds', async () => {
  let snapshot: SettingsSnapshot = {
    open: true,
    hasProject: true,
    colorMode: 'system',
    buildProfile: 'dev',
    buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
    initialSection: 'dedicated-server',
    sections: [{ id: 'dedicated-server', label: 'Dedicated Server' }],
    fields: [],
    themes: [],
    globalThemes: { light: null, dark: null },
    workspaceThemes: { light: null, dark: null },
    server: {
      available: true,
      status: null,
      versions: null,
      log: [],
      pending: null,
      error: null,
      settings: {
        edition: 'stable',
        port: 19132,
        gameMode: 'creative',
        difficulty: 'peaceful',
        allowCheats: true,
        operatorByDefault: true,
        allowList: false,
        vmMemoryGib: 4,
        vmCpus: 2
      }
    }
  }
  let notify = () => {}
  const manageWorlds = vi.fn(() =>
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
  )
  const close = vi.fn(() => {
    snapshot = { ...snapshot, open: false }
    notify()
  })
  const model: SettingsModel = {
    getSnapshot: () => snapshot,
    subscribe: listener => {
      notify = listener
      return () => {
        notify = () => {}
      }
    },
    commands: commandStubs({
      close,
      server: {
        updateSettings() {},
        loadVersions() {},
        openLocalNetworkSettings() {},
        manageWorlds
      }
    })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Manage Worlds' }))
    expect(close).toHaveBeenCalledOnce()
    expect(manageWorlds).not.toHaveBeenCalled()
    flush()
    await waitFor(() => expect(manageWorlds).toHaveBeenCalledOnce())
  } finally {
    view.unmount()
  }
})

it('searches every page, shows live controls in results and reveals bespoke settings on their page', async () => {
  const preference = vi.fn()
  const fields: SettingsField[] = [
    {
      id: 'editorWordWrap',
      section: 'editor',
      group: 'display',
      kind: 'boolean',
      label: 'Word wrap',
      description: 'Wrap long lines',
      keywords: 'soft wrap',
      value: true,
      default: true
    },
    {
      id: 'fontSize',
      section: 'editor',
      group: 'typography',
      kind: 'number',
      label: 'Font size',
      value: 13,
      default: 13,
      min: 10,
      max: 24
    }
  ]
  const model: SettingsModel = {
    getSnapshot: () => ({
      open: true,
      hasProject: true,
      colorMode: 'system',
      buildProfile: 'dev',
      buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
      sections: IDE_SETTINGS_SECTIONS,
      categories: IDE_SETTINGS_CATEGORIES,
      initialSection: null,
      server: null,
      fields,
      themes: [],
      globalThemes: { light: null, dark: null },
      workspaceThemes: { light: null, dark: null }
    }),
    subscribe: () => () => {},
    commands: commandStubs({ preference })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    const search = screen.getByRole('textbox', { name: 'Search settings…' })
    fireEvent.input(search, { target: { value: 'soft' } })
    flush()
    expect(screen.getByText('1 result')).toBeTruthy()
    fireEvent.click(screen.getByRole('switch', { name: 'Word wrap' }))
    flush()
    expect(preference).toHaveBeenLastCalledWith('editorWordWrap', false)

    fireEvent.input(search, { target: { value: 'build mode' } })
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Show Project build profile' }))
    flush()
    expect(screen.getByRole('heading', { name: 'Build' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Project build profile' })).toBeTruthy()

    fireEvent.input(search, { target: { value: 'nothing-matches-this' } })
    flush()
    expect(screen.getByText('No settings match')).toBeTruthy()
  } finally {
    view.unmount()
  }
})

it('collects modified settings and resets one or all of them', async () => {
  const resetPreference = vi.fn()
  const fields: SettingsField[] = [
    {
      id: 'fontSize',
      section: 'editor',
      group: 'typography',
      kind: 'number',
      label: 'Font size',
      value: 16,
      default: 13,
      min: 10,
      max: 24
    },
    {
      id: 'editorWordWrap',
      section: 'editor',
      group: 'display',
      kind: 'boolean',
      label: 'Word wrap',
      value: false,
      default: true
    },
    {
      id: 'tabSize',
      section: 'editor',
      group: 'editing',
      kind: 'number',
      label: 'Tab size',
      value: 4,
      default: 4
    }
  ]
  const model: SettingsModel = {
    getSnapshot: () => ({
      open: true,
      hasProject: false,
      colorMode: 'system',
      buildProfile: 'dev',
      buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
      sections: IDE_SETTINGS_SECTIONS,
      categories: IDE_SETTINGS_CATEGORIES,
      initialSection: 'modified',
      server: null,
      fields,
      themes: [],
      globalThemes: { light: null, dark: null },
      workspaceThemes: { light: null, dark: null }
    }),
    subscribe: () => () => {},
    commands: commandStubs({ resetPreference })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    expect(screen.getByRole('heading', { name: 'Modified settings' })).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Tab size' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Show Color mode' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reset Font size to default' }))
    expect(resetPreference).toHaveBeenLastCalledWith('fontSize')
    fireEvent.click(screen.getByRole('button', { name: 'Reset all' }))
    flush()
    fireEvent.click(await screen.findByRole('button', { name: 'Reset' }))
    await waitFor(() => expect(resetPreference).toHaveBeenCalledWith('editorWordWrap'))
  } finally {
    view.unmount()
  }
})

it('shows the workflow presets above a per-file-type editor table and searches file types', async () => {
  const editorDefault = vi.fn()
  const preference = vi.fn()
  const fields: SettingsField[] = [
    {
      id: 'editorWorkflow',
      section: 'editors',
      group: 'workflow',
      kind: 'select',
      label: 'How you work',
      value: 'balanced',
      default: 'balanced',
      options: [
        { label: 'Visual', value: 'artist' },
        { label: 'Hybrid', value: 'balanced' },
        { label: 'Code', value: 'coder' },
        { label: 'Custom', value: 'custom' }
      ]
    }
  ]
  const model: SettingsModel = {
    getSnapshot: () => ({
      open: true,
      hasProject: false,
      colorMode: 'system',
      buildProfile: 'dev',
      buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
      sections: IDE_SETTINGS_SECTIONS,
      categories: IDE_SETTINGS_CATEGORIES,
      initialSection: 'editors',
      server: null,
      fields,
      themes: [],
      globalThemes: { light: null, dark: null },
      workspaceThemes: { light: null, dark: null },
      editorDefaults: [
        {
          id: 'particle',
          label: 'Particles',
          icon: 'sparkles',
          value: 'particle-edit',
          options: [
            { value: 'text', label: 'Text Editor' },
            { value: 'particle-edit', label: 'Particle Studio' }
          ]
        }
      ]
    }),
    subscribe: () => () => {},
    commands: commandStubs({ editorDefault, preference })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'How you work' })).getByRole('radio', {
        name: 'Code'
      })
    )
    expect(preference).toHaveBeenLastCalledWith('editorWorkflow', 'coder')
    screen.getAllByRole('button', { name: /Default editor for Particles/ })
    fireEvent.input(screen.getByRole('textbox', { name: 'Search settings…' }), {
      target: { value: 'particle studio' }
    })
    flush()
    screen.getAllByRole('button', { name: /Default editor for Particles/ })
  } finally {
    view.unmount()
  }
})

it('edits, persists, searches and resets a text preference', async () => {
  const saved = new Map<string, string>()
  const store = createPreferenceStore({
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      saved.set(key, value)
    }
  } as unknown as Storage)
  const preference = vi.fn((id: string, value: unknown) => {
    if (id === 'previewLocale') store.update('previewLocale', String(value))
  })
  const resetPreference = vi.fn(() => store.reset('previewLocale'))
  const model: SettingsModel = {
    getSnapshot: () => ({
      open: true,
      hasProject: true,
      colorMode: 'system',
      buildProfile: 'dev',
      buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
      sections: IDE_SETTINGS_SECTIONS,
      categories: IDE_SETTINGS_CATEGORIES,
      initialSection: 'preview',
      server: null,
      fields: [
        {
          id: 'previewLocale',
          ...IDE_PREFERENCES.previewLocale,
          value: store.snapshot().previewLocale
        }
      ],
      themes: [],
      globalThemes: { light: null, dark: null },
      workspaceThemes: { light: null, dark: null }
    }),
    subscribe: listener => store.subscribe(() => listener()),
    commands: commandStubs({ preference, resetPreference })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    const locale = screen.getByRole('textbox', {
      name: 'Preview locale'
    }) as HTMLInputElement
    expect(locale.value).toBe('en_US')
    fireEvent.input(locale, { target: { value: 'de_DE' } })
    flush()
    expect(preference).toHaveBeenLastCalledWith('previewLocale', 'de_DE')
    expect(saved.get(IDE_PREFERENCES.previewLocale.key)).toBe('de_DE')
    fireEvent.click(await screen.findByRole('button', { name: 'Reset Preview locale to default' }))
    flush()
    expect(resetPreference).toHaveBeenCalledWith('previewLocale')
    expect(saved.get(IDE_PREFERENCES.previewLocale.key)).toBe('en_US')
    expect(
      (screen.getByRole('textbox', { name: 'Preview locale' }) as HTMLInputElement).value
    ).toBe('en_US')
    fireEvent.input(screen.getByRole('textbox', { name: 'Search settings…' }), {
      target: { value: 'translation' }
    })
    flush()
    expect(screen.getByRole('textbox', { name: 'Preview locale' })).toBeTruthy()
  } finally {
    view.unmount()
    store.dispose()
  }
})

function updateSettings(updates: SettingsSnapshot['updates']): SettingsSnapshot {
  return {
    open: true,
    hasProject: false,
    colorMode: 'system',
    buildProfile: 'dev',
    buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
    initialSection: 'updates',
    sections: [UPDATES_SETTINGS_SECTION],
    fields: [],
    themes: [],
    globalThemes: { light: null, dark: null },
    workspaceThemes: { light: null, dark: null },
    server: null,
    updates
  }
}
it('confirms a downgrade before downloading an older release', async () => {
  const download = vi.fn()
  const snapshot = updateSettings({
    currentVersion: '0.2.1-nightly.1',
    channel: 'stable',
    phase: 'available',
    checking: false,
    update: { version: '0.2.0', channel: 'stable', downgrade: true },
    progress: null,
    error: null
  })
  const model: SettingsModel = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    commands: commandStubs({
      updates: { check() {}, download, installVersion() {}, openReleases() {}, restart() {} }
    })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    expect(screen.getByText(/newer than the stable channel/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Download Salp IDE 0.2.0' }))
    flush()
    expect(download).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('alertdialog', { name: 'Switch to Salp IDE 0.2.0?' })
    expect(within(dialog).getByText(/keep a backup/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
    flush()
    await waitFor(() => expect(download).toHaveBeenCalledOnce())
  } finally {
    view.unmount()
  }
})

it('keeps the version picker collapsed and confirms before installing', async () => {
  const installVersion = vi.fn()
  const snapshot = updateSettings({
    currentVersion: '0.3.0',
    channel: 'stable',
    phase: 'idle',
    checking: false,
    update: null,
    progress: null,
    error: null
  })
  const model: SettingsModel = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    commands: commandStubs({
      updates: { check() {}, download() {}, installVersion, openReleases() {}, restart() {} }
    })
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    expect(screen.queryByRole('textbox', { name: 'Release version' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Choose version' }))
    flush()
    fireEvent.input(screen.getByRole('textbox', { name: 'Release version' }), {
      target: { value: ' 0.2.0 ' }
    })
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Install Salp IDE 0.2.0' }))
    flush()
    const dialog = await screen.findByRole('alertdialog', { name: 'Install Salp IDE 0.2.0?' })
    expect(within(dialog).getByText(/can break projects/)).toBeTruthy()
    expect(installVersion).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
    flush()
    await waitFor(() => expect(installVersion).toHaveBeenCalledWith('0.2.0'))
  } finally {
    view.unmount()
  }
})

it('marks a linked setting only briefly', async () => {
  const model: SettingsModel = {
    getSnapshot: () => ({
      open: true,
      hasProject: true,
      colorMode: 'system',
      buildProfile: 'dev',
      buildProfiles: [{ name: 'dev', description: 'Debug to Minecraft' }],
      sections: IDE_SETTINGS_SECTIONS,
      categories: IDE_SETTINGS_CATEGORIES,
      initialSection: 'build#reload-after-builds',
      reloadPolicy: 'smart',
      server: null,
      fields: [],
      themes: [],
      globalThemes: { light: null, dark: null },
      workspaceThemes: { light: null, dark: null }
    }),
    subscribe: () => () => {},
    commands: commandStubs()
  }
  const view = render(() => <SettingsWindow model={model} />)
  try {
    flush()
    const row = document.querySelector<HTMLElement>('[data-setting="reload-after-builds"]')!
    expect(row.hasAttribute('data-highlighted')).toBe(true)
    await vi.waitFor(() => expect(row.contains(document.activeElement)).toBe(true))
    await vi.waitFor(() => expect(row.hasAttribute('data-highlighted')).toBe(false), 3000)
  } finally {
    view.unmount()
  }
})
