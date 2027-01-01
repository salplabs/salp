import { describe, expect, it, vi } from 'vite-plus/test'
import { createUiExtensionHost } from './host'
import { matchesFiles } from './glob'
import type { ProjectFileHost, UiExtensionServices } from './contracts'
import { currentServices } from './services'

function install(host: ReturnType<typeof createUiExtensionHost>, id = 'models') {
  let services!: UiExtensionServices
  host.install(
    { id, name: 'Models', version: '1', contributes: { ui: { path: 'extension.ts' } } },
    () => {
      services = currentServices()
    }
  )
  return () => services
}

function files(): ProjectFileHost & { stored: Map<string, Uint8Array> } {
  const stored = new Map<string, Uint8Array>()
  return {
    stored,
    icon: () => ({ icon: 'i-lucide-file' }),
    editText: vi.fn(async () => false),
    read: vi.fn(async (path: string) => stored.get(path) ?? null),
    write: vi.fn(async files => {
      for (const file of files)
        stored.set(
          file.path,
          typeof file.content === 'string' ? new TextEncoder().encode(file.content) : file.content
        )
    }),
    remove: vi.fn(async (path: string) => {
      stored.delete(path)
    }),
    open: vi.fn(async () => {})
  }
}

describe('file globs', () => {
  it('matches project paths, with the last matching glob deciding', () => {
    expect(matchesFiles(['**/*.bbmodel'], 'RP/models/cow.bbmodel')).toBe(true)
    expect(matchesFiles(['**/*.bbmodel'], 'cow.bbmodel')).toBe(true)
    expect(matchesFiles(['RP/*.{png,tga}'], 'RP/a.tga')).toBe(true)
    expect(matchesFiles(['RP/*.png'], 'RP/sub/a.png')).toBe(false)
    expect(matchesFiles(['**/*.json', '!**/manifest.json'], 'BP/manifest.json')).toBe(false)
    expect(matchesFiles(['!**/manifest.json'], 'BP/item.json')).toBe(true)
    expect(matchesFiles([], 'BP/item.json')).toBe(false)
    // Character sets, also inside alternatives, match one character.
    expect(matchesFiles(['**/*.[pP][nN][gG]'], 'RP/a.PnG')).toBe(true)
    expect(matchesFiles(['**/*.{[jJ][pP]{g,eg},tga}'], 'RP/a.JPeg')).toBe(true)
    expect(matchesFiles(['**/*.{[jJ][pP]{g,eg},tga}'], 'RP/a.tga')).toBe(true)
    expect(matchesFiles(['RP/[a-c].json'], 'RP/b.json')).toBe(true)
    expect(matchesFiles(['RP/[!a-c].json'], 'RP/b.json')).toBe(false)
    expect(matchesFiles(['RP/[!a-c]'], 'RP/d')).toBe(true)
    expect(matchesFiles(['RP/[!a-c]'], 'RP//')).toBe(false)
    expect(matchesFiles(['RP/a[.json'], 'RP/a[.json')).toBe(true)
    // A `]` first in a set is a member; sets and `?` stay within a folder.
    expect(matchesFiles(['[!]a]'], 'b')).toBe(true)
    expect(matchesFiles(['[!]a]'], ']')).toBe(false)
    expect(matchesFiles(['[]a]x'], ']x')).toBe(true)
    expect(matchesFiles(['a[/]b'], 'a/b')).toBe(false)
    expect(matchesFiles(['a?b'], 'a/b')).toBe(false)
    expect(matchesFiles(['[^a]'], '^')).toBe(true)
    expect(matchesFiles(['[!-a]'], 'B')).toBe(true)
    expect(matchesFiles(['[!-a]'], '-')).toBe(false)
    expect(matchesFiles(['[!-a]'], '/')).toBe(false)
    expect(matchesFiles(['[\\]'], '\\')).toBe(true)
    // A comma in a set does not split alternatives.
    expect(matchesFiles(['{[,;],x}'], ',')).toBe(true)
    expect(matchesFiles(['{[,;],x}'], 'x')).toBe(true)
    // One character, however many code units it takes.
    expect(matchesFiles(['RP/?.png'], 'RP/😀.png')).toBe(true)
    // An invalid glob matches nothing and leaves the others working.
    expect(matchesFiles(['RP/[z-a].png'], 'RP/b.png')).toBe(false)
    expect(matchesFiles(['RP/[z-a].png', '**/*.png'], 'RP/b.png')).toBe(true)
    expect(matchesFiles(['**/*.png', '!RP/[z-a].png'], 'RP/b.png')).toBe(true)
  })
})

describe('file contributions', () => {
  it('lists matching file actions and openers and retires them with the extension', async () => {
    const host = createUiExtensionHost()
    const services = install(host)
    await host.enable('models')
    const run = vi.fn()
    const open = vi.fn()
    services().fileActions.register({ id: 'unwrap', title: 'Unwrap', files: ['**/*.bbmodel'], run })
    services().fileOpeners.register({
      id: 'studio',
      title: 'Model Studio',
      files: ['**/*.bbmodel'],
      default: true,
      open
    })
    expect(host.fileActionsFor('RP/cow.json')).toEqual([])
    const [action] = host.fileActionsFor('RP/models/cow.bbmodel')
    expect(action).toMatchObject({ id: 'extension.models.unwrap', title: 'Unwrap' })
    expect(host.getSnapshot().fileActions).toEqual([
      {
        id: 'extension.models.unwrap',
        title: 'Unwrap',
        files: ['**/*.bbmodel'],
        extensionId: 'models'
      }
    ])
    expect(await host.runFileAction(action!.id, 'RP/models/cow.bbmodel')).toBe(true)
    expect(run).toHaveBeenCalledWith('RP/models/cow.bbmodel')
    expect(host.defaultFileOpener('RP/models/cow.bbmodel')?.id).toBe('extension.models.studio')
    expect(await host.openFile('extension.models.studio', 'RP/models/cow.bbmodel')).toBe(true)
    expect(open).toHaveBeenCalledWith('RP/models/cow.bbmodel')

    host.disable('models')
    expect(host.fileActionsFor('RP/models/cow.bbmodel')).toEqual([])
    expect(host.defaultFileOpener('RP/models/cow.bbmodel')).toBeNull()
    expect(await host.runFileAction(action!.id, 'RP/models/cow.bbmodel')).toBe(false)
  })

  it('reads, writes, removes and opens project files through the bound host', async () => {
    const host = createUiExtensionHost()
    const services = install(host)
    await host.enable('models')
    const port = files()
    host.bind({ showSidebar: () => false, files: port })
    const project = services().files
    expect(await project.readText('RP/a.json')).toBeNull()
    expect(await project.exists('RP/a.json')).toBe(false)
    await project.write([
      { path: 'RP/a.json', content: '{"a":1}' },
      { path: 'RP/a.png', content: new Uint8Array([1, 2]) }
    ])
    expect(await project.readText('RP/a.json')).toBe('{"a":1}')
    expect(await project.read('RP/a.png')).toEqual(new Uint8Array([1, 2]))
    await project.open('RP/a.json', { with: 'text' })
    expect(port.open).toHaveBeenCalledWith('RP/a.json', { with: 'text' }, expect.any(AbortSignal))
    await project.remove('RP/a.json')
    expect(await project.exists('RP/a.json')).toBe(false)

    // Text edits go to the host's one-step edit, when it has one.
    const change = (current: string | null) => `${current ?? ''}x`
    await expect(project.editText('RP/a.txt', change)).rejects.toThrow(
      'Editing project files is unavailable'
    )
    port.editText = vi.fn(async () => true)
    expect(await project.editText('RP/a.txt', change)).toBe(true)
    expect(port.editText).toHaveBeenCalledWith('RP/a.txt', change, expect.any(AbortSignal))
  })

  it('rejects file calls without a project host or after the extension is disabled', async () => {
    const host = createUiExtensionHost()
    const services = install(host)
    await host.enable('models')
    const project = services().files
    await expect(project.read('RP/a.json')).rejects.toThrow('file services are unavailable')
    let finish!: () => void
    const port = files()
    port.write = vi.fn(() => new Promise<void>(done => (finish = done)))
    host.bind({ showSidebar: () => false, files: port })
    const pending = project.write([{ path: 'RP/a.json', content: '{}' }])
    const signal = vi.mocked(port.write).mock.calls[0]![1]
    host.disable('models')
    expect(signal.aborted).toBe(true)
    finish()
    await expect(pending).rejects.toThrow('stale')
  })
})

describe('confirmations', () => {
  it('queues questions in order and answers them through the host', async () => {
    const host = createUiExtensionHost()
    const services = install(host)
    await host.enable('models')
    const first = services().dialogs.confirm({
      title: 'Replace?',
      confirmLabel: 'Replace',
      danger: true
    })
    const second = services().dialogs.confirm({ title: 'Again?' })
    const ticket = host.getSnapshot().confirmation!
    expect(ticket).toMatchObject({
      title: 'Replace?',
      confirmLabel: 'Replace',
      danger: true,
      extensionId: 'models'
    })
    host.resolveConfirmation(ticket.id, true)
    expect(await first).toBe(true)
    expect(host.getSnapshot().confirmation?.title).toBe('Again?')
    host.resolveConfirmation(host.getSnapshot().confirmation!.id, false)
    expect(await second).toBe(false)
    expect(host.getSnapshot().confirmation).toBeNull()
  })

  it('answers no when the extension is disabled', async () => {
    const host = createUiExtensionHost()
    const services = install(host)
    await host.enable('models')
    const dialogs = services().dialogs
    const question = dialogs.confirm({ title: 'Replace?' })
    host.disable('models')
    expect(await question).toBe(false)
    expect(host.getSnapshot().confirmation).toBeNull()
    expect(await dialogs.confirm({ title: 'Late?' })).toBe(false)
  })
})
