// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import type { InstalledExtension, InstalledExtensions } from '@salplabs/ide-runtime/browser/shell'
import { AssetChangeBus } from '@salplabs/asset-source'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLifetime, type Lifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { createExtensionPrompts } from './extensionPrompts'
import { createInstalledExtensions } from './installedExtensions'
import { editorLanguages } from './languages'
import { builtinTheme } from './theme'

const runtime = vi.hoisted(() => ({ request: vi.fn(), list: vi.fn() }))
vi.mock('@salplabs/ide-runtime/browser/shell', async original => ({
  ...(await original<object>()),
  extensionRequest: runtime.request,
  listExtensions: runtime.list
}))

const NOTHING: InstalledExtensions = {
  extensions: [],
  missing: [],
  global: {},
  scriptsNeedTrust: false,
  scriptsTrusted: null,
  noticeAccepted: true
}
function extension(id: string, parts: Partial<InstalledExtension> = {}): InstalledExtension {
  return {
    id,
    source: 'listed',
    name: id.toUpperCase(),
    version: '1.0.0',
    description: null,
    icon: null,
    contributes: [],
    trusted: true,
    needsTrust: false,
    languages: [],
    themes: [],
    errors: [],
    ...parts
  }
}

let list: InstalledExtensions
let scope: Lifetime
beforeEach(() => {
  localStorage.clear()
  list = { ...NOTHING }
  runtime.list.mockReset().mockImplementation(async () => list)
  runtime.request.mockReset().mockImplementation(async ({ type, version }) => ({
    type: type === 'install' ? 'installed' : 'empty',
    version: version ?? '2.0.0'
  }))
  scope = createLifetime(null)
})
afterEach(() => scope.dispose())

type Project = { id: string; origin: string; fs: { readText(): Promise<string> } }
function setup(config = '{}', { origin = 'native', files = [] as string[] } = {}) {
  const disk = { config }
  const project = (id: string): Project => ({
    id,
    origin,
    fs: { readText: async () => disk.config }
  })
  let now: Project | null = project('a')
  const [shown, show] = createSignal<Project | null>(now)
  const [status, setStatus] = createSignal('connecting')
  const listeners = new Set<(previous: unknown, next: unknown) => void>()
  const assetChanges = new AssetChangeBus()
  const notifyServer = vi.fn(async () => {})
  const toast = { add: vi.fn(), remove: vi.fn() }
  const buildsOutdated = vi.fn()
  const deleteFolder = vi.fn(async () => {})
  const [stats, setStats] = createSignal<object | null>(null)
  const installed = scope.run(() =>
    createInstalledExtensions({
      workspace: {
        project: shown,
        projectNow: () => now,
        subscribeProjectChange(listener: never) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        }
      },
      lifetime: {
        capture() {
          const opened = now
          const check = <T>(value: T) => {
            if (now !== opened) throw new Error('stale')
            return value
          }
          return {
            project: opened,
            run: async (work: () => unknown) => check(await check(work)())
          }
        }
      },
      languageService: {
        status,
        captureWorkspaceFileChanges: () => notifyServer,
        onOutsideChanges: () => () => {}
      },
      projectFiles: { assetChanges, list: async () => files },
      restoring: () => false,
      async editProjectConfig(edit: (source: string) => string) {
        disk.config = edit(disk.config)
      },
      deleteFolder,
      buildsOutdated
    } as unknown as Parameters<typeof createInstalledExtensions>[0])
  )
  const prompts = scope.run(() =>
    createExtensionPrompts({ installed, toast, buildStats: stats as never })
  )
  return {
    installed,
    prompts,
    toast,
    notifyServer,
    buildsOutdated,
    deleteFolder,
    setStatus,
    setStats,
    assetChanges,
    config: () => JSON.parse(disk.config) as unknown,
    open(id: string) {
      const previous = now
      now = project(id)
      for (const listener of listeners) listener(previous, now)
      show(now)
    }
  }
}
const settle = async () => {
  for (let turn = 0; turn < 4; turn++) await whenSettled()
}
const requests = (type: string) =>
  runtime.request.mock.calls.map(([request]) => request).filter(request => request.type === type)

it('installs and lists an extension of the project', async () => {
  const test = setup('{"salp":{"extensions":{"a":"1.0.0"}}}')
  await settle()
  await test.installed.addToProject('b')
  expect(requests('install')).toEqual([
    { type: 'install', id: 'b', version: undefined, forAllProjects: false }
  ])
  expect(test.config()).toEqual({ salp: { extensions: { a: '1.0.0', b: '2.0.0' } } })
  expect(test.buildsOutdated).toHaveBeenCalledOnce()
  // The server follows config.json.
  expect(test.notifyServer).not.toHaveBeenCalled()

  await test.installed.removeFromProject('a')
  await test.installed.removeFromProject('b')
  expect(test.config()).toEqual({ salp: {} })
})

it('tells the language server when only the store changed', async () => {
  const test = setup('{"salp":{"extensions":{"a":"2.0.0"}}}')
  await settle()
  await test.installed.addToProject('a', '2.0.0')
  await test.installed.installForAll('a')
  expect(test.notifyServer.mock.calls).toEqual(
    Array(2).fill(['salp/.local/extensions/a/manifest.json', null])
  )
})

it('does not list an extension in a project that was opened meanwhile', async () => {
  const test = setup()
  await settle()
  const pending = Promise.withResolvers<unknown>()
  runtime.request.mockReturnValueOnce(pending.promise)
  const adding = test.installed.addToProject('a')
  test.open('b')
  pending.resolve({ type: 'installed', version: '1.0.0' })
  await expect(adding).rejects.toThrow('stale')
  expect(test.config()).toEqual({})
})

it('asks once before the first install, and installs nothing if turned down', async () => {
  list = { ...NOTHING, noticeAccepted: false }
  const test = setup()
  await settle()
  const first = test.installed.addToProject('a')
  await settle()
  test.prompts.notice()!.answer(false)
  expect(await first).toBe(false)
  expect(runtime.request).not.toHaveBeenCalled()

  const second = test.installed.addToProject('a')
  await settle()
  list = { ...NOTHING }
  test.prompts.notice()!.answer(true)
  expect(await second).toBe(true)
  await test.installed.addToProject('b')
  expect(requests('acceptNotice')).toHaveLength(1)
  expect(requests('install')).toHaveLength(2)
})

it('waits for the language server in browsers, and reads the list again after changes', async () => {
  const test = setup('{}', { origin: 'browser' })
  await settle()
  expect(runtime.list).not.toHaveBeenCalled()
  test.setStatus('ready')
  await settle()
  expect(runtime.list).toHaveBeenCalledOnce()
  vi.useFakeTimers()
  for (const path of ['BP/a.json', 'config.json', 'salp/extensions/a/manifest.json'])
    test.assetChanges.emit({ path, kind: 'other', revision: 1 } as never)
  await vi.runAllTimersAsync()
  vi.useRealTimers()
  expect(runtime.list).toHaveBeenCalledTimes(2)
})

it('keeps what applies to all projects while another one opens', async () => {
  const lexer = {} as never
  list = {
    ...NOTHING,
    extensions: [
      extension('a', { source: 'global', languages: [{ id: 'a', extensions: ['.a'], lexer }] }),
      extension('b', { languages: [{ id: 'b', extensions: ['.b'], lexer }] })
    ]
  }
  const test = setup()
  await settle()
  expect(editorLanguages().map(language => language.id)).toEqual(['a', 'b'])
  runtime.list.mockReturnValue(new Promise(() => {}))
  test.open('b')
  await settle()
  expect(test.installed.list().extensions.map(item => item.id)).toEqual(['a'])
  expect(editorLanguages().map(language => language.id)).toEqual(['a'])
})

it('asks several installs at a time together', async () => {
  list = { ...NOTHING, noticeAccepted: false }
  const test = setup()
  await settle()
  const installs = [test.installed.installForAll('a'), test.installed.installForAll('b')]
  await settle()
  test.prompts.notice()!.answer(true)
  expect(await Promise.all(installs)).toEqual([true, true])
  expect(test.prompts.notice()).toBeNull()
  expect(requests('acceptNotice')).toHaveLength(1)
})

it('installs nothing for a project that was opened meanwhile', async () => {
  const missing = ['a', 'b'].map(id => ({ id, version: '1.0.0', source: 'global' as const }))
  list = { ...NOTHING, missing }
  const test = setup()
  await settle()
  const pending = Promise.withResolvers<unknown>()
  runtime.request.mockReturnValueOnce(pending.promise)
  const installing = test.installed.installAll(missing)
  await settle()
  test.open('b')
  pending.resolve({ type: 'installed', version: '1.0.0' })
  await expect(installing).rejects.toThrow('stale')
  expect(requests('install').map(({ id }) => id)).toEqual(['a'])
})

it('asks about what a project brings until there is an answer', async () => {
  list = {
    ...NOTHING,
    extensions: [
      extension('ui', { needsTrust: true, trusted: null }),
      extension('local', { source: 'project', needsTrust: true, trusted: null }),
      extension('theme', { trusted: null })
    ]
  }
  const test = setup()
  await settle()
  const question = test.prompts.question()!
  expect(question.extensions.map(item => item.id)).toEqual(['ui', 'local'])
  expect(question.scripts).toBe(false)
  await test.prompts.answer(null)
  expect(runtime.request).not.toHaveBeenCalled()
  await test.installed.refresh()
  await settle()
  expect(test.prompts.question()).toBeNull()

  // A pull put a local copy in place of the one from the registry.
  list = {
    ...list,
    extensions: [extension('ui', { source: 'project', needsTrust: true, trusted: null })]
  }
  await test.installed.refresh()
  await settle()
  await test.prompts.answer(true)
  expect(requests('trust')).toEqual([
    { type: 'trust', local: { ui: true }, listed: {}, scripts: null }
  ])
})

it.each([
  ['a generator', '{}', ['BP/items/a.gen.ts'], true],
  ['a Dash plugin', '{"compiler":{"plugins":["x"]}}', [], true],
  ['neither', '{"compiler":{"plugins":[]}}', ['BP/scripts/main.ts'], false]
])('asks browsers about scripts of a project with %s', async (_name, config, files, asks) => {
  list = { ...NOTHING, scriptsNeedTrust: true }
  const test = setup(config, { files })
  await settle()
  expect(test.installed.scriptsBlocked()).toBe(asks)
  expect(test.prompts.question()?.scripts ?? false).toBe(asks)
})

it('asks browsers about the first generator that is added to an open project', async () => {
  list = { ...NOTHING, scriptsNeedTrust: true }
  const files: string[] = []
  const test = setup('{}', { files })
  await settle()
  expect(test.installed.scriptsBlocked()).toBe(false)
  files.push('BP/items/a.gen.ts')
  list = { ...list }
  vi.useFakeTimers()
  test.assetChanges.emit({ path: files[0], kind: 'other', revision: 1 } as never)
  await vi.runAllTimersAsync()
  vi.useRealTimers()
  await settle()
  expect(test.prompts.question()?.scripts).toBe(true)
})

it('takes its offers back when they are done elsewhere', async () => {
  const unlisted = extension('b', { source: 'global' })
  list = {
    ...NOTHING,
    global: { b: '1.0.0' },
    extensions: [unlisted],
    missing: [{ id: 'a', version: '1.0.0', source: 'listed' }]
  }
  const test = setup()
  await settle()
  test.setStats({ unlistedExtensions: ['b'] })
  await settle()
  expect(test.toast.add).toHaveBeenCalledTimes(2)
  test.toast.remove.mockClear()
  await test.installed.refresh()
  await settle()
  expect(test.toast.remove).not.toHaveBeenCalled()
  list = { ...list, missing: [], extensions: [extension('a'), extension('b')] }
  await test.installed.refresh()
  await settle()
  expect(test.toast.remove.mock.calls).toEqual([['extensions-missing'], ['extensions-unlisted']])
})

it('offers to install what a project lacks', async () => {
  list = { ...NOTHING, missing: [{ id: 'a', version: '1.0.0', source: 'listed' }] }
  const test = setup('{"salp":{"extensions":{"a":"1.0.0"}}}')
  await settle()
  expect(test.toast.add).toHaveBeenCalledOnce()
  await test.toast.add.mock.calls[0]![0].actions[0].onClick()
  expect(requests('install')).toEqual([
    { type: 'install', id: 'a', version: '1.0.0', forAllProjects: false }
  ])
})

it('offers to list what a build used, unless the user turned it down', async () => {
  list = {
    ...NOTHING,
    global: { a: '1.2.0', b: '1.0.0' },
    extensions: [extension('a', { source: 'global' }), extension('b', { source: 'global' })]
  }
  const test = setup()
  await settle()
  const built = async (unlistedExtensions: string[]) => {
    test.toast.add.mockClear()
    test.setStats({ unlistedExtensions })
    await settle()
    return test.toast.add.mock.calls.map(([toast]) => toast)
  }
  const [toast] = await built(['a'])
  expect(toast.title).toBe('Add A to the project?')
  expect(await built(['a'])).toEqual([])
  await toast.actions[0].onClick()
  expect(test.config()).toEqual({ salp: { extensions: { a: '1.2.0' } } })

  const [other] = await built(['b'])
  other.actions[1].onClick()
  test.toast.remove.mockClear()
  test.open('b')
  await settle()
  expect(test.toast.remove).toHaveBeenCalledWith('extensions-unlisted')
  expect(await built(['b'])).toHaveLength(1)
  test.open('a')
  await settle()
  expect(await built(['b'])).toEqual([])
})

it('shows the last theme until the extensions are there', async () => {
  const document = { ...builtinTheme('light'), ui: { accent: '#123456' } }
  const themes = [{ id: 'sun', label: 'Sun', document }]
  list = { ...NOTHING, extensions: [extension('a', { source: 'global', themes })] }
  const first = setup()
  await settle()
  first.installed.setTheme('global', 'light', 'a:sun')
  await settle()
  expect(first.installed.resolvedTheme().ui.accent).toBe('#123456')
  scope.dispose()

  scope = createLifetime(null)
  const pending = Promise.withResolvers<InstalledExtensions>()
  runtime.list.mockReturnValueOnce(pending.promise)
  const second = setup()
  await settle()
  expect(second.installed.resolvedTheme().ui.accent).toBe('#123456')
  pending.resolve(NOTHING)
  await settle()
  expect(second.installed.resolvedTheme().ui.accent).toBe(builtinTheme('light').ui.accent)
})
