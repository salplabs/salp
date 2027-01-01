import { createProjectLifetime } from '~/utils/projectOperation'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { createLifetime } from '~/runtime/owner'
import { useSavedTabGroups } from '~/workbench/editor/useSavedTabGroups'
import { createSavedGroups } from './documents'

vi.mock('~/workbench/editor/useSavedTabGroups', async importOriginal => ({
  ...(await importOriginal<typeof import('~/workbench/editor/useSavedTabGroups')>()),
  useSavedTabGroups: vi.fn(() => ({}))
}))

it('retires captured bookmark writes before the next project publishes its tabs', async () => {
  const scope = createLifetime()
  const documents = scope.run(createIdeDocuments)
  const writeText = vi.fn()
  const first = {
    id: 'one',
    fs: { exists: async () => true, writeText }
  } as unknown as OpenedProject
  let current = first
  const workspace = {
    project: () => first,
    projectNow: () => current,
    subscribeProjectChange: () => () => {}
  }
  const lifetime = createProjectLifetime(workspace, documents)
  try {
    scope.run(() =>
      createSavedGroups({
        project: { workspace: workspace as never, documents, lifetime },
        syncMode: () => 'live',
        refreshGitStatus: vi.fn()
      })
    )
    const options = vi.mocked(useSavedTabGroups).mock.calls[0]![0]
    const before = options.ownerNow!()
    const io = options.io()!
    current = { ...first, id: 'two' }
    expect(options.ownerNow!()).not.toBe(before)
    await expect(io.write('old bookmark')).rejects.toThrow('stale')
    expect(writeText).not.toHaveBeenCalled()
  } finally {
    scope.dispose()
    await documents.dispose()
  }
})
