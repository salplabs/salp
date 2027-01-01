import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createPreferenceStore } from '../idePreferences'
import { IDE_PREFERENCES } from '../preferenceDefinitions'
import { UPDATES_SETTINGS_SECTION } from '../sections'
import { editorPanelLayoutCache } from '~/workbench/editorPanels/editorPanelLayoutCache'
import type { NativeUpdater } from '~/shell/useNativeUpdate'
import type { SettingsField } from '../fields'
import { testSettings } from './testSettings'
import { SettingFieldRow } from './SettingsFields'
import { SettingsWindow } from './SettingsWindow'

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
  const settings = testSettings(
    {
      hasProject: false
    },
    { close, clearEditorPanelCache: clear }
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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
  const [open, setOpen] = createSignal(true)
  const manageWorlds = vi.fn(() =>
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
  )
  const close = vi.fn(() => {
    setOpen(false)
  })
  const server = {
    status: null,
    versions: null,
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
    },
    updateSettings() {},
    loadVersions() {},
    openLocalNetworkSettings() {},
    manageWorlds
  }
  const settings = testSettings(
    () => ({
      open: open(),
      initialSection: 'dedicated-server',
      sections: [{ id: 'dedicated-server', label: 'Dedicated Server' }],
      server
    }),
    { close }
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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

it.each(['on its page', 'in search results'])(
  'keeps a control and its focus while its setting changes %s',
  async place => {
    const [value, setValue] = createSignal('Example')
    const field = (): SettingsField => ({
      id: 'name',
      section: 'editor',
      kind: 'text',
      label: 'Display name',
      value: value(),
      default: 'Example'
    })
    const settings = testSettings(
      () => ({
        initialSection: 'editor',
        sections: [{ id: 'editor', label: 'Editor' }],
        fields: [field()]
      }),
      { change: (_id: string, next: unknown) => void setValue(next as string) }
    )
    const view = render(() => <SettingsWindow settings={settings} />)
    try {
      flush()
      if (place === 'in search results') {
        fireEvent.input(screen.getByRole('textbox', { name: 'Search settings…' }), {
          target: { value: 'display' }
        })
        flush()
      }
      const name = screen.getByRole('textbox', { name: 'Display name' })
      name.focus()
      fireEvent.input(name, { target: { value: 'Renamed' } })
      flush()
      expect(document.activeElement).toBe(name)
      setValue('Changed elsewhere')
      flush()
      expect(name).toHaveProperty('value', 'Changed elsewhere')
      expect(name.isConnected).toBe(true)
    } finally {
      view.unmount()
    }
  }
)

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
  const settings = testSettings(
    {
      fields
    },
    { change: preference }
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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
  const settings = testSettings(
    {
      hasProject: false,
      initialSection: 'modified',
      fields
    },
    { reset: resetPreference }
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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
  const settings = testSettings(
    {
      hasProject: false,
      initialSection: 'editors',
      fields,
      editorDefaults: [
        {
          id: 'particle',
          label: 'Particles',
          icon: 'sparkles',
          balanced: 'particle-edit',
          artist: 'particle-edit',
          value: 'particle-edit',
          options: [
            { value: 'text', label: 'Text Editor' },
            { value: 'particle-edit', label: 'Particle Studio' }
          ]
        }
      ]
    },
    { setEditorDefault: editorDefault, change: preference }
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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
  const [changes, setChanges] = createSignal(0)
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
  store.subscribe(() => setChanges(count => count + 1))
  const settings = testSettings(
    {
      initialSection: 'preview',
      fields: [
        {
          id: 'previewLocale',
          ...IDE_PREFERENCES.previewLocale,
          get value() {
            changes()
            return store.snapshot().previewLocale
          }
        }
      ]
    },
    { change: preference, reset: resetPreference }
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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

function updateSettings(
  state: Partial<ReturnType<NativeUpdater['state']>>,
  actions: Partial<NativeUpdater> = {}
) {
  const idle = { phase: 'idle', checking: false, update: null, progress: null, error: null }
  return testSettings({
    initialSection: 'updates',
    sections: [UPDATES_SETTINGS_SECTION],
    updateChannel: 'stable',
    updater: { state: () => ({ ...idle, ...state }), ...actions }
  })
}

it('confirms a downgrade before downloading an older release', async () => {
  const download = vi.fn()
  const settings = updateSettings(
    {
      phase: 'available',
      update: {
        version: '0.2.0',
        currentVersion: '0.2.1-nightly.1',
        channel: 'stable',
        notes: null,
        downgrade: true
      }
    },
    { download }
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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
  const settings = updateSettings({}, { installVersion })
  const view = render(() => <SettingsWindow settings={settings} />)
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
  const settings = testSettings(
    {
      initialSection: 'build#reload-after-builds',
      reloadPolicy: 'smart'
    },
    {}
  )
  const view = render(() => <SettingsWindow settings={settings} />)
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
