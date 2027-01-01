import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush, merge } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { BdsSettings } from '@salplabs/ide-runtime/protocol'
import type { ComponentProps } from 'solid-js'
import { ServerSettings } from './ServerSettings'

type Server = ComponentProps<typeof ServerSettings>['server']
type ServerState = Pick<Server, 'status' | 'settings' | 'versions' | 'pending' | 'error'>
const settings: BdsSettings = {
  edition: 'stable',
  port: 19132,
  gameMode: 'creative',
  difficulty: 'peaceful',
  allowCheats: true,
  operatorByDefault: true,
  allowList: false,
  vmMemoryGib: 4,
  vmCpus: 2,
  world: 'Salp Test World'
}
function snapshot(): ServerState {
  return {
    status: {
      state: 'running',
      moving: false,
      runtime: 'virtual-machine',
      eulaAccepted: true,
      localNetworkBlocked: false,
      needsRestart: false,
      edition: 'stable',
      addresses: [],
      logCursor: 0
    },
    settings: { ...settings },
    versions: { edition: 'stable', latest: '1.26.61.1', installed: ['1.26.61.1'] },
    pending: null,
    error: null
  }
}
function commands() {
  return {
    updateSettings: vi.fn(),
    loadVersions: vi.fn(),
    openLocalNetworkSettings: vi.fn()
  }
}

function show(
  server: ReturnType<typeof commands>,
  state: () => ServerState = snapshot,
  props: { projectReload?: 'reload'; onManageWorlds?(): void } = {}
) {
  return render(() => {
    const shown = merge(server, state)
    return <ServerSettings server={shown} onManageWorlds={vi.fn()} {...props} />
  })
}

describe('dedicated server settings', () => {
  it('saves an edition change immediately and keeps it across status refreshes', async () => {
    const server = commands()
    const [state, publish] = createSignal(snapshot())
    const view = show(server, state)
    flush()
    const edition = view.getByRole('combobox', { name: 'Edition' })
    expect(edition.textContent).toContain('Stable')
    fireEvent.keyDown(edition, { key: 'ArrowDown' })
    await waitFor(() => expect(document.querySelector('[role=option]')).toBeTruthy())
    fireEvent.click(document.querySelector('[role=option][data-key=preview]')!)
    flush()
    expect(server.loadVersions).toHaveBeenCalledWith('preview')
    expect(server.updateSettings).toHaveBeenCalledOnce()
    expect(server.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ edition: 'preview', version: undefined })
    )
    // A status poll before the save lands still shows the selection.
    publish(snapshot())
    flush()
    expect(view.getByRole('combobox', { name: 'Edition' }).textContent).toContain('Preview')
    // Once saved, reopening shows the saved edition.
    publish({ ...snapshot(), settings: { ...settings, edition: 'preview' } })
    flush()
    expect(view.getByRole('combobox', { name: 'Edition' }).textContent).toContain('Preview')
  })

  it('loads the versions again when those of another edition arrive late', () => {
    const server = commands()
    const [state, publish] = createSignal(snapshot())
    show(server, state)
    flush()
    expect(server.loadVersions).not.toHaveBeenCalled()
    // Asked for before the edition changed back.
    publish({ ...snapshot(), versions: { edition: 'preview', installed: [] } })
    flush()
    expect(server.loadVersions.mock.calls).toEqual([['stable']])
  })

  it('shows the Local Network notice with a settings shortcut', () => {
    const server = commands()
    const initial = snapshot()
    const blocked = { ...initial, status: { ...initial.status!, localNetworkBlocked: true } }
    const onManageWorlds = vi.fn()
    const view = show(server, () => blocked, { onManageWorlds })
    flush()
    fireEvent.click(view.getByRole('button', { name: 'Open Settings' }))
    expect(server.openLocalNetworkSettings).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole('button', { name: 'Manage Worlds' }))
    expect(onManageWorlds).toHaveBeenCalledOnce()
  })

  it('follows the project’s reload setting until it gets its own', async () => {
    const server = commands()
    const view = show(server, snapshot, { projectReload: 'reload' })
    flush()
    const reload = view.getByRole('combobox', { name: 'Reload after builds' })
    expect(reload.textContent).toContain('Same as project (Reload only)')
    fireEvent.keyDown(reload, { key: 'ArrowDown' })
    await waitFor(() => expect(document.querySelector('[role=option]')).toBeTruthy())
    fireEvent.click(document.querySelector('[role=option][data-key=manual]')!)
    flush()
    expect(server.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ reloadOverride: 'manual' })
    )
    view.unmount()
  })
})

it('saves a switch reversal before the first response arrives', () => {
  const server = commands()
  const view = show(server)
  try {
    flush()
    const cheats = view.getByRole('switch', { name: 'Allow cheats' })
    fireEvent.click(cheats)
    flush()
    expect(server.updateSettings).toHaveBeenLastCalledWith({ ...settings, allowCheats: false })
    fireEvent.click(cheats)
    flush()
    expect(server.updateSettings).toHaveBeenLastCalledWith(settings)
  } finally {
    view.unmount()
  }
})

it('preserves a port edit when an earlier switch change is published', async () => {
  vi.useFakeTimers()
  const server = commands()
  const [state, publish] = createSignal(snapshot())
  const view = show(server, state)
  try {
    flush()
    fireEvent.click(view.getByRole('switch', { name: 'Allow cheats' }))
    flush()
    fireEvent.input(view.getByLabelText('Port', { selector: 'input' }), {
      target: { value: '20123' }
    })
    flush()
    expect(server.updateSettings).toHaveBeenCalledOnce()
    publish({ ...snapshot(), settings: { ...settings, allowCheats: false } })
    flush()
    await vi.advanceTimersByTimeAsync(800)
    expect(server.updateSettings).toHaveBeenLastCalledWith({
      ...settings,
      allowCheats: false,
      port: 20123
    })
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})
