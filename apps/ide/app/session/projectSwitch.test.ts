// @vitest-environment jsdom
import { editorCatalog } from '../../test/editors'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import { afterEach, expect, it, vi } from 'vitest'
import { opfsEntry } from '../../test/projectCatalog'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { useToast } from '~/shell/notifications/useToast'
import { createWorkbenchWorkspace } from './workbench/workspace'
import { createSession } from './createSession'

const projects = vi.hoisted(() => new Map<string, unknown>())

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  openLanguageServer: () => new Promise(() => {}),
  discoverProjectFiles: async () => [],
  parseJsonc: vi.fn(async (source: string) => JSON.parse(source)),
  parseProjectConfig: async (source: string) => JSON.parse(source)
}))
vi.mock('@salplabs/ide-runtime/browser/hub', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser/hub')>()),
  scheduleIdleBuildWasmPrefetch: vi.fn(),
  renameCatalogProject: async () => {},
  listWebCatalog: async () => ({ projects: [opfsEntry('one'), opfsEntry('two')], libraries: [] }),
  checkWebCatalogProject: async (entry: object) => ({ entry, handle: {}, checkedAt: Date.now() }),
  openCatalogProject: async (id: string) => projects.get(id)
}))

const PATH = 'BP/notes.txt'

/** A project with files in memory. `held` delays its writes and builds. */
function project(id: string) {
  const files = new Map([
    ['config.json', `{"namespace":"${id}"}`],
    [PATH, id]
  ])
  const held = { write: Promise.resolve(), build: Promise.resolve() }
  const writing = vi.fn()
  const dispose = vi.fn(async () => {})
  const building = vi.fn()
  projects.set(id, {
    ...opfsEntry(id),
    buildMode: 'debug',
    fs: {
      list: async () => [],
      exists: async (path: string) => files.has(path),
      readText: async (path: string) => {
        const text = files.get(path)
        if (text === undefined) throw Object.assign(new Error('missing'), { code: 'not-found' })
        return text
      },
      readBytes: async () => new Uint8Array(),
      createDirectory: async () => {},
      writeText: async (path: string, text: string) => {
        writing(path)
        await held.write
        files.set(path, text)
      }
    },
    session: {
      applyChanges: async () => ({ revision: 1 }),
      configure: async () => {},
      setMode: async () => {},
      cancel: () => {},
      lint: async () => ({ diagnostics: [] }),
      build: async () => {
        building()
        await held.build
        return { warnings: [] }
      },
      dispose
    }
  })
  return { files, held, writing, building, dispose }
}

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  projects.clear()
})

/** The real session with the first project open and its notes in a tab. */
async function openFirst() {
  localStorage.clear()
  const one = project('one')
  const two = project('two')
  const scope = createLifetime()
  const session = scope.run(() => createSession(editorCatalog().definitions))
  const { workspace } = session.library
  const { documents } = session.editor
  closers.push(async () => {
    scope.dispose()
    await documents.dispose()
  })
  /** What the user typed that the pane hasn't passed on yet. */
  let typed: string | null = null
  const pane = {
    hasPendingEdits: () => typed !== null,
    flush: async () => {
      if (typed === null) return
      const text = typed
      typed = null
      await documents.getResource(PATH)!.commit(text)
    }
  }
  const opens = (id: string) =>
    vi.waitFor(() => {
      expect(workspace.projectNow()?.id).toBe(id)
      expect(workspace.project()?.id).toBe(id)
    })
  await vi.waitFor(() => expect(session.library.visible()).toBe(true))
  await workspace.openProject('one')
  await opens('one')
  const openNotes = async (from = one) => {
    const { tab } = documents.open({ path: PATH, content: from.files.get(PATH)! })
    documents.tabHost.connectPane(tab.id, () => pane)
    await whenSettled()
    return documents.getResource(PATH)!
  }
  /** A file that the user opened by itself, with unsaved text. */
  const openLoose = async () => {
    const { openedFiles } = session.files
    const disk = { text: 'loose', write: Promise.resolve() }
    const writing = vi.fn()
    const path = openedFiles.add({
      id: 'loose',
      name: 'loose.txt',
      read: async () => new TextEncoder().encode(disk.text),
      write: async bytes => {
        writing()
        await disk.write
        disk.text = new TextDecoder().decode(bytes)
      }
    })
    documents.open({ path, content: disk.text, preview: false })
    const document = documents.getResource(path)!
    await document.commit('typed')
    return { path, disk, writing, document }
  }
  return {
    session,
    workspace,
    documents,
    one,
    two,
    opens,
    openNotes,
    openLoose,
    type: (t: string) => (typed = t)
  }
}

it('saves the text that is still in a pane before another project opens', async () => {
  const f = await openFirst()
  await f.openNotes()
  f.type('typed')
  f.session.library.openRecent('two')
  await vi.waitFor(() => expect(f.session.closing.questionNow()).not.toBeNull())
  f.session.closing.answer('save')
  await f.opens('two')
  expect(f.one.files.get(PATH)).toBe('typed')
  expect(f.two.files.get(PATH)).toBe('two')
  expect(f.documents.unsavedWork.filesNow('everything')).toEqual([])
})

it('keeps the project and the text of a pane if the switch is cancelled', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  f.type('typed')
  f.session.library.openRecent('two')
  await vi.waitFor(() => expect(f.session.closing.questionNow()).not.toBeNull())
  f.session.closing.answer('cancel')
  await Promise.resolve()
  expect(f.workspace.projectNow()?.id).toBe('one')
  expect(notes.snapshot()).toMatchObject({ source: 'typed', dirty: true })
  expect(f.one.files.get(PATH)).toBe('one')
})

it('asks and finishes a running save when a switch skips the first question', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  await notes.commit('typed')
  const write = Promise.withResolvers<void>()
  f.one.held.write = write.promise
  const saving = notes.save()
  await vi.waitFor(() => expect(f.one.writing).toHaveBeenCalledWith(PATH))
  // The write has started before its pending flag reaches the guard.
  vi.spyOn(notes, 'hasPendingWork').mockReturnValueOnce(false)
  const switching = f.workspace.openProject('two')
  await vi.waitFor(() => expect(f.session.closing.questionNow()).not.toBeNull())
  f.session.closing.answer('discard')
  await whenSettled()
  expect(f.one.dispose).not.toHaveBeenCalled()
  write.resolve()
  expect(await saving).toBe(true)
  await switching
  expect(f.one.files.get(PATH)).toBe('typed')
  expect(f.one.dispose).toHaveBeenCalledOnce()
  expect(f.two.files.get(PATH)).toBe('two')
  expect(f.two.writing).not.toHaveBeenCalled()
})

it.each(['save', 'discard'] as const)(
  'waits for a running save before it switches (%s)',
  async decision => {
    const f = await openFirst()
    const notes = await f.openNotes()
    await notes.commit('typed')
    const write = Promise.withResolvers<void>()
    f.one.held.write = write.promise
    const saving = notes.save()
    await vi.waitFor(() => expect(f.one.writing).toHaveBeenCalledWith(PATH))
    // The write has started before its pending flag reaches the guard.
    vi.spyOn(notes, 'hasPendingWork').mockReturnValueOnce(false)
    f.session.library.openRecent('two')
    await vi.waitFor(() => expect(f.session.closing.questionNow()).not.toBeNull())
    f.session.closing.answer(decision)
    await whenSettled()
    expect(f.workspace.projectNow()?.id).toBe('one')
    write.resolve()
    expect(await saving).toBe(true)
    await f.opens('two')
    expect(f.one.files.get(PATH)).toBe('typed')
    expect(f.two.writing).not.toHaveBeenCalled()
  }
)

it('keeps unsaved text and a running save when the project gets another name', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  const { controller } = f.documents
  await notes.commit('saving')
  const write = Promise.withResolvers<void>()
  f.one.held.write = write.promise
  const saving = notes.save()
  await vi.waitFor(() => expect(f.one.writing).toHaveBeenCalledWith(PATH))
  await f.workspace.renameInCatalog('one', 'Renamed')
  await vi.waitFor(() => expect(f.workspace.project()?.name).toBe('Renamed'))
  await notes.commit('typed')
  write.resolve()
  await saving.catch(() => {})
  expect(f.one.files.get(PATH)).toBe('saving')
  expect(f.documents.controller).toBe(controller)
  expect(f.documents.getResource(PATH)).toBe(notes)
  expect(notes.snapshot()).toMatchObject({ source: 'typed', dirty: true })
  expect(await notes.save()).toBe(true)
  expect(f.one.files.get(PATH)).toBe('typed')
  expect(f.one.dispose).not.toHaveBeenCalled()
})

it('finishes a running save before it closes the project', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  await notes.commit('typed')
  const write = Promise.withResolvers<void>()
  f.one.held.write = write.promise
  const saving = notes.save()
  await vi.waitFor(() => expect(f.one.writing).toHaveBeenCalledWith(PATH))
  const closing = f.workspace.clear()
  expect(f.workspace.projectNow()).toBeNull()
  await whenSettled()
  expect(f.one.dispose).not.toHaveBeenCalled()
  write.resolve()
  // The file is written. Who asked for the save learns that its project is closed.
  await Promise.allSettled([saving, closing])
  expect(f.one.files.get(PATH)).toBe('typed')
  expect(f.one.dispose).toHaveBeenCalledOnce()
  expect(f.documents.tabs()).toEqual([])
  expect(f.documents.resources.list()).toEqual([])
})

it('keeps a document of the previous project from writing into the next one', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  await f.workspace.openProject('two')
  await f.opens('two')
  await notes.commit('late').catch(() => {})
  await notes.save().catch(() => {})
  expect(f.two.files.get(PATH)).toBe('two')
  expect(f.one.files.get(PATH)).toBe('one')
  const next = await f.openNotes(f.two)
  expect(next).not.toBe(notes)
  await next.commit('typed')
  expect(await next.save()).toBe(true)
  expect(f.two.files.get(PATH)).toBe('typed')
  expect(f.one.files.get(PATH)).toBe('one')
})

it('keeps a file that was opened while the previous project closes, and saves it where it is', async () => {
  const f = await openFirst()
  const closed = Promise.withResolvers<void>()
  f.one.dispose.mockReturnValueOnce(closed.promise)
  const switching = f.workspace.openProject('two')
  await vi.waitFor(() => expect(f.one.dispose).toHaveBeenCalled())
  const loose = await f.openLoose()
  closed.resolve()
  await switching
  await f.opens('two')
  expect(f.documents.getResource(loose.path)).toBe(loose.document)
  expect(loose.document.snapshot()).toMatchObject({ source: 'typed', dirty: true })
  expect(await loose.document.save()).toBe(true)
  expect(loose.disk.text).toBe('typed')
  expect(f.two.writing).not.toHaveBeenCalled()
  await loose.document.commit('again')
  const { sources } = f.documents.controller
  await vi.waitFor(() =>
    expect(new TextDecoder().decode(sources.getBytes(loose.path)!)).toBe('again')
  )
})

it('finishes a running save of a file that was opened by itself before the project changes', async () => {
  const f = await openFirst()
  const loose = await f.openLoose()
  const write = Promise.withResolvers<void>()
  loose.disk.write = write.promise
  const saving = loose.document.save()
  await vi.waitFor(() => expect(loose.writing).toHaveBeenCalled())
  // The write has started before its pending flag reaches the guard.
  vi.spyOn(loose.document, 'hasPendingWork').mockReturnValueOnce(false)
  const switching = f.workspace.openProject('two')
  await vi.waitFor(() => expect(f.session.closing.questionNow()).not.toBeNull())
  void f.session.closing.answer('discard')
  await whenSettled()
  expect(f.one.dispose).not.toHaveBeenCalled()
  write.resolve()
  expect(await saving).toBe(true)
  await switching
  expect(loose.disk.text).toBe('typed')
  expect(f.two.writing).not.toHaveBeenCalled()
})

it('drops a change of the settings that is ready after the switch', async () => {
  const f = await openFirst()
  const parsing = Promise.withResolvers<void>()
  const parsed = Promise.withResolvers<unknown>()
  vi.mocked(parseJsonc).mockImplementationOnce(async () => {
    parsing.resolve()
    return parsed.promise
  })
  const edit = f.session.shell.editProjectConfig(() => '{"namespace":"late"}')
  const rejected = expect(edit).rejects.toThrow()
  await parsing.promise
  await f.workspace.openProject('two')
  await f.opens('two')
  parsed.resolve({})
  await rejected
  expect(f.one.files.get('config.json')).toBe('{"namespace":"one"}')
  expect(f.two.files.get('config.json')).toBe('{"namespace":"two"}')
  expect(f.two.writing).not.toHaveBeenCalled()
})

it('does not show a build in the next project that ends after the switch', async () => {
  const f = await openFirst()
  const build = Promise.withResolvers<void>()
  f.one.held.build = build.promise
  const running = f.session.output.build.runBuild()
  await vi.waitFor(() => expect(f.one.building).toHaveBeenCalled())
  await f.workspace.openProject('two')
  await f.opens('two')
  build.resolve()
  await running
  await vi.waitFor(() => expect(f.session.output.build.state().phase).toBe('idle'))
  expect(f.session.output.build.state().stats).toBeNull()
})

it.each(['file.save', 'file.saveAll', 'file.saveWithoutFormatting', 'guard'])(
  'writes the edited file through %s without a mounted editor',
  async command => {
    const f = await openFirst()
    const notes = await f.openNotes()
    await notes.commit('without a pane')
    await whenSettled()
    if (command === 'guard') expect(await f.session.closing.saveAll()).toBe(true)
    else await f.session.shell.appActions.run(command)
    await vi.waitFor(() => expect(f.one.files.get(PATH)).toBe('without a pane'))
    expect(notes.snapshot().dirty).toBe(false)
  }
)

it('saves edits after the editor view is removed', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  const view = createLifetime()
  try {
    view.run(() => createWorkbenchWorkspace(f.session).groups())
    await whenSettled()
    await notes.commit('keep on unmount')
  } finally {
    view.dispose()
  }
  await whenSettled()
  expect(notes.snapshot().dirty).toBe(true)
  await f.session.shell.appActions.run('file.save')
  await vi.waitFor(() => expect(f.one.files.get(PATH)).toBe('keep on unmount'))
  expect(notes.snapshot().dirty).toBe(false)
})

it('formats an open document before an editor mounts and keeps the edit undoable', async () => {
  const f = await openFirst()
  const { active } = f.documents.open({
    path: 'config.json',
    content: f.one.files.get('config.json')!
  })
  await active.flush()
  const before = active.snapshot().source
  const formatted = '{\n  "namespace": "one"\n}'
  const format = vi.spyOn(f.documents.resources.services, 'formatText').mockResolvedValue(formatted)
  await whenSettled()
  await f.session.shell.appActions.run('work.format')
  await vi.waitFor(() => expect(format).toHaveBeenCalledWith('config.json', before))
  await active.flush()
  expect(active.snapshot().source).toBe(formatted)
  await active.undo()
  expect(active.snapshot().source).toBe(before)
})

it('keeps the original project usable if the last resource flush fails', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  await notes.flush()
  const { controller } = f.documents
  const report = vi.spyOn(useToast(), 'add')
  vi.spyOn(controller, 'flush').mockRejectedValueOnce(new Error('Cannot finish edits'))
  await f.workspace.openProject('two')
  expect(f.workspace.projectNow()?.id).toBe('one')
  expect(controller.signal.aborted).toBe(false)
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({ description: 'Cannot finish edits', color: 'error' })
  )
  expect(f.one.dispose).not.toHaveBeenCalled()
  expect(f.two.dispose).toHaveBeenCalledOnce()
  await notes.commit('still open')
  expect(await notes.save()).toBe(true)
  expect(f.one.files.get(PATH)).toBe('still open')
})

it('does not use a different command’s discard as permission to switch projects', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  await notes.commit('keep')
  const hold = Promise.withResolvers<void>()
  const started = vi.fn(() => hold.promise)
  const command = f.session.closing.withDirtyGuard(started)
  await vi.waitFor(() => expect(f.session.closing.questionNow()).not.toBeNull())
  await f.session.closing.answer('discard')
  await vi.waitFor(() => expect(started).toHaveBeenCalledOnce())
  try {
    const switching = f.workspace.openProject('two')
    await vi.waitFor(() =>
      expect(f.session.closing.questionNow() || f.one.dispose.mock.calls.length).toBeTruthy()
    )
    expect(f.session.closing.questionNow()).not.toBeNull()
    f.session.closing.answer('cancel')
    await switching
    expect(f.workspace.projectNow()?.id).toBe('one')
    expect(notes.snapshot()).toMatchObject({ source: 'keep', dirty: true })
  } finally {
    hold.resolve()
    await command
  }
})

it('reports a cleanup failure and keeps the new project open', async () => {
  const f = await openFirst()
  const report = vi.spyOn(useToast(), 'add')
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  f.one.dispose.mockRejectedValueOnce(new Error('Cannot release old session'))
  await f.workspace.openProject('two')
  await f.opens('two')
  expect(logged).toHaveBeenCalledOnce()
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({ description: 'Cannot release old session', color: 'error' })
  )
  expect(f.two.dispose).not.toHaveBeenCalled()
})

it('asks about text that arrives in the final flush before retiring', async () => {
  const f = await openFirst()
  const notes = await f.openNotes()
  const { controller } = f.documents
  const flush = controller.flush.bind(controller)
  vi.spyOn(controller, 'flush').mockImplementationOnce(async () => {
    await flush()
    await notes.commit('last edit')
  })
  const switching = f.workspace.openProject('two')
  await vi.waitFor(() => expect(f.session.closing.questionNow()).not.toBeNull())
  expect(controller.signal.aborted).toBe(false)
  f.session.closing.answer('cancel')
  await switching
  expect(f.workspace.projectNow()?.id).toBe('one')
  expect(notes.snapshot()).toMatchObject({ source: 'last edit', dirty: true })
  expect(f.one.dispose).not.toHaveBeenCalled()
  expect(f.two.dispose).toHaveBeenCalledOnce()
})
