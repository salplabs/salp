import { createLifetime } from '~/runtime/owner'

import { expect, it, vi } from 'vite-plus/test'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { captureProjectOperation } from '~/utils/projectOperation'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { installIdeComposition } from '~/workbench/editor/ideComposition'
import { createIdeComposition } from '../../../solid/features/ideFeatures'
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
  installIdeComposition(() =>
    createIdeComposition([{ id: 'model-agent', agentToolkits: [{ id: 'model' } as never] }])
  )
  try {
    const workspace = createIdeAgentWorkspace({
      documents,
      captureOperation: () => captureProjectOperation(() => opened, documents)
    } as Parameters<typeof createIdeAgentWorkspace>[0])
    const host = await workspace.visuals!('model')
    expect(await host!.readBytes!('RP/x.png')).toEqual(new Uint8Array([7]))
    expect(flush).toHaveBeenCalledOnce()
    expect(captureDraft).toHaveBeenCalledOnce()
    expect(readBytes).not.toHaveBeenCalled()
  } finally {
    vi.restoreAllMocks()
    installIdeComposition(createIdeComposition)
    await documents.dispose()
    scope.dispose()
  }
})
