import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'

import { expect, it, vi } from 'vite-plus/test'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { captureProjectOperation } from '~/utils/projectOperation'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createIdeAgentWorkspace } from './ideAgentWorkspace'

it('captures unsaved canonical binary bytes for visual inspection instead of reading saved pixels', async () => {
  const scope = createLifetime()
  const documents = scope.run(createIdeDocuments)
  const readBytes = vi.fn(async () => new Uint8Array([1]))
  const opened = {
    id: 'visual',
    fs: { exists: async () => true, readBytes },
    session: {}
  } as unknown as OpenedProject
  const captureDraft = vi.fn(async () => new Uint8Array([7]))
  const flush = vi.fn(async () => {})
  vi.spyOn(documents.resources, 'forPath').mockReturnValue([
    {
      kind: 'binary',
      identity: 'canonical',
      sourcePaths: ['RP/x.png'],
      revision: { value: 3 },
      dirty: { value: true },
      flush,
      captureDraft
    } as never
  ])
  try {
    const workspace = createIdeAgentWorkspace({
      documents,
      captureOperation: () => captureProjectOperation(() => opened, documents),
      toolkits: { model: async () => ({ id: 'model' }) }
    } as unknown as Parameters<typeof createIdeAgentWorkspace>[0])
    const host = await workspace.visuals!('model')
    expect(await host!.readBytes!('RP/x.png')).toEqual(new Uint8Array([7]))
    expect(flush).toHaveBeenCalledOnce()
    expect(captureDraft).toHaveBeenCalledOnce()
    expect(readBytes).not.toHaveBeenCalled()
  } finally {
    vi.restoreAllMocks()
    await documents.dispose()
    scope.dispose()
  }
})

it('gives a file another revision as soon as it is edited', async () => {
  const scope = createLifetime()
  const documents = scope.run(createIdeDocuments)
  const opened = { id: 'visual', fs: {}, session: {} } as unknown as OpenedProject
  documents.open({ path: 'RP/x.json', content: '{}', preview: false })
  try {
    const workspace = createIdeAgentWorkspace({
      documents,
      captureOperation: () => captureProjectOperation(() => opened, documents),
      toolkits: { model: async () => ({ id: 'model' }) }
    } as unknown as Parameters<typeof createIdeAgentWorkspace>[0])
    const host = (await workspace.visuals!('model'))!
    await whenSettled()
    const before = host.revision!('RP/x.json')
    const document = documents.getResource('RP/x.json')!
    const { revision } = document.snapshot()
    const committed = document.commit('{"a":1}')
    while (document.snapshot().revision === revision) await Promise.resolve()
    expect(host.revision!('RP/x.json')).not.toBe(before)
    await committed
  } finally {
    await documents.dispose()
    scope.dispose()
  }
})
