import { createLifetime } from '~/runtime/owner'
import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'

import { useIdeWorkspace } from './useIdeWorkspace'
import { useWorkbenchEditorActivation } from './useWorkbenchEditorActivation'

it('suspends departure immediately and blocks presentation reconciliation until canonical admission', async () => {
  const documents = useIdeWorkspace()
  const owner = createLifetime()
  const synchronize = vi.fn(),
    suspend = vi.fn()
  const projectListeners = new Set<
    (previous: OpenedProject | null, next: OpenedProject | null) => void
  >()
  const refresh = owner.run(() =>
    useWorkbenchEditorActivation({
      documents: () => documents,
      synchronize,
      suspend,
      subscribeProjectChange(listener) {
        projectListeners.add(listener)
        return () => {
          projectListeners.delete(listener)
        }
      }
    })
  )!
  const project = { id: 'project' } as OpenedProject
  for (const listener of projectListeners) listener(project, null)
  expect(suspend).toHaveBeenCalledOnce()
  refresh()
  expect(synchronize).not.toHaveBeenCalled()
  for (const listener of projectListeners) listener(null, project)
  expect(synchronize).toHaveBeenCalledOnce()

  const clearing = documents.clear()
  expect(synchronize).toHaveBeenCalledTimes(2)
  await clearing
  owner.dispose()
  expect(projectListeners.size).toBe(0)
  await documents.clear()
  expect(synchronize).toHaveBeenCalledTimes(2)
})
