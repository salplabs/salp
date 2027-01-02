// @vitest-environment jsdom
import * as signals from '@solidjs/signals'
import * as solid from 'solid-js'
let flushPromises: typeof import('../../test/owner').flushPromises
let mountOwner: typeof import('../../test/owner').mountOwner
let settledTick: typeof import('~/shared/settled').whenSettled
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { Request } from '@salplabs/ide-runtime/desktop'
import { decodeFrame } from '@salplabs/protocol'
import type { ExtensionHost } from './useExtensions'
import {
  createExtensionDiscoveryHost,
  createMemoryStorage,
  GLOBAL_EXTENSION_ROOT
} from './extensionDiscoveryFixture'

const ports = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: ports.invoke }))
vi.mock('~/settings/useColorMode', () => ({ useColorMode: () => ({ value: 'dark' }) }))

let native: ReturnType<typeof createExtensionDiscoveryHost>
const mounted: Array<ReturnType<typeof mountOwner>> = []
beforeEach(async () => {
  // Reload the owner helpers with the controller so every test has one Solid
  // runtime, while backend protocol caches are isolated between native hosts.
  vi.doMock('@solidjs/signals', () => signals)
  vi.doMock('solid-js', () => solid)
  vi.resetModules()
  ;({ flushPromises, mountOwner } = await import('../../test/owner'))
  ;({ whenSettled: settledTick } = await import('~/shared/settled'))
  native = createExtensionDiscoveryHost()
  ports.invoke.mockReset().mockImplementation(native.invoke)
  vi.stubGlobal('localStorage', createMemoryStorage())
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
})
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
  vi.unstubAllGlobals()
})

async function setup(project = signals.createSignal<OpenedProject | null>(null)) {
  const { useExtensions } = await import('./useExtensions')
  let host!: ExtensionHost
  const wrapper = mountOwner(() => {
    host = useExtensions({ project: project[0], projectNow: () => signals.untrack(project[0]) })
  })
  mounted.push(wrapper)
  return { host, project, wrapper }
}

async function project(id: string): Promise<OpenedProject> {
  const { createNativeFileSystem } = await import('@salplabs/ide-runtime/desktop')
  return { id, fs: createNativeFileSystem(`/${id}`) } as OpenedProject
}

it.each([0, 10])('scans %i native extensions once during a Solid owner mount', async count => {
  for (let index = 0; index < count; index++)
    native.addExtension(GLOBAL_EXTENSION_ROOT, `extension-${index}`)
  const { host } = await setup()
  await vi.waitFor(() => expect(host.loading()).toBe(false))
  await flushPromises()
  expect(native.counts).toEqual({
    protocolInfo: 1,
    globalRoot: 1,
    list: 1,
    manifest: count,
    theme: count * 2,
    remove: 0
  })
  expect(host.records()).toHaveLength(count)
  expect(host.themes()).toHaveLength(count * 2)
  expect(host.error()).toBeNull()
})

it.each(['old-first', 'new-first'])(
  'publishes only the current project when scans finish %s',
  async order => {
    native.addExtension('/old', 'old-theme', 'Old project', 'salp/extensions/')
    native.addExtension('/new', 'new-theme', 'New project', 'salp/extensions/')
    const oldGate = Promise.withResolvers<undefined>()
    const newGate = Promise.withResolvers<undefined>()
    ports.invoke.mockImplementation(async (command, args) => {
      const result = await native.invoke(command, args)
      const envelope = args instanceof Uint8Array ? decodeFrame<Request>(args) : undefined
      if (
        envelope?.domain === 'fs' &&
        envelope.request.type === 'readText' &&
        envelope.request.path.endsWith('/manifest.json')
      ) {
        await (envelope.request.rootPath === '/old' ? oldGate.promise : newGate.promise)
      }
      return result
    })
    const selected = signals.createSignal<OpenedProject | null>(await project('old'))
    const { host } = await setup(selected)
    await vi.waitFor(() => expect(native.counts.manifest).toBe(1))
    selected[1](await project('new'))
    await settledTick()
    await vi.waitFor(() => expect(native.counts.manifest).toBe(2))
    if (order === 'old-first') {
      oldGate.resolve(undefined)
      await flushPromises()
      expect(host.loading()).toBe(true)
      expect(host.records()).toEqual([])
      newGate.resolve(undefined)
    } else {
      newGate.resolve(undefined)
      await flushPromises()
      expect(host.loading()).toBe(false)
      expect(host.records().map(record => record.manifest?.name)).toEqual(['New project'])
      oldGate.resolve(undefined)
    }
    await flushPromises()
    expect(host.records().map(record => record.manifest?.name)).toEqual(['New project'])
    expect(host.loading()).toBe(false)
    expect(native.counts.globalRoot).toBe(1)
  }
)

it('runs a fresh manual scan and ignores an older manifest snapshot', async () => {
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture', 'Original')
  const { host } = await setup()
  await vi.waitFor(() => expect(host.loading()).toBe(false))
  const gate = Promise.withResolvers<undefined>()
  let hold = true
  ports.invoke.mockImplementation(async (command, args) => {
    const result = await native.invoke(command, args)
    const envelope = args instanceof Uint8Array ? decodeFrame<Request>(args) : undefined
    if (hold && envelope?.domain === 'fs' && envelope.request.type === 'readText') {
      hold = false
      await gate.promise
    }
    return result
  })
  const old = host.refresh()
  await vi.waitFor(() => expect(hold).toBe(false))
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture', 'Changed on disk')
  await host.refresh()
  expect(host.records()[0]?.manifest?.name).toBe('Changed on disk')
  gate.resolve(undefined)
  await old
  expect(host.records()[0]?.manifest?.name).toBe('Changed on disk')
  expect(native.counts.list).toBe(3)
})

it('reuses the newest global scan when a project opens after a delayed refresh', async () => {
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture', 'First')
  const { host, project: selection } = await setup()
  await vi.waitFor(() => expect(host.loading()).toBe(false))
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let delay = true
  ports.invoke.mockImplementation(async (command, args) => {
    const result = await native.invoke(command, args)
    const envelope = args instanceof Uint8Array ? decodeFrame<Request>(args) : undefined
    if (delay && envelope?.domain === 'fs' && envelope.request.type === 'readText') {
      delay = false
      started.resolve()
      await gate.promise
    }
    return result
  })
  const older = host.refresh()
  await started.promise
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture', 'Latest')
  await host.refresh()
  gate.resolve()
  await older
  selection[1](await project('next'))
  await settledTick()
  await vi.waitFor(() => expect(host.loading()).toBe(false))
  expect(host.records()[0]?.manifest?.name).toBe('Latest')
})

it('preserves enable, theme selection, deletion and explicit refresh behavior', async () => {
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture')
  const { host } = await setup()
  await vi.waitFor(() => expect(host.loading()).toBe(false))
  const record = host.records()[0]!
  host.setTheme('global', 'dark', 'global:fixture:dark')
  await settledTick()
  expect(document.documentElement.style.getPropertyValue('--salp-surface')).toBe('#171717')
  await host.setEnabled(record, false)
  expect(host.themes()).toEqual([])
  const { builtinTheme } = await import('./theme')
  expect(host.resolvedTheme()).toEqual(builtinTheme('dark'))
  await host.setEnabled(record, true)
  expect(host.themes()).toHaveLength(2)
  await host.deleteExtension(record)
  expect(host.records()).toEqual([])
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'installed-later')
  await host.refresh()
  expect(host.records()[0]?.manifest?.id).toBe('installed-later')
  expect(native.counts.remove).toBe(1)
})

it('shares pending web store initialization and retries it after failure', async () => {
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
  const first = Promise.withResolvers<FileSystemDirectoryHandle>()
  const directory = {
    kind: 'directory',
    name: 'extensions',
    async getDirectoryHandle() {
      return directory
    },
    async *entries() {}
  }
  const getDirectory = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(directory)
  vi.stubGlobal('navigator', { storage: { getDirectory } })
  const { host } = await setup()
  const current = host.refresh()
  expect(getDirectory).toHaveBeenCalledOnce()
  first.reject(new Error('Storage temporarily unavailable'))
  await current
  expect(host.error()).toBe('Storage temporarily unavailable')
  expect(host.loading()).toBe(false)
  await host.refresh()
  expect(getDirectory).toHaveBeenCalledTimes(2)
  expect(host.error()).toBeNull()
  expect(host.records()).toEqual([])
})

it('retries a failed native extension-root lookup on explicit refresh', async () => {
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture')
  let fail = true
  ports.invoke.mockImplementation(async (command, args) => {
    if (command === 'global_extension_root' && fail) {
      fail = false
      throw new Error('Extension folder is temporarily unavailable')
    }
    return native.invoke(command, args)
  })
  const { host } = await setup()
  await vi.waitFor(() => expect(host.loading()).toBe(false))
  expect(host.records()).toEqual([])
  await host.refresh()
  expect(host.records()).toHaveLength(1)
  expect(
    ports.invoke.mock.calls.filter(([command]) => command === 'global_extension_root')
  ).toHaveLength(2)
})

it('ignores a disposed scan and initializes a new owner when mounted again', async () => {
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture')
  const gate = Promise.withResolvers<undefined>()
  const shell = await import('@salplabs/ide-runtime/browser/shell')
  const createStore = shell.createGlobalExtensionStore
  vi.spyOn(shell, 'createGlobalExtensionStore').mockImplementationOnce(async () => {
    await gate.promise
    return createStore()
  })
  const { host, wrapper } = await setup()
  await flushPromises()
  wrapper.unmount()
  gate.resolve(undefined)
  await flushPromises()
  expect(host.records()).toEqual([])
  expect(native.counts.list).toBe(0)
  ports.invoke.mockImplementation(native.invoke)
  const next = await setup()
  await vi.waitFor(() => expect(next.host.loading()).toBe(false))
  expect(next.host).not.toBe(host)
  expect(next.host.records()).toHaveLength(1)
})

it('rejects commands from a previous project with the same extension directory', async () => {
  for (const id of ['one', 'two']) native.addExtension('/' + id, 'fixture', id, 'salp/extensions/')
  const selected = signals.createSignal<OpenedProject | null>(await project('one'))
  const { host } = await setup(selected)
  await vi.waitFor(() => expect(host.records()).toHaveLength(1))
  const old = host.records()[0]!
  selected[1](await project('two'))
  await settledTick()
  await vi.waitFor(() => expect(host.records()[0]?.manifest?.name).toBe('two'))
  await host.setEnabled(old, false)
  await host.deleteExtension(old)
  expect(native.counts.remove).toBe(0)
  expect(host.records()[0]?.enabled).toBe(true)
  await host.deleteExtension(host.records()[0]!)
  expect(native.counts.remove).toBe(1)
})

it('keeps the global themes shadowed while a workspace extension is disabled', async () => {
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'shared', 'Global')
  native.addExtension('/one', 'shared', 'Workspace', 'salp/extensions/')
  const selected = signals.createSignal<OpenedProject | null>(await project('one'))
  const { host } = await setup(selected)
  await vi.waitFor(() => expect(host.records()).toHaveLength(2))
  expect(host.themes().map(theme => theme.scope)).toEqual(['workspace', 'workspace'])
  await host.setEnabled(
    host.records().find(record => record.scope === 'workspace')!,
    false
  )
  expect(host.themes()).toEqual([])
  selected[1](null)
  await settledTick()
  await vi.waitFor(() =>
    expect(host.themes().map(theme => theme.scope)).toEqual(['global', 'global'])
  )
  expect(native.counts.manifest).toBe(4)
})

it('does not restore the last deleted global extension when a project opens', async () => {
  native.addExtension(GLOBAL_EXTENSION_ROOT, 'fixture')
  const { host, project: selected } = await setup()
  await vi.waitFor(() => expect(host.records()).toHaveLength(1))
  await host.deleteExtension(host.records()[0]!)
  expect(host.records()).toHaveLength(0)
  selected[1](await project('next'))
  await settledTick()
  await vi.waitFor(() => expect(host.loading()).toBe(false))
  expect(host.records()).toHaveLength(0)
})
