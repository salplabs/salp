import { createEffect, createMemo, createSignal } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled } from '../../../../app/runtime/settled'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type { DocumentStudioModel } from '../../../features/studio/documentStudio'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { documentStudioFixture } from './documentStudioFixture'
import { useDocumentStudioPane } from './useDocumentStudioPane'

it('captures a just-connected presentation when its owner disposes before publication', async () => {
  const f = await documentStudioFixture('particle', '{}', () => ({}))
  const model = f.model()
  const session = f.session()!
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

it('saves its view with its own props once the host shows another tab', async () => {
  const f = await documentStudioFixture('particle', '{}', () => ({}))
  const { commands, props, callbacks } = f.model()
  const saved: unknown[] = []
  commands.connect({ persistTransientState: () => void saved.push(props().path) }, undefined)
  f.selectSession({
    ...f.session()!,
    tab: { id: 'other', kind: 'particle', path: 'other.json' }
  } as unknown as EditorSession)
  await whenSettled()
  expect(saved).toEqual(['particle.json'])
  // Callbacks of the closed pane must not act on the tab that replaced it.
  expect(callbacks()).toBeUndefined()
  expect(f.model().props()).toMatchObject({ path: 'other.json' })
  f.dispose()
})

it('updates readonly without rebuilding or disconnecting the studio', async () => {
  const f = await documentStudioFixture('dialogue', '{}', () => ({ modelValue: '{}' }))
  try {
    const pane = f.adapter.pane()
    const handle = { focusEditor: vi.fn() }
    f.model().commands.connect(handle, undefined)
    f.setReadonly(true)
    await whenSettled()
    expect(f.adapter.pane()).toBe(pane)
    expect(f.adapter.handle()).toBe(handle)
    expect(f.model().props()).toMatchObject({ readonly: true })
  } finally {
    f.dispose()
  }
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
  const [props, setProps] = createSignal({
    path: 'a.json',
    actionState: { playing: true },
    particleActionGroups: [{ id: 'one' }]
  })
  const adapter = scope.run(() =>
    useDocumentStudioPane(
      {
        key: createMemo(() => 'view'),
        session: () => sessionValue,
        context: createMemo(() => ({
          session: sessionValue,
          tab: sessionValue.tab,
          readonly: false
        })),
        props,
        loading: () => false,
        error: () => null,
        retry() {},
        isCurrent: () => true,
        binding: {}
      } as unknown as PaneAdapterInput,
      ['probe'],
      'probe',
      {
        ignorePresentationKeys: ['actionState', 'particleActionGroups']
      }
    )
  )
  await whenSettled()
  const model = adapter.pane()?.model as DocumentStudioModel<{ path: string }>
  expect(model).toBeTruthy()
  const first = model.props()
  const notify = vi.fn()
  scope.run(() => createEffect(model.props, () => notify(), { defer: true }))
  await whenSettled()
  setProps({
    path: 'a.json',
    actionState: { playing: false },
    particleActionGroups: [{ id: 'two' }]
  })
  await whenSettled()
  expect(model.props()).toBe(first)
  expect(notify).not.toHaveBeenCalled()
  setProps({
    path: 'b.json',
    actionState: { playing: false },
    particleActionGroups: [{ id: 'two' }]
  })
  await whenSettled()
  expect(model.props()).not.toBe(first)
  expect(model.props().path).toBe('b.json')
  expect(notify).toHaveBeenCalled()
  scope.dispose()
})
