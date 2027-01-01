// @vitest-environment jsdom
import { createEffect, createMemo, createRoot, createSignal, setContext } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui/view-shown'
import { expect, it } from 'vitest'
import { whenSettled } from '~/shared/settled'
import { provideProjectEditors } from '../../../test/projectEditors'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'

it('tells a hidden preview about a new index only when it shows again', async () => {
  const [indexRevision, setIndexRevision] = createSignal(0)
  const [shown, show] = createSignal(true)
  const revisions: number[] = []
  const { context, dispose } = createRoot(dispose => {
    const workspace = createTestProjectWorkspace<unknown>({ id: 'test', session: {}, fs: {} })
    const editors = provideProjectEditors({
      workspace,
      languageService: { indexReady: () => true, indexRevision }
    })
    const context = editors.contexts().model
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
