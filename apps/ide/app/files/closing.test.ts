import { editorServices } from '../../test/editorServices'
import { savesText } from '../../test/savedFiles'
import { flush } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '../../test/workspace'
import { createLifetime } from '~/shared/owner'
import type { EditorFiles } from './editorFiles'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { ConfirmProjectChange } from '~/project/activeProject'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import { createClosing } from './closing'

type Workspace = ReturnType<typeof useProjectWorkspace>

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

function fixture() {
  const scope = createLifetime()
  const documents = scope.run(createIdeDocuments)
  disposers.push(async () => {
    scope.dispose()
    await documents.dispose()
  })
  const opened = { id: 'one', fs: {} } as OpenedProject
  documents.startProject(opened)
  const recovery = {
    checkpoint: vi.fn(async () => {}),
    discard: vi.fn(async (_edits: DiscardedEdits) => {}),
    resumeDiscarded: vi.fn(async () => {}),
    storeNow: vi.fn(async () => {})
  }
  const editor = {
    hasUnfinishedEditsNow: () => false,
    inputsNow: (): ReadonlyMap<string, string> => new Map(),
    flushTab: vi.fn(async (_tabId: string) => {}),
    closeFile: vi.fn(async (tabId: string) => void documents.closeTab(tabId)),
    formatForSave: vi.fn(async (_path: string) => true),
    saveAll: vi.fn(),
    captureRevert: (): ReturnType<EditorFiles['captureRevert']> => null
  }
  const setClosing = vi.fn<Workspace['setClosing']>()
  const toast = { add: vi.fn() }
  const closing = scope.run(() =>
    createClosing({
      lifetime: { onEnd: documents.subscribeActivation },
      workspace: { setClosing },
      documents,
      editor,
      recovery,
      flushOverlays: async () => {},
      toast
    })
  )
  const protection = setClosing.mock.calls[0]![0]
  documents.activeProject.setClosing(protection)
  const confirm: ConfirmProjectChange = (target, commit) =>
    protection.guard('close', new AbortController().signal, ask => ask(target, commit))
  const replaceWith = (next: Partial<OpenedProject>, ask = confirm) =>
    ask({ ...opened, ...next }, async () => true)
  const switchProject = (load: (ask: ConfirmProjectChange) => Promise<void>) =>
    protection.guard('open', new AbortController().signal, async ask => {
      await load(ask)
      return true
    })
  return { documents, recovery, editor, toast, closing, confirm, replaceWith, switchProject }
}

/** A file in a tab. */
async function openFile() {
  const f = fixture()
  f.documents.resources.bindServices(
    editorServices({
      readExternalText: async () => 'saved',
      saveText: savesText(() => {})
    })
  )
  const { tab } = f.documents.open({ path: 'a.ts', content: 'saved', preview: false })
  const resource = f.documents.getResource('a.ts')!
  await resource.flush()
  return { ...f, tab, resource, edit: (text: string) => resource.commit(text) }
}

it('opens a clean picker within the user gesture and blocks it if typing fails to flush', async () => {
  const { closing, documents, editor } = fixture()
  const pick = vi.fn()
  const clean = closing.withDirtyGuard(pick)
  expect(pick).toHaveBeenCalledOnce()
  await clean
  documents.open({ path: 'example.ts', content: 'saved' })
  flush()
  editor.hasUnfinishedEditsNow = () => true
  editor.flushTab.mockRejectedValueOnce(new Error('still editing'))
  await expect(closing.withDirtyGuard(pick)).resolves.toBe(false)
  expect(editor.flushTab).toHaveBeenCalledOnce()
  expect(pick).toHaveBeenCalledOnce()
})

it('offers no save when the project folder is gone', async () => {
  const { closing, documents, confirm } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  await documents.getResource('example.ts')!.commit('unsaved')
  flush()
  const close = vi.fn(async () => true)
  const asked = confirm('missing', close)
  flush()
  expect(closing.question()).toMatchObject({ title: 'Project folder missing', allowSave: false })
  closing.answer('cancel')
  await expect(asked).resolves.toBe(false)
  expect(close).not.toHaveBeenCalled()
})

it('preserves the working text when saving fails before switching projects', async () => {
  const { closing, documents, editor } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.commit('unsaved')
  flush()
  editor.saveAll.mockRejectedValueOnce(new Error('cannot save'))
  const switchProject = vi.fn()
  const leave = closing.withDirtyGuard(switchProject)
  closing.answer('save')
  await expect(leave).resolves.toBe(false)
  expect(editor.saveAll).toHaveBeenCalledOnce()
  expect(switchProject).not.toHaveBeenCalled()
  expect(resource.source.value).toBe('unsaved')
  expect(resource.dirty.value).toBe(true)
})

it.each([false, true])(
  'resumes discarded recovery only for the same activation (retired %s)',
  async retired => {
    const { closing, documents, recovery } = fixture()
    documents.openInBackground({ path: 'example.ts', content: 'saved' })
    await documents.getResource('example.ts')!.commit('unsaved')
    const leave = closing.withDirtyGuard(() => {
      expect(recovery.discard).toHaveBeenCalledOnce()
      if (retired) documents.startProject(null)
      throw new Error('picker failed')
    })
    closing.answer('discard')
    await expect(leave).rejects.toThrow('picker failed')
    expect(recovery.resumeDiscarded).toHaveBeenCalledTimes(retired ? 0 : 1)
  }
)

it('stores discarded edits again when the discard fails', async () => {
  const { closing, documents, recovery } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  await documents.getResource('example.ts')!.commit('unsaved')
  recovery.discard.mockRejectedValueOnce(new Error('still editing'))
  const open = vi.fn()
  const leave = closing.withDirtyGuard(open)
  closing.answer('discard')
  await expect(leave).rejects.toThrow('still editing')
  expect(open).not.toHaveBeenCalled()
  expect(recovery.resumeDiscarded).toHaveBeenCalledOnce()
})

it('gives the action the edits that the user chose to discard', async () => {
  const { closing, documents } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.commit('unsaved')
  const revert = vi.fn(async (discarded?: DiscardedEdits) => {
    expect(discarded?.includes(resource)).toBe(true)
    await resource.commit('newer')
    expect(discarded?.includes(resource)).toBe(false)
  })
  const reverted = closing.withDirtyGuard(revert)
  closing.answer('discard')
  await expect(reverted).resolves.toBe(true)
  expect(revert).toHaveBeenCalledOnce()
})

/** Two unsaved files, and the text that has been saved to each path. */
async function unsavedFiles() {
  const f = fixture()
  const saved: Record<string, string> = {}
  f.documents.resources.bindServices(
    editorServices({
      readText: async path => saved[path] ?? 'saved',
      saveText: savesText((path, source) => (saved[path] = source))
    })
  )
  for (const path of ['BP/a.ts', 'b.ts']) {
    f.documents.openInBackground({ path, content: 'saved' })
    await f.documents.getResource(path)!.commit('unsaved')
  }
  const act = vi.fn(async (_discarded?: DiscardedEdits) => {})
  const ask = (paths: string[]) => f.closing.withFileGuard(paths, act, 'Delete', 'Save first?')
  const isDirty = (path: string) => f.documents.getResource(path)!.snapshot().dirty
  return { ...f, saved, act, ask, isDirty }
}

it.each(['BP/a.ts', 'BP'])('saves only the files it asked about: %s', async path => {
  const f = await unsavedFiles()
  const asked = f.ask([path])
  f.closing.answer('save')
  await expect(asked).resolves.toBe(true)
  expect(f.saved).toEqual({ 'BP/a.ts': 'unsaved' })
  expect(f.editor.formatForSave.mock.calls).toEqual([['BP/a.ts']])
  expect(f.isDirty('b.ts')).toBe(true)
  expect(f.act).toHaveBeenCalledExactlyOnceWith()
})

it('is not stopped by a conflict in another file', async () => {
  const f = await unsavedFiles()
  await f.documents.getResource('b.ts')!.applyExternal('theirs')
  const asked = f.ask(['BP/a.ts'])
  f.closing.answer('save')
  await expect(asked).resolves.toBe(true)
  await f.documents.getResource('BP/a.ts')!.commit('mine')
  await f.documents.getResource('BP/a.ts')!.applyExternal('theirs')
  const refused = f.ask(['BP/a.ts'])
  f.closing.answer('save')
  await expect(refused).resolves.toBe(false)
  expect(f.act).toHaveBeenCalledOnce()
})

it('keeps the recovery of other files when it discards one', async () => {
  const f = await unsavedFiles()
  const asked = f.ask(['BP/a.ts'])
  f.closing.answer('discard')
  await expect(asked).resolves.toBe(true)
  expect(f.act).toHaveBeenCalledExactlyOnceWith(expect.any(DiscardedEdits))
  expect(f.recovery.discard).not.toHaveBeenCalled()
  expect(f.saved).toEqual({})
  const cancelled = f.ask(['BP/a.ts'])
  f.closing.answer('cancel')
  await expect(cancelled).resolves.toBe(false)
  expect(f.act).toHaveBeenCalledOnce()
})

it('discards no edits made after the answer', async () => {
  const f = await unsavedFiles()
  const [a, b] = ['BP/a.ts', 'b.ts'].map(path => f.documents.getResource(path)!)
  await b!.revert()
  f.act.mockImplementation(async discarded => {
    await b!.commit('typed')
    expect([a!, b!].map(resource => discarded!.includes(resource))).toEqual([true, false])
    await a!.commit('typed')
    expect(discarded!.includes(a!)).toBe(false)
  })
  const asked = f.ask(['BP/a.ts', 'b.ts'])
  f.closing.answer('discard')
  await expect(asked).resolves.toBe(true)
  expect(f.act).toHaveBeenCalledOnce()
})

it.each(['discard', 'cancel'] as const)(
  'asks again about edits made while the recovery stores a discard (answer: %s)',
  async answer => {
    const { closing, recovery, documents } = await unsavedFiles()
    const resource = documents.getResource('b.ts')!
    recovery.discard.mockImplementationOnce(async discarded => {
      await resource.commit('typed')
      expect(discarded.includes(resource)).toBe(false)
    })
    const open = vi.fn()
    const leave = closing.withDirtyGuard(open)
    closing.answer('discard')
    await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
    expect(open).not.toHaveBeenCalled()
    closing.answer(answer)
    await expect(leave).resolves.toBe(answer === 'discard')
    expect(open).toHaveBeenCalledTimes(answer === 'discard' ? 1 : 0)
    // The project stays open in both cases, so its edits have to be recoverable again.
    expect(recovery.resumeDiscarded).toHaveBeenCalledOnce()
  }
)

it('leaves after saving the edits made while the recovery stored a discard', async () => {
  const { closing, recovery, documents, saved, isDirty } = await unsavedFiles()
  recovery.discard.mockImplementationOnce(async () => {
    await documents.getResource('b.ts')!.commit('typed')
  })
  const open = vi.fn()
  const leave = closing.withDirtyGuard(open)
  closing.answer('discard')
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  closing.answer('save')
  await expect(leave).resolves.toBe(true)
  expect(open).toHaveBeenCalledOnce()
  expect(saved).toEqual({ 'b.ts': 'typed' })
  expect(isDirty('BP/a.ts')).toBe(true)
})

it.each(['typed while loading', 'nothing'])(
  'saves no discarded edits while another project loads (%s)',
  async typed => {
    const f = await unsavedFiles()
    const [a, b] = ['BP/a.ts', 'b.ts'].map(path => f.documents.getResource(path)!)
    let isReplaced: boolean | undefined
    const leave = f.switchProject(async decision => {
      if (typed !== 'nothing') await b!.commit(typed)
      const asked = f.replaceWith({ id: 'two' }, decision)
      f.closing.answer('save')
      isReplaced = await asked
      // The app also saves when it loses focus.
      await f.closing.saveAllDirty()
    })
    f.closing.answer('discard')
    await leave
    expect(isReplaced).toBe(true)
    expect(f.saved).toEqual(typed === 'nothing' ? {} : { 'b.ts': typed })
    expect(f.editor.saveAll).not.toHaveBeenCalled()
    expect(a!.snapshot()).toMatchObject({ source: 'unsaved', dirty: true })
  }
)

it('does not ask when only other files are unsaved', async () => {
  const f = await unsavedFiles()
  await expect(f.ask(['c.ts'])).resolves.toBe(true)
  expect(f.act).toHaveBeenCalledExactlyOnceWith()
})

it.each([
  ['clean', 'save', true],
  ['clean', 'cancel', false],
  ['discarded', 'discard', true]
] as const)(
  'asks about edits made while another project loads (%s before, answer: %s)',
  async (before, answer, leaves) => {
    const { closing, documents, recovery, editor, replaceWith, switchProject } = fixture()
    documents.openInBackground({ path: 'example.ts', content: 'saved' })
    const resource = documents.getResource('example.ts')!
    await resource.flush()
    editor.saveAll.mockImplementation(() => resource.markClean())
    if (before === 'discarded') await resource.commit('discarded')
    let replaced: boolean | undefined
    const leave = switchProject(async decision => {
      expect(await replaceWith({ id: 'two' }, decision)).toBe(true)
      await resource.commit('typed while loading')
      const asked = replaceWith({ id: 'two' }, decision)
      closing.answer(answer)
      replaced = await asked
    })
    if (before === 'discarded') closing.answer('discard')
    await leave
    expect(replaced).toBe(leaves)
    expect(editor.saveAll).toHaveBeenCalledTimes(answer === 'save' ? 1 : 0)
    expect(recovery.discard).toHaveBeenCalledTimes(before === 'discarded' ? 2 : 0)
    // The next project ends the recovery of this one.
    expect(recovery.storeNow).toHaveBeenCalledTimes(leaves ? 2 : 1)
  }
)

it('stores that nothing is unsaved any more before it leaves', async () => {
  const { closing, documents, recovery, editor } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.commit('edited')
  editor.saveAll.mockImplementation(() => resource.markClean())
  const leave = closing.withDirtyGuard(() => expect(recovery.storeNow).toHaveBeenCalledOnce())
  closing.answer('save')
  expect(await leave).toBe(true)
  expect.assertions(2)
})

it('leaves although the recovery copy fails, and says so', async () => {
  const { closing, documents, recovery, editor, toast, replaceWith } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.commit('edited')
  editor.saveAll.mockImplementation(() => resource.markClean())
  recovery.storeNow.mockRejectedValue(new Error('disk full'))
  const quitting = closing.confirmLeave('Quit', 'Save?', async () => true)
  closing.answer('save')
  expect(await quitting).toBe(true)
  expect(await replaceWith({ id: 'two' })).toBe(true)
  expect(toast.add).toHaveBeenCalledTimes(2)
  expect(toast.add).toHaveBeenCalledWith(expect.objectContaining({ description: 'disk full' }))
})

it('finishes typing before it decides whether another project can replace this one', async () => {
  const { closing, documents, editor, replaceWith } = fixture()
  documents.open({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.flush()
  let isTyping = true
  editor.hasUnfinishedEditsNow = () => isTyping
  editor.flushTab.mockImplementation(async () => {
    isTyping = false
    await resource.commit('typed')
  })
  const asked = replaceWith({ id: 'two' })
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  closing.answer('cancel')
  await expect(asked).resolves.toBe(false)
})

it('asks before another project closes unsaved documents', async () => {
  const { closing, documents, replaceWith } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  await documents.getResource('example.ts')!.commit('unsaved')
  const asked = replaceWith({ id: 'two' })
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  closing.answer('cancel')
  await expect(asked).resolves.toBe(false)
})

it('asks again about what was typed while the recovery copy was stored', async () => {
  const { closing, documents, recovery, replaceWith } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  recovery.storeNow.mockImplementationOnce(async () => {
    await documents.getResource('example.ts')!.commit('typed')
  })
  const asked = replaceWith({ id: 'two' })
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  closing.answer('cancel')
  await expect(asked).resolves.toBe(false)
})

it.each(['the app quits', 'another project opens'])(
  'asks again if a resize that began during the recovery copy changes a file before %s',
  async event => {
    const { closing, edit, editor, recovery, replaceWith } = await openFile()
    const resize = Promise.withResolvers<void>()
    let isResizing = false
    editor.hasUnfinishedEditsNow = () => isResizing
    editor.flushTab.mockImplementation(async () => void (isResizing && (await resize.promise)))
    recovery.storeNow.mockImplementationOnce(async () => void (isResizing = true))
    const asked =
      event === 'the app quits'
        ? closing.confirmLeave('Quit', 'Save?', async () => true)
        : replaceWith({ id: 'two' })
    await vi.waitFor(() => expect(isResizing).toBe(true))
    await new Promise(resolve => setTimeout(resolve))
    await edit('resized')
    isResizing = false
    resize.resolve()
    await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
    closing.answer('cancel')
    await expect(asked).resolves.toBe(false)
  }
)

it('asks again about a draft that changed after it was discarded', async () => {
  const { closing, editor, replaceWith, switchProject } = fixture()
  let name = 'first'
  editor.hasUnfinishedEditsNow = () => true
  editor.inputsNow = () => new Map([['create-feature', name]])
  let isReplaced: boolean | undefined
  const leave = switchProject(async decision => {
    name = 'second'
    isReplaced = await replaceWith({ id: 'two' }, decision)
  })
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  closing.answer('discard')
  await vi.waitFor(() => expect(name).toBe('second'))
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  closing.answer('cancel')
  await leave
  expect(isReplaced).toBe(false)
})

it('asks once about input that no file has before another project opens', async () => {
  const { closing, editor, replaceWith, switchProject } = fixture()
  // A draft in Create Feature stays in its pane, whatever the pane finishes.
  editor.hasUnfinishedEditsNow = () => true
  editor.inputsNow = () => new Map([['create-feature', 'name']])
  let isReplaced: boolean | undefined
  const leave = switchProject(async decision => {
    isReplaced = await replaceWith({ id: 'two' }, decision)
  })
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  closing.answer('discard')
  await vi.waitFor(() => expect(isReplaced ?? closing.questionNow()).toBe(true))
  await expect(leave).resolves.toBe(true)
})

it('remembers what was discarded for a second project while the first one still ends', async () => {
  const f = await unsavedFiles()
  /** The user discards everything, and the project starts to load. */
  const choose = async () => {
    const loaded = Promise.withResolvers<void>()
    const load = vi.fn(() => loaded.promise)
    const leave = f.closing.withDirtyGuard(load)
    f.closing.answer('discard')
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    return () => {
      loaded.resolve()
      return leave
    }
  }
  const endFirst = await choose()
  const endSecond = await choose()
  await expect(endFirst()).resolves.toBe(true)
  // The app saves when it loses focus.
  await f.closing.saveAllDirty()
  expect(f.editor.saveAll).not.toHaveBeenCalled()
  expect(f.saved).toEqual({})
  expect(f.recovery.resumeDiscarded).not.toHaveBeenCalled()
  await expect(endSecond()).resolves.toBe(true)
  expect(f.recovery.resumeDiscarded).toHaveBeenCalledOnce()
})

it('asks nothing when everything is saved', async () => {
  const { closing } = await openFile()
  await expect(closing.confirmLeave('Quit', 'Save?', async () => true)).resolves.toBe(true)
  expect(closing.questionNow()).toBeNull()
})

it('keeps its question and refuses other commands until the answer is carried out', async () => {
  const { closing, editor, edit, resource } = await openFile()
  await edit('edited')
  const saved = Promise.withResolvers<void>()
  editor.saveAll.mockImplementation(async () => {
    await saved.promise
    resource.markClean()
  })
  const other = vi.fn()
  const isRefused = async () => {
    await expect(closing.confirmLeave('Quit', 'Save?', async () => true)).resolves.toBe(false)
    await expect(closing.withDirtyGuard(other)).resolves.toBe(false)
    await expect(closing.withFileGuard(['a.ts'], other, 'Delete', 'Save?')).resolves.toBe(false)
  }
  const first = closing.confirmLeave('Switch project', 'Save first?', async () => true)
  await isRefused()
  expect(closing.questionNow()).toMatchObject({ title: 'Switch project', isBusy: false })
  void closing.answer('save')
  await vi.waitFor(() => expect(editor.saveAll).toHaveBeenCalledOnce())
  expect(closing.questionNow()).toBeNull()
  await isRefused()
  let hasLeft = false
  void first.then(() => (hasLeft = true))
  await Promise.resolve()
  expect(hasLeft).toBe(false)
  saved.resolve()
  await expect(first).resolves.toBe(true)
  expect(other).not.toHaveBeenCalled()
  await expect(closing.confirmLeave('Quit', 'Save?', async () => true)).resolves.toBe(true)
})

it.each(['fails', 'leaves a newer edit'])('stays if the save %s, and can ask again', async how => {
  const { closing, editor, edit, resource } = await openFile()
  await edit('edited')
  editor.saveAll.mockImplementationOnce(async () => {
    if (how === 'fails') throw new Error('Disk full')
    resource.markClean()
    await edit('newer')
  })
  const leaving = closing.confirmLeave('Quit', 'Save?', async () => true)
  void closing.answer('save')
  await expect(leaving).resolves.toBe(false)
  expect(editor.saveAll).toHaveBeenCalledOnce()
  expect(resource.snapshot().dirty).toBe(true)
  for (const choice of ['cancel', 'discard'] as const) {
    const again = closing.confirmLeave('Quit', 'Save?', async () => true)
    void closing.answer(choice)
    await expect(again).resolves.toBe(choice === 'discard')
  }
})

it('lets tabs wait while another question is open, and then closes them', async () => {
  const { documents, closing, editor, edit, tab, resource } = await openFile()
  await edit('edited')
  const clean = documents.open({ path: 'clean.ts', content: '', preview: false }).tab
  const finished = Promise.withResolvers<void>()
  editor.flushTab.mockImplementationOnce(() => finished.promise)
  const open = vi.fn()
  closing.request([tab.id])
  closing.request([clean.id])
  const leave = closing.withDirtyGuard(open, 'Switch project')
  finished.resolve()
  await vi.waitFor(() => expect(editor.flushTab).toHaveBeenCalled())
  await Promise.resolve()
  expect(closing.questionNow()?.title).toBe('Switch project')
  expect(editor.closeFile).not.toHaveBeenCalled()
  void closing.answer('cancel')
  await expect(leave).resolves.toBe(false)
  await vi.waitFor(() => expect(closing.questionNow()?.files).toEqual(['a.ts']))
  await closing.answer('discard')
  await vi.waitFor(() => expect(editor.closeFile).toHaveBeenCalledTimes(2))
  expect(resource.snapshot().dirty).toBe(false)
  expect(open).not.toHaveBeenCalled()
})

it.each([false, true])(
  'leaves only after the files are written and have no newer edits (edited meanwhile: %s)',
  async isEdited => {
    const { documents, closing, editor } = fixture()
    const writing = Promise.withResolvers<void>()
    const write = vi.fn(() => writing.promise)
    documents.resources.bindServices(editorServices({ saveText: savesText(write) }))
    documents.openInBackground({ path: 'hidden.ts', content: 'old' })
    const resource = documents.getResource('hidden.ts')!
    await resource.commit('edited')
    editor.saveAll.mockImplementation(() => documents.saveAll())
    let hasLeft: boolean | undefined
    const leaving = closing
      .confirmLeave('Switch', 'Save?', async () => true)
      .then(left => (hasLeft = left))
    void closing.answer('save')
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
    const editing = isEdited ? resource.commit('newer') : undefined
    await Promise.resolve()
    expect(hasLeft).toBeUndefined()
    writing.resolve()
    await editing
    await expect(leaving).resolves.toBe(!isEdited)
    expect(resource.snapshot()).toMatchObject({
      source: isEdited ? 'newer' : 'edited',
      dirty: isEdited
    })
  }
)

it('reverts one tab and leaves the other files and their recovery copies alone', async () => {
  const { documents, closing, editor, edit, tab, resource, recovery } = await openFile()
  await edit('edited')
  documents.openInBackground({ path: 'other.ts', content: 'saved' })
  const other = documents.getResource('other.ts')!
  await other.commit('unsaved')
  const revert = vi.fn(async (discarded?: DiscardedEdits) => {
    expect([resource, other].map(file => discarded?.includes(file))).toEqual([true, false])
    return true
  })
  editor.captureRevert = () => ({ id: tab.id, revert })
  const reverted = closing.revertActive()
  expect(closing.questionNow()).toMatchObject({ title: 'Revert changes', allowSave: false })
  void closing.answer('discard')
  await reverted
  expect(revert).toHaveBeenCalledOnce()
  expect(recovery.discard).not.toHaveBeenCalled()
})

it.each(['discard', 'cancel'] as const)(
  'asks again when a revert found an edit that the question did not include (answer: %s)',
  async answer => {
    const { closing, editor, edit, tab } = await openFile()
    await edit('edited')
    const revert = vi
      .fn(async () => true)
      .mockImplementationOnce(async () => {
        await edit('typed')
        return false
      })
    editor.captureRevert = () => ({ id: tab.id, revert })
    const reverted = closing.revertActive()
    void closing.answer('discard')
    await vi.waitFor(() => expect(revert).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
    void closing.answer(answer)
    await reverted
    expect(revert).toHaveBeenCalledTimes(answer === 'discard' ? 2 : 1)
  }
)

it('waits for the last tab edit before saving and closing the batch', async () => {
  const { closing, editor, documents, tab, resource, edit } = await openFile()
  await edit('first')
  closing.request([tab.id])
  await vi.waitFor(() => expect(closing.questionNow()?.files).toEqual(['a.ts']))
  const gate = Promise.withResolvers<void>()
  editor.flushTab.mockImplementationOnce(async () => {
    await gate.promise
    await edit('last')
  })
  const saving = closing.answer('save')
  expect(documents.groupStore.getTab(tab.id)).toBe(tab)
  gate.resolve()
  await saving
  expect(resource.diskBaseline()).toBe('last')
  expect(documents.groupStore.getTab(tab.id)).toBeUndefined()
})

it('resumes recovery when a later open fails while the discarded project is still loading', async () => {
  const { documents, closing, edit, recovery } = await openFile()
  const selection = documents.activeProject
  await edit('unsaved')
  const ready = Promise.withResolvers<OpenedProject>()
  const prepare = vi.fn(() => ready.promise)
  const opening = selection.change({ prepare })
  void closing.answer('discard')
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce())
  const failed = selection.change({
    prepare: async () => {
      throw new Error('offline')
    }
  })
  void closing.answer('discard')
  await expect(failed).rejects.toThrow('offline')
  expect(recovery.resumeDiscarded).toHaveBeenCalledOnce()
  const dispose = vi.fn(async () => {})
  ready.resolve({ id: 'late', fs: {}, session: { dispose } } as unknown as OpenedProject)
  expect(await opening).toBe(false)
  expect(dispose).toHaveBeenCalledOnce()
  expect(recovery.resumeDiscarded).toHaveBeenCalledOnce()
})

it('dismisses the question when its catalog entry is removed during confirmation', async () => {
  const { documents, closing, edit, recovery } = await openFile()
  const selection = documents.activeProject
  const dispose = vi.fn(async () => {})
  const ready = Promise.withResolvers<OpenedProject>()
  const opening = selection.change({ catalogId: 'other', prepare: () => ready.promise })
  await edit('keep')
  ready.resolve({ id: 'other', fs: {}, session: { dispose } } as unknown as OpenedProject)
  await vi.waitFor(() => expect(closing.questionNow()).not.toBeNull())
  await selection.remove('other', async () => {})
  expect(closing.questionNow()).toBeNull()
  expect(await opening).toBe(false)
  expect(dispose).toHaveBeenCalledOnce()
  expect(recovery.discard).not.toHaveBeenCalled()
  expect(selection.projectNow()?.id).toBe('one')
})

it('discards the pending pane edit once on restart', async () => {
  const { closing, editor, resource, edit, tab, recovery } = await openFile()
  let pending = true
  editor.hasUnfinishedEditsNow = () => pending
  editor.inputsNow = () => new Map(pending ? [[tab.id, 'typed']] : [])
  editor.flushTab.mockImplementation(async () => {
    if (!pending) return
    pending = false
    await edit('typed')
  })
  const install = vi.fn(async () => true)
  const restart = closing.confirmLeave('Update', 'Save?', install, true)
  expect(closing.questionNow()?.allowSave).toBe(true)
  void closing.answer('discard')
  await vi.waitFor(() => expect(install.mock.calls.length || closing.questionNow()).toBeTruthy())
  expect(closing.questionNow()).toBeNull()
  expect(await restart).toBe(true)
  expect(recovery.discard.mock.calls[0]![0].includes(resource)).toBe(true)
  expect(editor.saveAll).not.toHaveBeenCalled()
})

it('asks again about a later revision while a restart waits for panes', async () => {
  const { closing, editor, edit, tab } = await openFile()
  let pending = true
  editor.hasUnfinishedEditsNow = () => pending
  editor.inputsNow = () => new Map(pending ? [[tab.id, 'typed']] : [])
  editor.flushTab.mockImplementation(async () => {
    if (!pending) return
    pending = false
    await edit('typed')
    await edit('newer')
  })
  const install = vi.fn(async () => true)
  const restart = closing.confirmLeave('Update', 'Save?', install, true)
  await closing.answer('discard')
  expect(closing.questionNow()?.title).toBe('Update')
  closing.answer('cancel')
  expect(await restart).toBe(false)
  expect(install).not.toHaveBeenCalled()
})
