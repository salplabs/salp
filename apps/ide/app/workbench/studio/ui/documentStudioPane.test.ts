import { createEffect, createSignal } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { whenSettled } from '~/shared/settled'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import type { DocumentStudioModel } from './documentStudio'
import { showSession } from '~/workbench/editor/pane.fixture'
import { documentStudioFixture } from './documentStudioFixture'
import { documentStudioPane } from './documentStudioPane'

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
  commands.connect(
    {
      persistTransientState: () => {
        const current = props()
        if ('path' in current) saved.push(current.path)
      }
    },
    undefined
  )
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

it('stays the same when only its quiet props change', async () => {
  const viewState = {}
  const sessionValue = {
    tab: { id: 'view', kind: 'probe', path: 'a.json' },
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
  const shown = showSession(
    {
      createPane: pane => documentStudioPane(pane, props, ['actionState', 'particleActionGroups'])
    },
    sessionValue
  )
  await whenSettled()
  const model = shown.model<DocumentStudioModel<{ path: string }>>()
  expect(model).toBeTruthy()
  const first = model.props()
  const notify = vi.fn()
  shown.run(() => createEffect(model.props, () => notify(), { defer: true }))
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
  shown.dispose()
})
