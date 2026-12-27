import { createMemo, createSignal } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled } from '../../../../app/runtime/settled'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import { canonicalFeatureFixture } from './canonicalFeatureFixture'
import { useCanonicalFeaturePane } from './useCanonicalFeaturePane'

it('captures a just-connected presentation when its owner disposes before publication', async () => {
  const f = await canonicalFeatureFixture('particle', '{}', () => ({}))
  const model = f.model()
  const session = f.session[0]()!
  const persist = vi.fn(() =>
    model.commands.updateViewState(draft => {
      draft.inspector = 'variables'
    })
  )
  model.commands.connect({ persistTransientState: persist }, undefined)
  f.dispose()
  expect(persist).toHaveBeenCalledOnce()
  expect(session.snapshotViewState!()).toEqual({ inspector: 'variables' })
  model.commands.updateViewState(draft => {
    draft.inspector = 'late'
  })
  expect(session.snapshotViewState!()).toEqual({ inspector: 'variables' })
})

it('keeps presentation identity when only contribution-ignored chrome props change', async () => {
  const scope = createLifetime()
  const viewState = {}
  const sessionValue = {
    tab: { id: 'view', kind: 'probe' },
    resources: [],
    viewState,
    snapshotViewState: () => viewState,
    updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState)
  } as unknown as EditorSession
  const props = createSignal({
    path: 'a.json',
    actionState: { playing: true },
    particleActionGroups: [{ id: 'one' }]
  })
  const adapter = scope.run(() =>
    useCanonicalFeaturePane(
      {
        key: createMemo(() => 'view'),
        session: () => sessionValue,
        context: createMemo(() => ({
          session: sessionValue,
          tab: sessionValue.tab,
          readonly: false
        })),
        props: props[0],
        loading: () => false,
        error: () => null,
        retry() {},
        isCurrent: () => true,
        binding: {}
      } as unknown as NativePaneAdapterInput,
      ['probe'],
      'probe',
      {
        ignorePresentationKeys: ['actionState', 'particleActionGroups']
      }
    )
  )
  await whenSettled()
  const model = adapter.pane()?.model
  expect(model).toBeTruthy()
  const first = model!.getSnapshot()
  const notify = vi.fn()
  model!.subscribe(notify)
  props[1]({
    path: 'a.json',
    actionState: { playing: false },
    particleActionGroups: [{ id: 'two' }]
  })
  await whenSettled()
  expect(model!.getSnapshot()).toBe(first)
  expect(notify).not.toHaveBeenCalled()
  props[1]({
    path: 'b.json',
    actionState: { playing: false },
    particleActionGroups: [{ id: 'two' }]
  })
  await whenSettled()
  expect(model!.getSnapshot()).not.toBe(first)
  expect(model!.getSnapshot().props.path).toBe('b.json')
  expect(notify).toHaveBeenCalled()
  scope.dispose()
})
