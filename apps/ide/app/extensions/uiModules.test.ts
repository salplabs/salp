// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import type { UiExtensionActivate } from '@salplabs/ide-extension-api'
import type { InstalledExtension } from '@salplabs/ide-runtime/browser/shell'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLifetime, type Lifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { createUiExtensions } from './createUiExtensions'
import { loadUiModules } from './uiModules'

let scope: Lifetime
beforeEach(() => {
  scope = createLifetime(null)
})
afterEach(() => scope.dispose())
const settle = async () => {
  await whenSettled()
  // Each module is read, loaded and started.
  await new Promise(resolve => setTimeout(resolve))
  await whenSettled()
}

it('runs the UI of trusted extensions for as long as they apply', async () => {
  const extension = (id: string, trusted: boolean | null) =>
    ({ id, name: id, version: '1', contributes: ['ui'], trusted }) as InstalledExtension
  const remove = vi.fn()
  const register = vi.fn(() => remove)
  const host = createUiExtensions({ register })
  const ended: string[] = []
  const sources: Record<string, string> = { aa: 'a1', bb: 'b1', broken: 'broken' }
  const load = vi.fn(async (source: string) => ({
    apiVersion: 1,
    styles: `/* ${source} */`,
    icons: { 'i-lucide-box': { body: '<path/>' } },
    activate: (() => {
      if (source === 'broken') throw new Error('It broke')
      return () => void ended.push(source)
    }) satisfies UiExtensionActivate
  }))
  const [list, setList] = createSignal({
    extensions: [extension('aa', true), extension('bb', null)]
  })
  const listedProject = () => null
  const modules = scope.run(() =>
    loadUiModules(
      host,
      { list, listedProject, uiSource: async (id: string) => sources[id]! } as never,
      load
    )
  )
  const active = () =>
    host
      .getSnapshot()
      .extensions.filter(item => item.enabled)
      .map(item => item.id)
  await settle()
  expect(active()).toEqual(['aa'])
  expect(document.querySelector('[data-extension-styles=aa]')?.textContent).toBe('/* a1 */')
  expect(register).toHaveBeenCalledWith({ prefix: 'lucide', icons: { box: { body: '<path/>' } } })

  // The same code keeps running. A local copy with other code starts again.
  setList({ extensions: [extension('aa', true), extension('bb', true)] })
  await settle()
  expect(active()).toEqual(['aa', 'bb'])
  expect(load).toHaveBeenCalledTimes(2)
  sources.aa = 'a2'
  setList({ extensions: [extension('aa', true), extension('broken', true)] })
  await settle()
  expect(ended.sort()).toEqual(['a1', 'b1'])
  expect(active()).toEqual(['aa'])
  expect(modules.errors()).toEqual({ broken: 'It broke' })

  setList({ extensions: [] })
  await settle()
  expect(host.getSnapshot().extensions).toEqual([])
  expect(document.querySelectorAll('[data-extension-styles]')).toHaveLength(0)
  expect(remove).toHaveBeenCalledTimes(4)
  host.dispose()
})

it('reads nothing while another project opens, and reports code that fails late', async () => {
  const extension = { id: 'aa', name: 'aa', contributes: ['ui'], trusted: true }
  const host = createUiExtensions({ register: () => () => {} })
  const started = Promise.withResolvers<void>()
  const [list, setList] = createSignal({ extensions: [extension] })
  const [listedProject, setListedProject] = createSignal<object | null | undefined>(null)
  const uiSource = vi.fn(async () => 'a')
  const modules = scope.run(() =>
    loadUiModules(
      host,
      { list, listedProject, uiSource } as never,
      vi.fn(async () => ({
        apiVersion: 1,
        styles: '',
        icons: {},
        activate: (async () => started.promise) as unknown as UiExtensionActivate
      }))
    )
  )
  await settle()
  setListedProject(undefined)
  setList({ extensions: [{ ...extension }] })
  await settle()
  expect(uiSource).toHaveBeenCalledOnce()
  expect(host.getSnapshot().extensions).toHaveLength(1)

  setListedProject({})
  await settle()
  expect(uiSource).toHaveBeenCalledTimes(2)
  started.reject(new Error('It broke late'))
  await settle()
  expect(modules.errors()).toEqual({ aa: 'It broke late' })
  // The next list tries again.
  expect(host.getSnapshot().extensions).toEqual([])
  host.dispose()
})
