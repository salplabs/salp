import { createProjectLifetime } from '~/project/projectOperation'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../test/workspace'
import { createCreation } from './creation'
import { trackLifetimes } from '../../test/lifetimes'

const createLifetime = trackLifetimes()

const createStructure = vi.hoisted(() => vi.fn(async (..._input: unknown[]) => 'house.mcstructure'))
vi.mock('~/workbench/creation/voxelCreation', () => ({ createStructure }))

it('creates a structure in the pack that was open when the user submitted', async () => {
  let behaviorPack = 'submitted'
  const project = { id: 'test', name: 'Test', fs: {} } as OpenedProject
  const openWith = vi.fn()
  const workspace = createTestProjectWorkspace(project)
  const documents = createWorkspaceDocuments()
  const { structure } = createLifetime().run(() =>
    createCreation({
      project: { workspace, documents, lifetime: createProjectLifetime(workspace, documents) },
      config: { packRoots: () => ({ behaviorPack }), projectNamespace: () => null },
      fileOpeners: { openWith },
      toast: { add: vi.fn() },
      refreshExplorer: vi.fn()
    } as never)
  )
  structure.show('structures', 'house')
  const input = { name: 'house' }
  const pending = structure.create(input as never)
  behaviorPack = 'other'
  await pending
  expect(createStructure.mock.calls[0]!.slice(1)).toEqual([input, 'submitted'])
  expect(openWith).toHaveBeenCalledWith('structure-edit', 'house.mcstructure', { preview: false })
})
