// @vitest-environment jsdom
import { workspaceDefaults } from '../../../test/editorWorkspace'
import { createLifetime } from '~/runtime/owner'
import { flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from './useIdeWorkspace'
import { useSalpEditorWorkspace } from './useSalpEditorWorkspace'

it('does not republish a pending canonical document after activation clear', async () => {
  const documents = useIdeWorkspace()
  let finish!: (value: unknown) => void
  let block = false
  const parseJsonc = vi.fn((text: string) =>
    block
      ? new Promise(resolve => {
          finish = resolve
        })
      : Promise.resolve(JSON.parse(text))
  )
  const publishOverlay = vi.fn()
  const props = {
    documents,
    ...workspaceDefaults(),
    parseJsonc,
    publishOverlay,
    projectResourceServices: { readText: vi.fn(async () => '{}') }
  }
  const owner = createLifetime()
  owner.run(() => useSalpEditorWorkspace(props, vi.fn()))
  try {
    documents.open({ path: 'same.json', content: '{}', preview: false })
    const resource = documents.getResource('same.json')!
    await resource.flush()
    block = true
    const editing = resource.commitSource('{"late":true}')
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const clearing = documents.clear()
    block = false
    finish({ late: true })
    const results = await Promise.allSettled([editing, clearing])
    expect(results[0]?.status).toBe('rejected')
    expect(publishOverlay).not.toHaveBeenCalled()
    expect(documents.files()).toEqual([])

    documents.open({ path: 'fresh.json', content: '{}', preview: false })
    const fresh = documents.getResource('fresh.json')!
    await fresh.flush()
    await fresh.commitSource('{"current":true}')
    expect(
      publishOverlay.mock.calls.map(([path, source, dirty]) => [path, `${source}`, dirty])
    ).toEqual([['fresh.json', '{"current":true}', true]])
  } finally {
    block = false
    finish?.({})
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
    toFileUri: (path: string) => `file:///${path}`,
    projectResourceServices: { readText: vi.fn(async () => '') }
  }
  const owner = createLifetime()
  try {
    documents.open({ path: 'BP/scripts/util/a.ts', content: '', preview: false })
    owner.run(() => useSalpEditorWorkspace(props, vi.fn()))
    flush()
    documents.remapPath('BP/scripts/util', 'BP/scripts/lib')
    flush()
    expect(documents.files().map(file => file.path)).toEqual(['BP/scripts/lib/a.ts'])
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
    const props = {
      documents,
      ...workspaceDefaults(),
      formatOnSaveJson,
      saveText,
      projectResourceServices: {
        readText: vi.fn(async () => '{}'),
        formatText: async (_path: string, source: string) =>
          `${JSON.stringify(JSON.parse(source), null, '\t')}\n`
      }
    }
    const owner = createLifetime()
    try {
      const workspace = owner.run(() => useSalpEditorWorkspace(props, vi.fn()))
      documents.open({ path: 'a.json', content: '{}', preview: false })
      const resource = documents.getResource('a.json')!
      await resource.flush()
      const transaction = resource.createTransaction()
      if (rewritten) transaction.rewrites.add(resource)
      await resource.commitSource('{"a":1}', { transaction })
      flush()
      await workspace.__exposed[command]()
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
