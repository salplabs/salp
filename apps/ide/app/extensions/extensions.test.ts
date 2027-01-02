// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import type { RegistryExtension } from '@salplabs/protocol'
import type { InstalledExtension } from '@salplabs/ide-runtime/browser/shell'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLifetime, type Lifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { createExtensions, isNewer } from './extensions'

let scope: Lifetime
beforeEach(() => {
  scope = createLifetime(null)
})
afterEach(() => scope.dispose())

const offer = (id: string, version = '1.1.0') =>
  ({
    id,
    name: id.toUpperCase(),
    description: `About ${id}`,
    author: 'salplabs',
    categories: ['models'],
    version,
    icon: `https://extensions.salp.app/${id}/icon.svg`,
    contributes: ['ui']
  }) satisfies RegistryExtension
const extension = (id: string, source: InstalledExtension['source'], parts: object = {}) =>
  ({
    id,
    source,
    name: id.toUpperCase(),
    version: '1.0.0',
    contributes: [],
    trusted: true,
    needsTrust: false,
    themes: [],
    errors: [],
    ...parts
  }) as unknown as InstalledExtension

async function setup() {
  const list = {
    extensions: [
      extension('listed', 'listed'),
      extension('local', 'project', { needsTrust: true, trusted: null }),
      extension('everywhere', 'global', { version: '1.1.0' })
    ],
    missing: [{ id: 'lost', version: '1.0.0', source: 'listed' }],
    // The project has its own version of `listed`.
    global: { everywhere: '1.1.0', listed: '0.9.0' }
  }
  const installed = {
    project: () => ({}),
    listedProject: () => ({}),
    list: () => list,
    listNow: () => list,
    loading: () => false,
    error: () => null,
    scriptsBlocked: () => false,
    catalog: vi.fn(async () => ({
      extensions: ['listed', 'local', 'everywhere', 'lost', 'new'].map(id => offer(id)),
      stale: false
    })),
    details: vi.fn(async () => ({
      readme: '',
      versions: [
        { version: '2.0.0', size: null },
        { version: '1.0.0', size: 1 },
        { version: '0.9.0', size: 1 }
      ]
    })),
    icon: vi.fn(async () => 'data:image/svg+xml,x'),
    addToProject: vi.fn(async () => {}),
    installForAll: vi.fn(async () => {}),
    uninstall: vi.fn(async () => {})
  }
  const prompts = { ask: vi.fn() }
  const toast = { add: vi.fn() }
  const [visible, setVisible] = createSignal(false)
  const model = scope.run(() =>
    createExtensions({
      host: {
        fs: null,
        projectKey: 'a',
        installed,
        prompts,
        captureProjectOperation: () => null
      } as never,
      toast,
      uiErrors: () => ({ everywhere: 'It broke' }),
      visible
    })
  )
  expect(installed.catalog).not.toHaveBeenCalled()
  setVisible(true)
  for (let turn = 0; turn < 3; turn++) await whenSettled()
  const row = (key: string) =>
    Object.values(model.rows())
      .flat()
      .find(row => row.key === key)!
  return { model, installed, prompts, row, toast }
}

it('shows each extension where it applies, with what can be done about it', async () => {
  const { model, row } = await setup()
  const actions = Object.entries(model.rows()).map(([section, rows]) => [
    section,
    Object.fromEntries(rows.map(row => [row.id, `${row.version} ${row.action}`]))
  ])
  expect(Object.fromEntries(actions)).toEqual({
    project: { listed: '1.0.0 update', local: '1.0.0 allow', lost: '1.0.0 install' },
    global: { everywhere: '1.1.0 null', listed: '0.9.0 update' },
    available: { new: '1.1.0 add' }
  })
  expect(row('global:everywhere').errors).toEqual(['It broke'])
  expect(row('project:lost').off).toBe(true)
  model.setFilter('salplabs new')
  await whenSettled()
  expect(model.rows()).toMatchObject({ project: [], global: [], available: [{ id: 'new' }] })
})

it('installs for the project or for all projects, and one thing at a time', async () => {
  const { model, installed, prompts, row } = await setup()
  const idle = async () => {
    await whenSettled()
    await vi.waitFor(() => expect(model.busy()).toBeNull())
  }
  const pending = Promise.withResolvers<void>()
  installed.addToProject.mockReturnValueOnce(pending.promise)
  model.act(row('project:listed'))
  await whenSettled()
  expect(model.busy()).toBe('listed')
  model.act(row('available:new'))
  pending.resolve()
  await idle()
  expect(installed.addToProject.mock.calls).toEqual([['listed', '1.1.0']])
  model.act(row('project:lost'))
  await idle()
  expect(installed.addToProject).toHaveBeenLastCalledWith('lost', '1.0.0')
  model.act(row('global:listed'))
  await idle()
  expect(installed.installForAll).toHaveBeenCalledWith('listed', '1.1.0')
  model.act(row('project:local'))
  expect(prompts.ask).toHaveBeenCalledWith({
    extensions: [expect.objectContaining({ id: 'local' })],
    scripts: false
  })
})

it('reports a failed install', async () => {
  const { model, installed, row, toast } = await setup()
  installed.addToProject.mockRejectedValueOnce(new Error('offline'))
  model.act(row('available:new'))
  await vi.waitFor(() =>
    expect(toast.add).toHaveBeenCalledWith(expect.objectContaining({ description: 'offline' }))
  )
  expect(model.busy()).toBeNull()
})

it('ignores a trust menu opened before the extension was replaced', async () => {
  const { model, installed, prompts } = await setup()
  const allow = model
    .rowMenu('project:local')
    .flat()
    .find(item => item.label === 'Allow its code…')!
  installed.listNow().extensions = installed.listNow().extensions.map(item => ({ ...item }))
  allow.onSelect!()
  expect(prompts.ask).not.toHaveBeenCalled()
})

it('uninstalls after a confirmation', async () => {
  const { model, installed } = await setup()
  const item = model
    .rowMenu('global:everywhere')
    .flat()
    .find(item => item.label === 'Uninstall…')!
  item.onSelect!()
  await whenSettled()
  expect(installed.uninstall).not.toHaveBeenCalled()
  await model.settle(model.confirmation()!.id, true)
  expect(installed.uninstall).toHaveBeenCalledWith('everywhere')
})

it('shows the details of the newest version that works, and where it is installed', async () => {
  const { model, installed } = await setup()
  const shown = async (key: string) => {
    model.open(key)
    for (let turn = 0; turn < 3; turn++) await whenSettled()
    const { version, inProject, forAllProjects } = model.details
    return [version(), inProject(), forAllProjects()]
  }
  installed.details.mockRejectedValueOnce(new Error('offline'))
  expect(await shown('project:listed')).toEqual([null, true, true])
  expect(await shown('project:listed')).toEqual(['1.0.0', true, false])
  model.details.selectVersion('0.9.0')
  await whenSettled()
  expect([model.details.inProject(), model.details.forAllProjects()]).toEqual([false, true])
  expect(await shown('project:lost')).toEqual(['1.0.0', false, false])
  // The copy in the project replaces all versions.
  model.details.selectVersion('0.9.0')
  expect(await shown('project:local')).toEqual(['1.0.0', true, false])
  model.details.selectVersion('0.9.0')
  await whenSettled()
  expect(model.details.inProject()).toBe(true)
})

it('loads an icon once, when a row shows it', async () => {
  const { model, installed, row } = await setup()
  const { iconUrl } = row('available:new')
  expect(model.icon(iconUrl)).toBeUndefined()
  await vi.waitFor(() => expect(model.icon(iconUrl)).toBe('data:image/svg+xml,x'))
  expect(installed.icon).toHaveBeenCalledOnce()
})

it('ignores the answer for details that were opened again', async () => {
  const { model, installed } = await setup()
  const first = Promise.withResolvers<never>()
  installed.details.mockReturnValueOnce(first.promise)
  model.open('available:new')
  model.details.close()
  const second = Promise.withResolvers<never>()
  installed.details.mockReturnValueOnce(second.promise)
  model.open('available:new')
  first.reject(new Error('offline'))
  for (let turn = 0; turn < 3; turn++) await whenSettled()
  expect(model.details.error()).toBeNull()
  second.resolve({ readme: '', versions: [{ version: '2.0.0', size: null }] } as never)
  for (let turn = 0; turn < 3; turn++) await whenSettled()
  expect(model.details.loaded()).not.toBeNull()
  expect(model.details.unusable()).toBe(true)
})

it('tries an icon that failed again when the user refreshes', async () => {
  const { model, installed, row } = await setup()
  const { iconUrl } = row('available:new')
  installed.icon.mockRejectedValueOnce(new Error('offline'))
  model.icon(iconUrl)
  for (let turn = 0; turn < 3; turn++) await whenSettled()
  model.icon(iconUrl)
  expect(installed.icon).toHaveBeenCalledOnce()
  Object.assign(installed, { refresh: vi.fn() })
  model.refresh()
  model.icon(iconUrl)
  await vi.waitFor(() => expect(model.icon(iconUrl)).toBe('data:image/svg+xml,x'))
  expect(installed.icon).toHaveBeenCalledTimes(2)
})

it('compares versions by number', () => {
  expect(isNewer('1.10.0', '1.9.3')).toBe(true)
  expect(isNewer('1.0.0', '1.0.0')).toBe(false)
  expect(isNewer('1.9.9', '2.0.0')).toBe(false)
})
