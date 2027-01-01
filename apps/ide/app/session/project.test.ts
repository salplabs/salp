import { createProjectLifetime } from '~/utils/projectOperation'
import { savesText } from '../../test/savedFiles'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { flush } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { createLifetime } from '~/runtime/owner'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import { createConfigEditor, createProjectGuard } from './project'

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))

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
    discard: vi.fn(async (_edits: DiscardedEdits) => {}),
    resumeDiscarded: vi.fn(async () => {}),
    storeNow: vi.fn(async () => {})
  }
  const editor = {
    hasPendingEdits: () => false,
    flushTab: vi.fn(),
    formatForSave: vi.fn(async () => true),
    saveAll: vi.fn()
  }
  const onFolderMissing = vi.fn<Workspace['onFolderMissing']>()
  const onReplace = vi.fn<Workspace['onReplace']>()
  const guard = scope.run(() =>
    createProjectGuard({
      workspace: { projectNow: () => opened, onFolderMissing, onReplace },
      documents,
      editor: () => editor,
      recovery,
      toast: { add: vi.fn() }
    })
  )
  /** Another project has loaded and would replace the open one. */
  const replaceWith = (next: Partial<OpenedProject>) =>
    onReplace.mock.calls[0]![0]({ ...opened, ...next })
  return { documents, recovery, editor, guard, opened, onFolderMissing, replaceWith }
}

it('opens a clean picker within the user gesture and blocks it if typing fails to flush', async () => {
  const { guard, documents, editor } = fixture()
  const pick = vi.fn()
  const clean = guard.withDirtyGuard(pick)
  expect(pick).toHaveBeenCalledOnce()
  await clean
  documents.open({ path: 'example.ts', content: 'saved' })
  flush()
  editor.hasPendingEdits = () => true
  editor.flushTab.mockRejectedValueOnce(new Error('still editing'))
  await expect(guard.withDirtyGuard(pick)).resolves.toBe(false)
  expect(editor.flushTab).toHaveBeenCalledOnce()
  expect(pick).toHaveBeenCalledOnce()
})

it('offers no save when the project folder is gone', async () => {
  const { guard, documents, onFolderMissing } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  await documents.getResource('example.ts')!.commit('unsaved')
  flush()
  const close = vi.fn(async () => {})
  const closing = onFolderMissing.mock.calls[0]![0](close)
  flush()
  expect(guard.request()).toMatchObject({ title: 'Project folder missing', allowSave: false })
  guard.resolveDirty('cancel')
  await expect(closing).resolves.toBe(false)
  expect(close).not.toHaveBeenCalled()
})

it('preserves the working text when saving fails before switching projects', async () => {
  const { guard, documents, editor } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.commit('unsaved')
  flush()
  editor.saveAll.mockRejectedValueOnce(new Error('cannot save'))
  const switchProject = vi.fn()
  const leave = guard.withDirtyGuard(switchProject)
  guard.resolveDirty('save')
  await expect(leave).resolves.toBe(false)
  expect(editor.saveAll).toHaveBeenCalledOnce()
  expect(switchProject).not.toHaveBeenCalled()
  expect(resource.source.value).toBe('unsaved')
  expect(resource.dirty.value).toBe(true)
})

it.each([false, true])(
  'resumes discarded recovery only for the same activation (retired %s)',
  async retired => {
    const { guard, documents, recovery } = fixture()
    documents.openInBackground({ path: 'example.ts', content: 'saved' })
    await documents.getResource('example.ts')!.commit('unsaved')
    const leave = guard.withDirtyGuard(() => {
      expect(recovery.discard).toHaveBeenCalledOnce()
      if (retired) documents.startProject(null)
      throw new Error('picker failed')
    })
    guard.resolveDirty('discard')
    await expect(leave).rejects.toThrow('picker failed')
    expect(recovery.resumeDiscarded).toHaveBeenCalledTimes(retired ? 0 : 1)
  }
)

it('stores discarded edits again when the discard fails', async () => {
  const { guard, documents, recovery } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  await documents.getResource('example.ts')!.commit('unsaved')
  recovery.discard.mockRejectedValueOnce(new Error('still editing'))
  const open = vi.fn()
  const leave = guard.withDirtyGuard(open)
  guard.resolveDirty('discard')
  await expect(leave).rejects.toThrow('still editing')
  expect(open).not.toHaveBeenCalled()
  expect(recovery.resumeDiscarded).toHaveBeenCalledOnce()
})

it('gives the action the edits that the user chose to discard', async () => {
  const { guard, documents } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.commit('unsaved')
  const revert = vi.fn(async (discarded?: DiscardedEdits) => {
    expect(discarded?.includes(resource)).toBe(true)
    await resource.commit('newer')
    expect(discarded?.includes(resource)).toBe(false)
  })
  const reverted = guard.withDirtyGuard(revert)
  guard.resolveDirty('discard')
  await expect(reverted).resolves.toBe(true)
  expect(revert).toHaveBeenCalledOnce()
})

it('keeps unsaved config text when settings try to rewrite the project file', async () => {
  const { documents, opened } = fixture()
  documents.openInBackground({ path: 'config.json', content: '{}' })
  await documents.getResource('config.json')!.commit('{"name":"mine"}')
  flush()
  const save = vi.fn()
  documents.resources.bindServices({ saveText: save })
  const config = createConfigEditor(
    createProjectLifetime(createTestProjectWorkspace(opened), documents),
    documents
  )
  await expect(config.editProjectConfig(() => '{}')).rejects.toThrow('unsaved changes')
  expect(save).not.toHaveBeenCalled()
})

it('needs no saved config when nothing in it has to change', async () => {
  const { documents, opened } = fixture()
  documents.openInBackground({ path: 'config.json', content: '{}' })
  await documents.getResource('config.json')!.commit('{"worlds":["worlds/*"]}')
  flush()
  const save = vi.fn()
  documents.resources.bindServices({ saveText: save })
  const config = createConfigEditor(
    createProjectLifetime(createTestProjectWorkspace(opened), documents),
    documents
  )
  await config.editProjectConfig(source => source)
  expect(save).not.toHaveBeenCalled()
  expect(documents.getResource('config.json')!.snapshot().dirty).toBe(true)
})

/** Two unsaved files, and the text that has been saved to each path. */
async function unsavedFiles() {
  const f = fixture()
  const saved: Record<string, string> = {}
  f.documents.resources.bindServices({
    saveText: savesText((path, source) => (saved[path] = source))
  })
  for (const path of ['BP/a.ts', 'b.ts']) {
    f.documents.openInBackground({ path, content: 'saved' })
    await f.documents.getResource(path)!.commit('unsaved')
  }
  const act = vi.fn(async (_discarded?: DiscardedEdits) => {})
  const ask = (paths: string[]) => f.guard.withFileGuard(paths, act, 'Delete', 'Save first?')
  const isDirty = (path: string) => f.documents.getResource(path)!.snapshot().dirty
  return { ...f, saved, act, ask, isDirty }
}

it.each(['BP/a.ts', 'BP'])('saves only the files it asked about: %s', async path => {
  const f = await unsavedFiles()
  const asked = f.ask([path])
  f.guard.resolveDirty('save')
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
  f.guard.resolveDirty('save')
  await expect(asked).resolves.toBe(true)
  await f.documents.getResource('BP/a.ts')!.commit('mine')
  await f.documents.getResource('BP/a.ts')!.applyExternal('theirs')
  const refused = f.ask(['BP/a.ts'])
  f.guard.resolveDirty('save')
  await expect(refused).resolves.toBe(false)
  expect(f.act).toHaveBeenCalledOnce()
})

it('keeps the recovery of other files when it discards one', async () => {
  const f = await unsavedFiles()
  const asked = f.ask(['BP/a.ts'])
  f.guard.resolveDirty('discard')
  await expect(asked).resolves.toBe(true)
  expect(f.act).toHaveBeenCalledExactlyOnceWith(expect.any(DiscardedEdits))
  expect(f.recovery.discard).not.toHaveBeenCalled()
  expect(f.saved).toEqual({})
  const cancelled = f.ask(['BP/a.ts'])
  f.guard.resolveDirty('cancel')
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
  f.guard.resolveDirty('discard')
  await expect(asked).resolves.toBe(true)
  expect(f.act).toHaveBeenCalledOnce()
})

it.each(['discard', 'cancel'] as const)(
  'asks again about edits made while the recovery stores a discard (answer: %s)',
  async answer => {
    const { guard, recovery, documents } = await unsavedFiles()
    const resource = documents.getResource('b.ts')!
    recovery.discard.mockImplementationOnce(async discarded => {
      await resource.commit('typed')
      expect(discarded.includes(resource)).toBe(false)
    })
    const open = vi.fn()
    const leave = guard.withDirtyGuard(open)
    guard.resolveDirty('discard')
    await vi.waitFor(() => expect(guard.requestNow()).not.toBeNull())
    expect(open).not.toHaveBeenCalled()
    guard.resolveDirty(answer)
    await expect(leave).resolves.toBe(answer === 'discard')
    expect(open).toHaveBeenCalledTimes(answer === 'discard' ? 1 : 0)
    // The project stays open in both cases, so its edits have to be recoverable again.
    expect(recovery.resumeDiscarded).toHaveBeenCalledOnce()
  }
)

it('leaves after saving the edits made while the recovery stored a discard', async () => {
  const { guard, recovery, documents, saved, isDirty } = await unsavedFiles()
  recovery.discard.mockImplementationOnce(async () => {
    await documents.getResource('b.ts')!.commit('typed')
  })
  const open = vi.fn()
  const leave = guard.withDirtyGuard(open)
  guard.resolveDirty('discard')
  await vi.waitFor(() => expect(guard.requestNow()).not.toBeNull())
  guard.resolveDirty('save')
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
    const leave = f.guard.withDirtyGuard(async () => {
      if (typed !== 'nothing') await b!.commit(typed)
      const asked = f.replaceWith({ id: 'two' })
      f.guard.resolveDirty('save')
      isReplaced = await asked
      // The app also saves when it loses focus.
      await f.guard.saveAllDirty()
    })
    f.guard.resolveDirty('discard')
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
    const { guard, documents, recovery, editor, replaceWith } = fixture()
    documents.openInBackground({ path: 'example.ts', content: 'saved' })
    const resource = documents.getResource('example.ts')!
    await resource.flush()
    editor.saveAll.mockImplementation(() => resource.markClean())
    if (before === 'discarded') await resource.commit('discarded')
    let replaced: boolean | undefined
    const leave = guard.withDirtyGuard(async () => {
      expect(await replaceWith({ id: 'two' })).toBe(true)
      await resource.commit('typed while loading')
      const asked = replaceWith({ id: 'two' })
      guard.resolveDirty(answer)
      replaced = await asked
    })
    if (before === 'discarded') guard.resolveDirty('discard')
    await leave
    expect(replaced).toBe(leaves)
    expect(editor.saveAll).toHaveBeenCalledTimes(answer === 'save' ? 1 : 0)
    expect(recovery.discard).toHaveBeenCalledTimes(before === 'discarded' ? 2 : 0)
    // The next project ends the recovery of this one.
    expect(recovery.storeNow).toHaveBeenCalledTimes(leaves ? 2 : 1)
  }
)

it('stores that nothing is unsaved any more before it leaves', async () => {
  const { guard, documents, recovery, editor } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.commit('edited')
  editor.saveAll.mockImplementation(() => resource.markClean())
  const leave = guard.withDirtyGuard(() => expect(recovery.storeNow).toHaveBeenCalledOnce())
  guard.resolveDirty('save')
  expect(await leave).toBe(true)
  expect.assertions(2)
})

it('finishes typing before it decides whether another project can replace this one', async () => {
  const { guard, documents, editor, replaceWith } = fixture()
  documents.open({ path: 'example.ts', content: 'saved' })
  const resource = documents.getResource('example.ts')!
  await resource.flush()
  let isTyping = true
  editor.hasPendingEdits = () => isTyping
  editor.flushTab.mockImplementation(async () => {
    isTyping = false
    await resource.commit('typed')
  })
  const asked = replaceWith({ id: 'two' })
  await vi.waitFor(() => expect(guard.requestNow()).not.toBeNull())
  guard.resolveDirty('cancel')
  await expect(asked).resolves.toBe(false)
})

it('asks before another project closes unsaved documents', async () => {
  const { guard, documents, replaceWith } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  await documents.getResource('example.ts')!.commit('unsaved')
  const asked = replaceWith({ id: 'two' })
  await vi.waitFor(() => expect(guard.requestNow()).not.toBeNull())
  guard.resolveDirty('cancel')
  await expect(asked).resolves.toBe(false)
})

it('asks again about what was typed while the recovery copy was stored', async () => {
  const { guard, documents, recovery, replaceWith } = fixture()
  documents.openInBackground({ path: 'example.ts', content: 'saved' })
  recovery.storeNow.mockImplementationOnce(async () => {
    await documents.getResource('example.ts')!.commit('typed')
  })
  const asked = replaceWith({ id: 'two' })
  await vi.waitFor(() => expect(guard.requestNow()).not.toBeNull())
  guard.resolveDirty('cancel')
  await expect(asked).resolves.toBe(false)
})
