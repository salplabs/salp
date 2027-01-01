// @vitest-environment jsdom
import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { createEditorFiles } from '~/files/editorFiles'
import { workspaceActions, workspaceDefaults } from '../../../test/editorWorkspace'
import { createLifetime } from '~/shared/owner'
import { flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from '../../../test/workspace'
import { useSalpEditorWorkspace } from './useSalpEditorWorkspace'

it('does not republish a pending canonical document after activation clear', async () => {
  const documents = useIdeWorkspace()
  let finish!: (value: string) => void
  const publishOverlay = vi.fn()
  documents.provideServices(controller => {
    const { runWrite } = controller.captureOperation()
    return editorServices({
      publishOverlay: (...overlay) => runWrite(() => publishOverlay(...overlay))
    })
  })
  const props = { documents, ...workspaceDefaults() }
  const owner = createLifetime()
  owner.run(() => useSalpEditorWorkspace(props, workspaceActions()))
  try {
    documents.open({ path: 'same.json', content: '{}', preview: false })
    const resource = documents.getResource('same.json')!
    await resource.flush()
    const editing = resource.edit(
      () =>
        new Promise<string>(resolve => {
          finish = resolve
        })
    )
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const clearing = documents.disposeActivation()
    finish('{"late":true}')
    const [late] = await Promise.allSettled([editing, clearing])
    expect(late).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    expect(publishOverlay).not.toHaveBeenCalled()
    expect(documents.resources.documents()).toEqual([])

    documents.open({ path: 'fresh.json', content: '{}', preview: false })
    const fresh = documents.getResource('fresh.json')!
    await fresh.flush()
    await fresh.commit('{"current":true}', { allowInvalid: true })
    expect(
      publishOverlay.mock.calls.map(([path, source, dirty]) => [path, `${source}`, dirty])
    ).toEqual([['fresh.json', '{"current":true}', true]])
  } finally {
    finish?.('{}')
    owner.dispose()
    await documents.disposeActivation()
  }
})

it('closes the old path on the language server when a file moves', async () => {
  const documents = useIdeWorkspace()
  const dropFile = vi.fn()
  const props = {
    documents,
    ...workspaceDefaults(),
    lspClient: { dropFile } as never,
    toFileUri: (path: string) => `file:///${path}`
  }
  const owner = createLifetime()
  try {
    documents.open({ path: 'BP/scripts/util/a.ts', content: '', preview: false })
    owner.run(() => useSalpEditorWorkspace(props, workspaceActions()))
    flush()
    documents.remapPath('BP/scripts/util', 'BP/scripts/lib')
    flush()
    expect(documents.resources.documents().map(file => file.path)).toEqual(['BP/scripts/lib/a.ts'])
    expect(dropFile).toHaveBeenCalledExactlyOnceWith('file:///BP/scripts/util/a.ts')
  } finally {
    owner.dispose()
    await documents.disposeActivation()
  }
})

it.each([
  ['saveActive', true, false],
  ['saveAll', true, false],
  ['saveAll', false, true],
  ['saveAll', false, false]
] as const)(
  'on %s with format on save %s, formats a file rewritten by a studio (%s) without an undo step',
  async (command, formatOnSaveJson, rewritten) => {
    const documents = useIdeWorkspace()
    const saveText = vi.fn(async () => true)
    documents.provideServices(() =>
      editorServices({
        saveText: savesText(saveText),
        formatText: async (_path, source) => `${JSON.stringify(JSON.parse(source), null, '\t')}\n`
      })
    )
    const props = { documents, ...workspaceDefaults(), formatOnSaveJson }
    const owner = createLifetime()
    try {
      const commands = createEditorFiles(props)
      documents.open({ path: 'a.json', content: '{}', preview: false })
      const resource = documents.getResource('a.json')!
      await resource.flush()
      const transaction = resource.createTransaction()
      if (rewritten) transaction.rewrites.add(resource)
      await resource.commit('{"a":1}', { allowInvalid: true, transaction })
      flush()
      await commands[command]()
      expect(saveText).toHaveBeenCalledExactlyOnceWith(
        'a.json',
        formatOnSaveJson || rewritten ? '{\n\t"a": 1\n}\n' : '{"a":1}'
      )
      await resource.undo()
      expect(resource.snapshot().source).toBe('{}')
    } finally {
      owner.dispose()
      await documents.disposeActivation()
    }
  }
)

it('keeps unsaved documents when the workspace view is replaced', async () => {
  const documents = useIdeWorkspace()
  const saveText = vi.fn()
  documents.provideServices(() => editorServices({ saveText: savesText(saveText) }))
  const props = { documents, ...workspaceDefaults() }
  const owner = createLifetime()
  owner.run(() => useSalpEditorWorkspace(props, workspaceActions()))
  const { tab, active } = documents.open({ path: 'kept.txt', content: 'disk' })
  const session = documents.tabHost.acquire(tab)
  await active.commit('draft')
  owner.dispose()
  await new Promise(resolve => setTimeout(resolve, 0))
  try {
    expect(documents.tabHost.get(tab.id)).toBe(session)
    await createEditorFiles(props).saveAll()
    expect(saveText).toHaveBeenCalledExactlyOnceWith('kept.txt', 'draft')
  } finally {
    await documents.disposeActivation()
  }
})
