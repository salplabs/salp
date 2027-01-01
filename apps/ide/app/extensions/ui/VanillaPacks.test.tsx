import { render, fireEvent } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createUiExtensionHost, type UiExtensionHost } from '@salplabs/ide-extension-api'
import { bundledUiExtensions } from '../bundledUi'
import { createVanillaPacks } from '~/vanillaPacks/vanillaPacks'
import { withVanillaPacks } from './extensionResources'

const vanillaPacksExtension = bundledUiExtensions.find(
  item => item.manifest.id === 'salp-vanilla-packs'
)!

async function mountSidebar(host: UiExtensionHost) {
  host.install(vanillaPacksExtension.manifest, vanillaPacksExtension.activate)
  await host.enable(vanillaPacksExtension.manifest.id)
  const renderer = host.sidebarRenderer('extension.salp-vanilla-packs.explorer')!
  return render(() => renderer({ close() {} }))
}

it('browses installed files through public extension APIs and opens them using the host', async () => {
  const host = createUiExtensionHost()
  const resources = {
    ...packResources(),
    listPacks: vi.fn(async () => [{ id: 'installed', label: 'Vanilla 1.26.60.5' }]),
    listFiles: vi.fn(async () => [{ path: 'resource_pack/entity/bee.entity.json' }]),
    openFile: vi.fn(async () => {}),
    importFiles: vi.fn(async () => {}),
    importFile: vi.fn(async () => {})
  }
  host.bind({ showSidebar: () => true, resources })
  const view = await mountSidebar(host)
  try {
    await waitFor(() => {
      flush()
      expect(resources.listFiles).toHaveBeenCalledWith('installed')
    })
    expect(await screen.findByText('Resource pack')).toBeTruthy()
    expect(screen.getByText('Vanilla 1.26.60.5')).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByText('Read-only')).toBeTruthy()
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: 'Search vanilla files' })
    fireEvent.input(search, { target: { value: 'missing-file' } })
    expect(await screen.findByText('No matching files')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }))
    flush()
    expect(search.value).toBe('')
    expect(document.activeElement).toBe(search)
    fireEvent.input(search, { target: { value: 'bee' } })
    flush()
    const file = await screen.findByText('bee.entity.json')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    flush()
    expect(screen.getByRole('tree').contains(document.activeElement)).toBe(true)
    fireEvent.mouseDown(file)
    flush()
    expect(screen.getByText('1 selected')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Import selected' }).closest('footer')).toBeTruthy()
    fireEvent.click(file)
    await waitFor(() =>
      expect(resources.openFile).toHaveBeenCalledWith(
        'installed',
        'resource_pack/entity/bee.entity.json',
        expect.any(AbortSignal)
      )
    )
    resources.importFiles.mockRejectedValueOnce(new Error('Open a project before importing files'))
    fireEvent.click(screen.getByRole('button', { name: 'Import selected' }))
    expect(await screen.findByText('Could not import files')).toBeTruthy()
    expect(screen.getByText('Open a project before importing files')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByText('1 selected')).toBeTruthy()
    expect(resources.listFiles).toHaveBeenCalledOnce()

    fireEvent.contextMenu(file)
    flush()
    const open = await screen.findByRole('menuitem', { name: 'Open file' })
    const action = await screen.findByRole('menuitem', { name: 'Import file' })
    expect(action.querySelector('[data-icon="download"] svg')).toBeTruthy()
    fireEvent.keyDown(open, { key: 'ArrowDown' })
    flush()
    fireEvent.keyDown(action, { key: 'Enter' })
    flush()
    await waitFor(() => {
      flush()
      expect(resources.importFiles).toHaveBeenNthCalledWith(
        2,
        'installed',
        ['resource_pack/entity/bee.entity.json'],
        expect.any(AbortSignal)
      )
    })
  } finally {
    view.unmount()
    host.dispose()
  }
})

function packSettings() {
  return {
    settings: {
      read: () => ({ edition: 'stable' as const, version: '1.21.50' }),
      write: () => {},
      subscribe: () => () => {}
    },
    canDownload: () => true
  }
}

function packResources(installed: Array<{ id: string; label: string }> = []) {
  return {
    listPacks: async () => installed.map(entry => ({ id: entry.id, label: entry.label })),
    listFiles: async () => [],
    openFile: async () => {},
    packsStatus: () => 'installed' as const,
    PacksNotice: () => null,
    importFiles: async () => {},
    importFile: async () => {}
  }
}

it("shows the app's missing-packs state and lists the release the shared install added", async () => {
  const host = createUiExtensionHost()
  const openSettings = vi.fn()
  const installed: Array<{ id: string; label: string; version: string }> = []
  const packs = createVanillaPacks({
    source: {
      catalog: async version => ({ version, files: [] }),
      status: async ({ version }) => {
        const match = installed.find(entry => entry.version === version)
        return {
          selected: match ? { edition: 'stable', version: match.version, revision: 'r' } : null,
          maxArchiveBytes: 256
        }
      },
      releases: async () => [],
      download: async (edition, version) => {
        installed.push({ id: 'a', label: 'Vanilla 1.21.50', version })
        return { version: { edition, version, revision: 'r' }, files: [] }
      },
      installArchive: async () => {
        throw new Error('unused')
      }
    },
    ...packSettings()
  })
  host.bind({
    showSidebar: () => true,
    resources: withVanillaPacks(packResources(installed), { openSettings, packs })
  })
  const view = await mountSidebar(host)
  try {
    expect(await screen.findByText('No vanilla packs downloaded yet')).toBeTruthy()
    const notice = document.querySelector<HTMLElement>('[data-vanilla-packs-notice="missing"]')!
    fireEvent.click(within(notice).getByRole('button', { name: 'Settings' }))
    expect(openSettings).toHaveBeenCalledOnce()
    fireEvent.click(within(notice).getByRole('button', { name: 'Download…' }))
    flush()
    packs.dialog()!.download({ edition: 'stable', version: '1.21.50' })
    expect(await screen.findByText('Vanilla 1.21.50')).toBeTruthy()
    expect(await screen.findByText('No files in this release')).toBeTruthy()
  } finally {
    view.unmount()
    host.dispose()
    packs.dispose()
  }
})

it('shows the missing state even when the host lists an installed release', async () => {
  const host = createUiExtensionHost()
  const other = { id: 'other', label: 'Vanilla 1.21.40' }
  const packs = createVanillaPacks({
    source: {
      catalog: async version => ({ version, files: [] }),
      status: async () => ({ selected: null, maxArchiveBytes: 256 }),
      releases: async () => [],
      download: async () => {
        throw new Error('unused')
      },
      installArchive: async () => {
        throw new Error('unused')
      }
    },
    ...packSettings()
  })
  host.bind({
    showSidebar: () => true,
    resources: withVanillaPacks(packResources([other]), { openSettings: () => {}, packs })
  })
  const view = await mountSidebar(host)
  try {
    expect(await screen.findByText('No vanilla packs downloaded yet')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Installed vanilla release' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open settings' })).toBeNull()
  } finally {
    view.unmount()
    host.dispose()
    packs.dispose()
  }
})

it('offers settings when a host without a packs state has nothing installed', async () => {
  const host = createUiExtensionHost()
  host.bind({ showSidebar: () => true, resources: packResources() })
  const view = await mountSidebar(host)
  try {
    expect(await screen.findByRole('button', { name: 'Open settings' })).toBeTruthy()
  } finally {
    view.unmount()
    host.dispose()
  }
})
