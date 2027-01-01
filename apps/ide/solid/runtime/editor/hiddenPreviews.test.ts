import { createEffect, createMemo, createRoot, createSignal, setContext } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui/view-shown'
import { expect, it } from 'vitest'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import { useProjectFiles } from '~/composables/useProjectFiles'
import { whenSettled } from '~/runtime/settled'
import { createProjectLifetime } from '~/utils/projectOperation'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'

it('tells a hidden preview about a new index only when it shows again', async () => {
  const [indexRevision, setIndexRevision] = createSignal(0)
  const [shown, show] = createSignal(true)
  const revisions: number[] = []
  const { context, dispose } = createRoot(dispose => {
    const workspace = createTestProjectWorkspace({ id: 'test', session: {}, fs: {} }) as never
    const documents = createIdeDocuments()
    const lifetime = createProjectLifetime(workspace, documents)
    const project = { workspace, documents, lifetime }
    const languageService = {
      connection: () => null,
      indexReady: () => true,
      indexRevision
    } as never
    const files = useProjectFiles({ project, languageService, scheduleWatchBuild: () => {} })
    const services = useIdePreviewServices({ ...project, languageService, files })
    const context = services.modelPreviewContext()!
    setContext(ViewShown, shown)
    const revision = createMemo(() => context.revision!())
    createEffect(revision, revision => void revisions.push(revision))
    return { context, dispose }
  })
  await whenSettled()
  const before = revisions[0]!
  show(false)
  for (const revision of [1, 2]) {
    setIndexRevision(revision)
    await whenSettled()
  }
  expect(revisions).toEqual([before])
  // What a command asks for is never old.
  expect(context.revision!()).toBe(before + 2)
  show(true)
  await whenSettled()
  expect(revisions).toEqual([before, before + 2])
  dispose()
})
