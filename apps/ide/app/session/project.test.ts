import { flush } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { createLifetime } from '~/runtime/owner'
import { createProjectConfig, createProjectGuard } from './project'

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))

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
  documents.controller.bindAuthoredProject(opened)
  const recovery = { discard: vi.fn(async () => {}), resumeDiscarded: vi.fn(async () => {}) }
  const editor = { hasPendingEdits: () => false, flushTab: vi.fn(), saveAll: vi.fn() }
  const guard = scope.run(() =>
    createProjectGuard({
      project: () => opened,
      documents,
      editor: () => editor,
      dirtyCount: documents.dirtyCount,
      recovery: () => recovery,
      toast: { add: vi.fn() }
    })
  )
  return { documents, recovery, editor, guard, opened }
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
      if (retired) documents.controller.reset()
      throw new Error('picker failed')
    })
    guard.resolveDirty('discard')
    await expect(leave).rejects.toThrow('picker failed')
    expect(recovery.resumeDiscarded).toHaveBeenCalledTimes(retired ? 0 : 1)
  }
)

it('keeps unsaved config text when settings try to rewrite the project file', async () => {
  const { documents, opened } = fixture()
  documents.openInBackground({ path: 'config.json', content: '{}' })
  await documents.getResource('config.json')!.commit('{"name":"mine"}')
  flush()
  const save = vi.fn()
  const config = createProjectConfig(() => opened, documents, save)
  await expect(config.editProjectConfig(() => '{}')).rejects.toThrow('unsaved changes')
  expect(save).not.toHaveBeenCalled()
})

it('needs no saved config when nothing in it has to change', async () => {
  const { documents, opened } = fixture()
  documents.openInBackground({ path: 'config.json', content: '{}' })
  await documents.getResource('config.json')!.commit('{"worlds":["worlds/*"]}')
  flush()
  const save = vi.fn()
  const config = createProjectConfig(() => opened, documents, save)
  await config.editProjectConfig(source => source)
  expect(save).not.toHaveBeenCalled()
  expect(documents.getResource('config.json')!.snapshot().dirty).toBe(true)
})
