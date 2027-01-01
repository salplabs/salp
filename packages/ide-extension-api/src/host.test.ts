import { describe, expect, it, vi } from 'vite-plus/test'
import { createUiExtensionHost } from './host'
import type { UiExtensionServices } from './contracts'
import { currentServices } from './services'

function storage() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
    removeItem: (key: string) => {
      values.delete(key)
    }
  }
}
function install(host: ReturnType<typeof createUiExtensionHost>, id = 'notes') {
  let context!: UiExtensionServices
  const cleanup = vi.fn()
  host.install(
    {
      id,
      name: 'Notes',
      version: '1',
      contributes: { ui: { path: 'extension.ts' } }
    },
    () => {
      const next = currentServices()
      context = next
      next.own(cleanup)
      next.sidebars.register({ id: 'notes', title: 'Notes', icon: 'notebook', render: () => null })
      next.windows.register({ id: 'notes', title: 'Notes', render: () => null })
      next.commands.register({
        id: 'open',
        title: 'Open Notes',
        run: () => {
          next.windows.open('notes')
        }
      })
    }
  )
  return { context: () => context, cleanup }
}

function resourcePorts() {
  return {
    showSidebar: () => true,
    resources: {
      listPacks: async () => [{ id: 'installed', label: 'Vanilla' }],
      listFiles: async () => [],
      openFile: async () => {},
      packsStatus: () => 'installed' as const,
      PacksNotice: () => null,
      importFiles: async () => {},
      importFile: async () => {}
    }
  }
}

describe('bundled extension ownership', () => {
  it('isolates dotted storage names, dotted extension ids and literal percent escapes', async () => {
    const disk = storage()
    const host = createUiExtensionHost({ storage: disk })
    const tools = install(host, 'tools')
    const notes = install(host, 'tools.notes')
    await host.enable('tools')
    await host.enable('tools.notes')
    const a = tools.context().storage
    const b = notes.context().storage
    a.write('notes.draft', 'one')
    a.write('notes%2Edraft', 'two')
    b.write('draft', 'three')
    expect.soft(a.read('notes.draft', '')).toBe('one')
    expect(a.read('notes%2Edraft', '')).toBe('two')
    a.remove('notes.draft')
    expect(b.read('draft', '')).toBe('three')
    expect(a.read('notes%2Edraft', '')).toBe('two')
    host.dispose()
  })

  it('keeps contributions and window ownership distinct across dotted ids', async () => {
    const host = createUiExtensionHost()
    const tools = install(host, 'tools')
    const notes = install(host, 'tools.notes')
    await host.enable('tools')
    await host.enable('tools.notes')
    notes.context().windows.open('notes')
    tools.context().windows.close('notes.notes')
    expect
      .soft(host.getSnapshot().windows.find(entry => entry.extensionId === 'tools.notes')?.open)
      .toBe(true)
    const run = vi.fn()
    tools.context().commands.register({ id: 'notes.open', title: 'Open', run })
    const command = host.getSnapshot().commands.find(entry => entry.title === 'Open')!
    expect(await host.runCommand(command.id)).toBe(true)
    expect(run).toHaveBeenCalledOnce()
    host.dispose()
  })

  it('does not let an old unbind retire a new binding of the same ports', async () => {
    const host = createUiExtensionHost()
    const f = install(host)
    const ports = resourcePorts()
    const previous = host.bind(ports)
    await host.enable('notes')
    const current = host.bind(ports)
    const pending = f.context().resources.listPacks()
    previous()
    await expect(pending).resolves.toHaveLength(1)
    expect(f.context().sidebars.show('notes')).toBe(true)
    current()
    expect(f.context().sidebars.show('notes')).toBe(false)
    host.dispose()
  })

  it('retires pending results even when the host reuses its ports', async () => {
    const host = createUiExtensionHost()
    const f = install(host)
    const ports = resourcePorts()
    const unbind = host.bind(ports)
    await host.enable('notes')
    const pending = f.context().resources.listPacks()
    unbind()
    host.bind(ports)
    await expect(pending).rejects.toThrow('stale')
    await expect(f.context().resources.listPacks()).resolves.toHaveLength(1)
    host.dispose()
  })

  it.each(['openFile', 'importFile', 'importFiles'] as const)(
    'honors caller cancellation for %s',
    async method => {
      const host = createUiExtensionHost()
      const f = install(host)
      const perform = vi.fn(
        async (_pack: string, _path: string | string[], _signal?: AbortSignal) => {}
      )
      host.bind({
        showSidebar: () => true,
        resources: {
          ...resourcePorts().resources,
          openFile: perform,
          importFile: perform,
          importFiles: perform
        }
      })
      await host.enable('notes')
      const resources = f.context().resources
      const call = (signal: AbortSignal) =>
        method === 'importFiles'
          ? resources.importFiles('installed', ['file.json'], signal)
          : resources[method]('installed', 'file.json', signal)
      const controller = new AbortController()
      controller.abort()
      await expect(call(controller.signal)).rejects.toBe(controller.signal.reason)
      expect(perform).not.toHaveBeenCalled()
      const live = new AbortController()
      const pending = call(live.signal)
      const forwarded = perform.mock.calls[0]![2]!
      expect(forwarded.aborted).toBe(false)
      live.abort()
      expect(forwarded.aborted).toBe(true)
      await expect(pending).rejects.toBe(live.signal.reason)
      host.dispose()
    }
  )

  it('owns resource API calls and rejects retained or stale extension callbacks', async () => {
    const host = createUiExtensionHost()
    const f = install(host)
    let resolve!: (value: Array<{ id: string; label: string }>) => void
    const listPacks = vi.fn(
      () =>
        new Promise<Array<{ id: string; label: string }>>(done => {
          resolve = done
        })
    )
    const resources = {
      ...resourcePorts().resources,
      listPacks,
      openFile: vi.fn(async () => {}),
      importFile: vi.fn(async () => {})
    }
    host.bind({ showSidebar: () => true, resources })
    await host.enable('notes')
    const context = f.context()
    await context.resources.openFile('installed', 'resource_pack/test.json')
    expect(resources.openFile).toHaveBeenCalledWith(
      'installed',
      'resource_pack/test.json',
      expect.any(AbortSignal)
    )
    const pending = context.resources.listPacks()
    host.disable('notes')
    resolve([{ id: 'installed', label: 'Vanilla' }])
    await expect(pending).rejects.toThrow('stale')
    await expect(
      context.resources.importFile('installed', 'resource_pack/test.json')
    ).rejects.toThrow('unavailable')
    expect(resources.importFile).not.toHaveBeenCalled()
    host.dispose()
  })
  it('registers real surfaces and commands, then removes every contribution and rejects retained callbacks on unload', async () => {
    const release = vi.fn(),
      showSidebar = vi.fn(() => true)
    const host = createUiExtensionHost({ registerSidebar: () => release })
    const f = install(host)
    const unbind = host.bind({ showSidebar })
    await host.enable('notes')
    expect(f.context().sidebars.show('notes')).toBe(true)
    expect(showSidebar).toHaveBeenCalledWith('extension.notes.notes')
    expect(await host.runCommand('extension.notes.open')).toBe(true)
    expect(host.getSnapshot().windows[0]?.open).toBe(true)
    expect(host.sidebarRenderer('extension.notes.notes')).toBeTypeOf('function')
    const retiredRunner = host.commandRunner('extension.notes.open')
    host.disable('notes')
    expect(host.getSnapshot()).toMatchObject({ commands: [], sidebars: [], windows: [] })
    expect(host.sidebarRenderer('extension.notes.notes')).toBeNull()
    expect(await host.runCommand('extension.notes.open')).toBe(false)
    expect(f.context().windows.open('notes')).toBe(false)
    expect(f.context().sidebars.show('notes')).toBe(false)
    expect(release).toHaveBeenCalledOnce()
    expect(f.cleanup).toHaveBeenCalledOnce()
    await host.enable('notes')
    expect(await retiredRunner()).toBe(false)
    expect(host.getSnapshot().windows[0]?.open).toBe(false)
    unbind()
    host.dispose()
    expect(f.cleanup).toHaveBeenCalledTimes(2)
  })

  it('isolates namespaced storage, survives corrupt/unavailable storage and prevents retired writes', async () => {
    const disk = storage(),
      host = createUiExtensionHost({ storage: disk })
    const first = install(host, 'first'),
      second = install(host, 'second')
    await host.enable('first')
    await host.enable('second')
    expect(first.context().storage.write('draft', 'one')).toBe(true)
    expect(second.context().storage.read('draft', 'empty')).toBe('empty')
    expect(second.context().storage.write('draft', 'two')).toBe(true)
    expect(first.context().storage.read('draft', '')).toBe('one')
    expect(first.context().storage.write('undefined', undefined)).toBe(false)
    disk.values.set('salp.ui-extension.first.corrupt', '{broken')
    expect(first.context().storage.read('corrupt', 'fallback')).toBe('fallback')
    host.disable('first')
    expect(first.context().storage.write('draft', 'retired')).toBe(false)
    expect(first.context().storage.remove('draft')).toBe(false)
    host.dispose()
    const unavailable = createUiExtensionHost()
    const noDisk = install(unavailable)
    await unavailable.enable('notes')
    expect(noDisk.context().storage.write('draft', 'x')).toBe(false)
    unavailable.dispose()
  })

  it('retires late async activation cleanup without removing a replacement activation', async () => {
    const host = createUiExtensionHost()
    const contexts: UiExtensionServices[] = []
    const late = vi.fn()
    let finish!: (cleanup: () => void) => void
    host.install(
      {
        id: 'async',
        name: 'Async',
        version: '1',
        contributes: { ui: { path: 'extension.ts' } }
      },
      () => {
        const context = currentServices()
        contexts.push(context)
        context.windows.register({ id: 'notes', title: 'Notes', render: () => null })
        context.commands.register({ id: 'run', title: 'Run', run() {} })
        return contexts.length === 1
          ? new Promise(resolve => {
              finish = resolve
            })
          : undefined
      }
    )
    const first = host.enable('async')
    host.disable('async')
    await host.enable('async')
    finish(late)
    await first
    expect(late).toHaveBeenCalledOnce()
    expect(await host.runCommand('extension.async.run')).toBe(true)
    expect(contexts[0]!.windows.open('notes')).toBe(false)
    expect(contexts[1]!.windows.open('notes')).toBe(true)
    host.dispose()
  })

  it('rolls back partial activation and exposes the error while retaining the host', async () => {
    const release = vi.fn(),
      host = createUiExtensionHost({ registerSidebar: () => release })
    host.install(
      {
        id: 'broken',
        name: 'Broken',
        version: '1',
        contributes: { ui: { path: 'extension.ts' } }
      },
      () => {
        const context = currentServices()
        context.sidebars.register({
          id: 'partial',
          title: 'Partial',
          icon: 'box',
          render: () => null
        })
        throw new Error('activation failed')
      }
    )
    await host.enable('broken')
    expect(host.getSnapshot()).toMatchObject({
      sidebars: [],
      extensions: [{ id: 'broken', enabled: false, error: 'activation failed' }]
    })
    expect(release).toHaveBeenCalledOnce()
    host.dispose()
  })
})

it('routes settings links only while an extension is enabled and a host is bound', async () => {
  const host = createUiExtensionHost()
  const extension = install(host)
  const openSettings = vi.fn(() => true)
  const unbind = host.bind({ showSidebar: () => true, openSettings })
  await host.enable('notes')
  const target = { section: 'vanilla', setting: 'vanillaVersion' }
  expect(extension.context().settings.open(target)).toBe(true)
  expect(openSettings).toHaveBeenCalledWith(target)
  host.disable('notes')
  expect(extension.context().settings.open(target)).toBe(false)
  await host.enable('notes')
  unbind()
  expect(extension.context().settings.open(target)).toBe(false)
  expect(openSettings).toHaveBeenCalledTimes(1)
  host.dispose()
})

it('retires progress on disable or host replacement and rejects retained handles', async () => {
  const host = createUiExtensionHost()
  const f = install(host)
  const task = { update: vi.fn(), finish: vi.fn(), fail: vi.fn() }
  const start = vi.fn(() => task)
  host.bind({ showSidebar: () => true, progress: { start } })
  await host.enable('notes')
  const handle = f.context().progress.start({ label: 'Import', total: 10 })
  handle.update({ completed: 3 })
  expect(task.update).toHaveBeenCalledWith({ completed: 3 })
  host.bind({ showSidebar: () => true, progress: { start } })
  handle.update({ completed: 9 })
  expect(task.finish).toHaveBeenCalledOnce()
  expect(task.update).toHaveBeenCalledTimes(1)
  f.context().progress.start({ label: 'Download' })
  host.disable('notes')
  expect(task.finish).toHaveBeenCalledTimes(2)
  expect(() => f.context().progress.start({ label: 'Stale' })).toThrow('unavailable')
  host.dispose()
})
