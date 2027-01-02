import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { createRoot, createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { APP_PREFERENCES } from '../preferenceDefinitions'
import { IDE_SETTINGS_SECTIONS } from '../sections'
import { createScriptTypes } from '../scriptTypes'
import type { VanillaSettings } from '../vanillaSettings'
import { testModel } from '../../../test/testState'
import { testSettings } from './testSettings'
import { SettingsWindow } from './SettingsWindow'

type VanillaState = {
  releases: ReturnType<VanillaSettings['releases']>
  storage: ReturnType<VanillaSettings['storage']>
  packs: { state: ReturnType<VanillaSettings['packs']['state']>; canDownload: boolean }
}
const vanilla: VanillaState = {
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
    projectListed: true,
    loaded: true,
    loading: false,
    error: null,
    removing: ['bds-1.21.50'],
    entries: [
      {
        area: 'vanilla',
        areaLabel: 'Vanilla packs 1.21.50',
        scope: 'device',
        rebuildable: true,
        removable: true,
        backend: 'files',
        inUse: false,
        id: 'vanilla-1.21.50',
        label: 'Vanilla packs 1.21.50',
        bytes: 150 * 1024 * 1024
      },
      {
        area: 'bds',
        areaLabel: 'Dedicated server 1.21.50',
        scope: 'device',
        rebuildable: true,
        removable: true,
        backend: 'files',
        inUse: false,
        id: 'bds-1.21.50',
        label: 'Dedicated server 1.21.50',
        bytes: 2048
      },
      {
        id: 'ide:',
        label: 'Recent projects',
        areaLabel: 'Recent projects',
        bytes: 5,
        area: 'ide',
        scope: 'device',
        backend: 'files',
        inUse: false,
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
        backend: 'files',
        inUse: false,
        rebuildable: false,
        removable: true
      }
    ]
  }
}

type Commands = {
  loadReleases?: () => void
  loadStorage?: () => void
  removeStorage?: () => void
  request?: () => void
}

function model(
  initialSection: string,
  { request = vi.fn(), ...commands }: Commands = {},
  { vanilla: shown = vanilla, ...values }: { vanilla?: VanillaState } & Record<string, unknown> = {}
) {
  return testSettings({
    initialSection,
    vanilla: testModel<VanillaSettings>(
      () => ({
        ...shown,
        packs: testModel<VanillaSettings['packs']>(() => shown.packs, { request, refresh: vi.fn() })
      }),
      {
        loadReleases: vi.fn(),
        loadStorage: vi.fn(),
        removeStorage: vi.fn(),
        ...commands
      },
      ['packs']
    ),
    fields: [
      { id: 'vanillaEdition', ...APP_PREFERENCES.vanillaEdition, value: 'stable' },
      { id: 'vanillaVersion', ...APP_PREFERENCES.vanillaVersion, value: '' }
    ],
    ...values
  })
}

it('shows the vanilla edition, pin and installed release, linking to storage', async () => {
  const commands = { request: vi.fn(), loadStorage: vi.fn(), removeStorage: vi.fn() }
  const view = render(() => <SettingsWindow settings={model('vanilla', commands)} />)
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
  const view = render(() => <SettingsWindow settings={model('storage', commands)} />)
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
    loadVersions: vi.fn(),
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
      settings={model('dedicated-server', commands, {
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
      entries: [
        {
          ...vanilla.storage.entries[1]!,
          id: 'running',
          areaLabel: 'Running server',
          label: 'Running server',
          bytes: 2048,
          inUse: true
        }
      ]
    }
  }
  const view = render(() => (
    <SettingsWindow settings={model('storage', commands, { vanilla: state })} />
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
    <SettingsWindow settings={model('vanilla', { request }, { vanilla: missing })} />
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
  const again = render(() => (
    <SettingsWindow settings={model('vanilla', {}, { vanilla: failed })} />
  ))
  try {
    flush()
    expect(await screen.findByText('Download failed')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledOnce()
  } finally {
    again.unmount()
  }
})

it('can update the types when none were downloaded', async () => {
  const read = vi.fn(async (update: boolean) => ({
    modules: update ? [{ name: '@minecraft/server', version: '2.0.0', pack: 'BP' }] : [],
    problems: []
  }))
  const scriptTypes = createRoot(() =>
    createScriptTypes({ connection: () => ({ scriptModules: read }) })
  )
  const view = render(() => <SettingsWindow settings={model('vanilla', {}, { scriptTypes })} />)
  try {
    flush()
    expect(await screen.findByText('Salp has downloaded no types for this project.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Update Script API types' }))
    expect(await screen.findByText('2.0.0 · BP')).toBeTruthy()
  } finally {
    view.unmount()
  }
})

it('lists the Minecraft modules of the scripts and updates them only on request', async () => {
  const read = vi.fn(async (update: boolean) => ({
    modules: [
      { name: '@minecraft/server', version: update ? '2.1.0-b2' : '2.1.0-b1', pack: 'BP' },
      { name: '@minecraft/vanilla-data', version: '1.21.90', pack: null }
    ],
    problems: update ? ['npm is not reachable.'] : []
  }))
  const [connection, setConnection] = createSignal<{ scriptModules: typeof read } | null>(null)
  const scriptTypes = createRoot(() => createScriptTypes({ connection }))
  const view = render(() => <SettingsWindow settings={model('vanilla', {}, { scriptTypes })} />)
  try {
    flush()
    expect(await screen.findByText('Open a project to see its modules.')).toBeTruthy()
    setConnection({ scriptModules: read })
    flush()
    expect(await screen.findByText('2.1.0-b1 · BP')).toBeTruthy()
    expect(screen.getByText('1.21.90')).toBeTruthy()
    expect(read.mock.calls).toEqual([[false]])
    fireEvent.click(screen.getByRole('button', { name: 'Update Script API types' }))
    expect(await screen.findByText('2.1.0-b2 · BP')).toBeTruthy()
    expect(screen.getByText('npm is not reachable.')).toBeTruthy()
    expect(read.mock.calls).toEqual([[false], [true]])
  } finally {
    view.unmount()
  }
})
