import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import {
  IDE_PREFERENCES,
  IDE_SETTINGS_CATEGORIES,
  IDE_SETTINGS_SECTIONS
} from '../../app/utils/idePreferences'
import type {
  SettingsCommands,
  SettingsModel,
  SettingsSnapshot,
  VanillaSettingsSnapshot
} from './contracts'
import { SettingsWindow } from './SettingsWindow'

const vanilla: VanillaSettingsSnapshot = {
  releases: { loading: false, error: null, entries: [] },
  packs: {
    state: {
      status: {
        kind: 'installed',
        version: { edition: 'stable', version: '1.21.50', revision: 'r1' }
      },
      install: { kind: 'idle' }
    },
    canDownload: true
  },
  storage: {
    loaded: true,
    loading: false,
    error: null,
    removing: ['bds-1.21.50'],
    entries: [
      { id: 'vanilla-1.21.50', label: 'Vanilla packs 1.21.50', bytes: 150 * 1024 * 1024 },
      { id: 'bds-1.21.50', label: 'Dedicated server 1.21.50', bytes: 2048 },
      {
        id: 'ide:',
        label: 'Recent projects',
        areaLabel: 'Recent projects',
        bytes: 5,
        area: 'ide',
        scope: 'device',
        rebuildable: false,
        removable: false
      },
      {
        id: 'salp/.local/trash:',
        label: 'Trash',
        bytes: 10,
        files: 1,
        area: 'projectTrash',
        areaLabel: 'Trash',
        scope: 'project',
        rebuildable: false,
        removable: true
      }
    ]
  }
}

function model(
  initialSection: string,
  commands: Partial<SettingsCommands['vanilla']> = {},
  state: Partial<SettingsSnapshot> = {}
): SettingsModel {
  return {
    getSnapshot: () => ({
      open: true,
      hasProject: true,
      colorMode: 'system',
      buildMode: 'debug',
      sections: IDE_SETTINGS_SECTIONS,
      categories: IDE_SETTINGS_CATEGORIES,
      initialSection,
      server: null,
      vanilla,
      themes: [],
      globalThemes: { light: null, dark: null },
      workspaceThemes: { light: null, dark: null },
      fields: [
        { id: 'vanillaEdition', ...IDE_PREFERENCES.vanillaEdition, value: 'stable' },
        { id: 'vanillaVersion', ...IDE_PREFERENCES.vanillaVersion, value: '' }
      ],
      ...state
    }),
    subscribe: () => () => {},
    commands: {
      close() {},
      clearEditorPanelCache() {},
      preference() {},
      resetPreference() {},
      editorDefault() {},
      chooseWorkflow() {},
      colorMode() {},
      buildMode() {},
      theme() {},
      loadKeybindPage: async () => ({ title: '', actions: [] }),
      capture: () => false,
      resetKeybind() {},
      vanilla: {
        loadReleases: vi.fn(),
        loadStorage: vi.fn(),
        removeStorage: vi.fn(),
        request: vi.fn(),
        refresh: vi.fn(),
        ...commands
      },
      server: {
        updateSettings() {},
        loadVersions() {},
        openLocalNetworkSettings() {},
        manageWorlds() {}
      }
    }
  }
}

it('shows the vanilla edition, pin and installed release, linking to storage', async () => {
  const commands = { request: vi.fn(), loadStorage: vi.fn(), removeStorage: vi.fn() }
  const view = render(() => <SettingsWindow model={model('vanilla', commands)} />)
  try {
    flush()
    expect(await screen.findByRole('combobox', { name: 'Release' })).toBeTruthy()
    expect(screen.getByText('Minecraft 1.21.50')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Install another…' }))
    expect(commands.request).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Manage storage' }))
    flush()
    expect(await screen.findByText('Vanilla packs 1.21.50')).toBeTruthy()
    expect(screen.getByText('This device')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Release' })).toBeNull()
    expect(commands.loadStorage).toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})

it('lists downloads with sizes and removes one at a time', async () => {
  const commands = { loadStorage: vi.fn(), removeStorage: vi.fn() }
  const view = render(() => <SettingsWindow model={model('storage', commands)} />)
  try {
    flush()
    const row = (await screen.findByText('Vanilla packs 1.21.50')).closest(
      '[data-storage-entry]'
    ) as HTMLElement
    expect(within(row).getByText('157 MB')).toBeTruthy()
    expect(screen.getByText(/3 items · 157 MB/)).toBeTruthy()
    const kept = screen.getByText('Recent projects').closest('[data-storage-entry]') as HTMLElement
    expect(within(kept).getByText(/Salp needs these to keep working/)).toBeTruthy()
    expect(within(kept).queryByRole('button')).toBeNull()
    const project = (await screen.findByText('Trash')).closest(
      '[data-storage-entry]'
    ) as HTMLElement
    expect(screen.getByText('This project')).toBeTruthy()
    expect(within(project).getByText(/1 file · Removing deletes these files for good/)).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'Remove Vanilla packs 1.21.50' }))
    expect(commands.removeStorage).toHaveBeenCalledWith('vanilla-1.21.50')
    expect(
      (screen.getByRole('button', { name: 'Remove Dedicated server 1.21.50' }) as HTMLButtonElement)
        .disabled
    ).toBe(true)
  } finally {
    view.unmount()
  }
})

it('reports cache failures with a retry and links from the dedicated server page', async () => {
  const commands = { loadStorage: vi.fn(), removeStorage: vi.fn() }
  const failed = {
    ...vanilla,
    storage: { ...vanilla.storage, entries: [], removing: [], error: 'Disk is read-only' }
  }
  const server = {
    available: true,
    status: null,
    versions: null,
    log: [],
    pending: null,
    error: null,
    settings: {
      edition: 'stable' as const,
      port: 19132,
      gameMode: 'creative' as const,
      difficulty: 'peaceful' as const,
      allowCheats: true,
      operatorByDefault: true,
      allowList: false,
      vmMemoryGib: 4,
      vmCpus: 2
    }
  }
  const view = render(() => (
    <SettingsWindow
      model={model('dedicated-server', commands, {
        vanilla: failed,
        server,
        sections: [
          ...IDE_SETTINGS_SECTIONS,
          { id: 'dedicated-server', label: 'Dedicated Server', category: 'project' }
        ]
      })}
    />
  ))
  try {
    flush()
    fireEvent.click(await screen.findByRole('button', { name: 'Manage storage' }))
    flush()
    expect(await screen.findByText('Disk is read-only')).toBeTruthy()
    expect(screen.getByText('This device')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Release' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(commands.loadStorage).toHaveBeenCalledTimes(2)
  } finally {
    view.unmount()
  }
})

it('explains why active server downloads cannot be removed', async () => {
  const commands = { loadStorage: vi.fn(), removeStorage: vi.fn() }
  const state = {
    ...vanilla,
    storage: {
      ...vanilla.storage,
      removing: [],
      entries: [{ id: 'running', label: 'Running server', bytes: 2048, inUse: true }]
    }
  }
  const view = render(() => (
    <SettingsWindow model={model('storage', commands, { vanilla: state })} />
  ))
  try {
    flush()
    const button = (await screen.findByRole('button', {
      name: 'Remove Running server'
    })) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(screen.getByText('2 kB · In use; stop the server to remove')).toBeTruthy()
    fireEvent.click(button)
    expect(commands.removeStorage).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})

it('shows the shared missing, installing and failed states instead of its own copy', async () => {
  const request = vi.fn()
  const retry = vi.fn()
  const missing = {
    ...vanilla,
    packs: {
      state: { status: { kind: 'missing' as const }, install: { kind: 'idle' as const } },
      canDownload: false
    }
  }
  const view = render(() => (
    <SettingsWindow model={model('vanilla', { request }, { vanilla: missing })} />
  ))
  try {
    flush()
    fireEvent.click(await screen.findByRole('button', { name: 'Install ZIP…' }))
    expect(request).toHaveBeenCalledOnce()
    expect(screen.queryByLabelText('Vanilla release ZIP')).toBeNull()
  } finally {
    view.unmount()
  }
  const failed = {
    ...vanilla,
    packs: {
      state: {
        status: { kind: 'missing' as const },
        install: {
          kind: 'failed' as const,
          source: 'download' as const,
          message: 'GitHub is unreachable',
          retry
        }
      },
      canDownload: true
    }
  }
  const again = render(() => <SettingsWindow model={model('vanilla', {}, { vanilla: failed })} />)
  try {
    flush()
    expect(await screen.findByText('Download failed')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledOnce()
  } finally {
    again.unmount()
  }
})
