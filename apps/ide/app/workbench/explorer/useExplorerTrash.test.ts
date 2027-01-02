import { expect, it, vi } from 'vite-plus/test'
import { createHandleFileSystem } from '../../../../../packages/ide-runtime/src/handleFs'
import { directory, testRoot } from '../../../../../packages/ide-runtime/src/test/handleFsFixture'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { writeEntries } from '~/files/projectFiles'
import { captureProjectOperation } from '~/project/projectOperation'
import { trackLifetimes } from '../../../test/lifetimes'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { whenSettled } from '~/shared/settled'
import { useExplorerTrash } from './useExplorerTrash'

const lifetime = trackLifetimes()
const texture = 'RP/a.png'
const layers = 'art/layers/RP/a.png.layers'

async function deleted() {
  const fs = createHandleFileSystem(testRoot(directory()))
  await fs.writeText(texture, 'pixels')
  await fs.writeText(layers, 'layers')
  await fs.writeText('salp/animation-curves/RP/a.png', 'curves')
  const project = { fs } as OpenedProject
  const owner = lifetime()
  const documents = owner.run(createWorkspaceDocuments)
  const capture = () => captureProjectOperation(() => project, documents)!
  await writeEntries(capture(), documents, { kind: 'delete', path: texture }, async () => {})
  const applyMutation = vi.fn(async () => {})
  const trash = owner.run(() =>
    useExplorerTrash({
      host: { fs, openEditors: [], captureProjectOperation: capture, applyMutation },
      tree: { refreshDirectories: async () => {} },
      reveal: vi.fn(),
      beginPending: () => () => {}
    })
  )
  trash.setTrashOpen(true)
  await trash.refreshTrash()
  await whenSettled()
  const item = trash.trashEntries().find(entry => entry.path === texture)!
  return { fs, trash, item, applyMutation, documents }
}

it('restores a deleted texture and its studio data under the new name', async () => {
  const { fs, trash, item, applyMutation, documents } = await deleted()
  expect(trash.trashEntries()).toEqual([item])
  await trash.restoreTrash(item.id, 'Other pack/b.png')
  expect(await fs.readText('Other pack/b.png')).toBe('pixels')
  expect(await fs.readText('art/layers/Other pack/b.png.layers')).toBe('layers')
  expect(await fs.readText('salp/animation-curves/Other%20pack/b.png')).toBe('curves')
  expect(applyMutation).toHaveBeenCalledWith({
    kind: 'rescan',
    path: 'art/layers/Other pack/b.png.layers'
  })
  await documents.dispose()
})

it('shows a layer conflict after restoring the texture and curves', async () => {
  const { fs, trash, item, documents } = await deleted()
  await fs.writeText(layers, 'new')
  await trash.restoreTrash(item.id)
  await whenSettled()
  expect(trash.trashError()).toContain(layers)
  expect(trash.trashEntries().map(entry => entry.path)).toEqual([layers])
  expect(await fs.readText(texture)).toBe('pixels')
  expect(await fs.readText('salp/animation-curves/RP/a.png')).toBe('curves')
  expect(await fs.readText(layers)).toBe('new')
  await documents.dispose()
})

it('empties the retained companions together with their owner', async () => {
  const { fs, trash, documents } = await deleted()
  await trash.emptyTrash()
  expect(await fs.list('salp/.local/trash')).toEqual([])
  await documents.dispose()
})
