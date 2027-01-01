import { createSignal, flush, getOwner, onCleanup } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '../../../app/runtime/owner'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import { createPaneOwner } from './studioPane'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'

function paneFixture() {
  const scope = createLifetime()
  const session = {} as EditorSession
  const publish = vi.fn()
  const pane = scope.run(() =>
    createPaneOwner(
      { isCurrent: () => true, session: () => session } as unknown as PaneAdapterInput,
      session,
      'pane',
      publish,
      getOwner()
    )
  )
  return { scope, session, publish, pane }
}

it('keeps a replacement presentation connected when an older lease releases', () => {
  const { scope, session, publish, pane } = paneFixture()
  const presentation: EditorPaneHandle = { persistTransientState: vi.fn() }
  const panels = {} as NonNullable<EditorSession['panels']>
  const old = pane.connect(presentation, panels)
  const replacement = pane.connect(presentation, panels)
  old()
  expect(session.panels).toBe(panels)
  expect(publish).toHaveBeenLastCalledWith(presentation)
  pane.persistTransientState()
  expect(presentation.persistTransientState).toHaveBeenCalledOnce()
  replacement()
  expect(session.panels).toBeUndefined()
  expect(publish).toHaveBeenLastCalledWith(null)
  scope.dispose()
})

it('retires connections and releases reactive inputs even when lifetime cleanup fails', () => {
  const { scope, publish, pane } = paneFixture()
  const [value, setValue] = createSignal(0)
  const read = vi.fn(() => {
    onCleanup(() => {
      if (!pane.active) throw new Error('cleanup failed')
    })
    return { value: value() }
  })
  const props = pane.props(read, Object.is)
  setValue(1)
  flush()
  expect(props()).toEqual({ value: 1 })
  expect(read).toHaveBeenCalledTimes(2)
  expect(() => pane.dispose()).toThrow('cleanup failed')
  expect(pane.current()).toBe(false)
  setValue(2)
  flush()
  pane.connect({})
  expect(read).toHaveBeenCalledTimes(2)
  expect(publish).not.toHaveBeenCalled()
  scope.dispose()
})

it('ignores an old presentation release after another owner takes over', () => {
  const scope = createLifetime()
  const session = {} as EditorSession
  const publish = vi.fn()
  const input = { isCurrent: () => true } as PaneAdapterInput
  const old = scope.run(() => createPaneOwner(input, session, 'pane', publish, getOwner()))
  const panels = {} as NonNullable<EditorSession['panels']>
  const release = old.connect({}, panels)
  old.dispose()
  expect(session.panels).toBeUndefined()
  const next = scope.run(() => createPaneOwner(input, session, 'pane', publish, getOwner()))
  const presentation: EditorPaneHandle = {}
  next.connect(presentation, panels)
  release()
  expect(publish).toHaveBeenLastCalledWith(presentation)
  expect(session.panels).toBe(panels)
  next.dispose()
  scope.dispose()
})

it('releases the previous layout when its replacement has none', () => {
  const { scope, session, publish, pane } = paneFixture()
  const release = pane.connect({}, {} as NonNullable<EditorSession['panels']>)
  const presentation: EditorPaneHandle = {}
  pane.connect(presentation)
  expect(session.panels).toBeUndefined()
  release()
  expect(publish).toHaveBeenLastCalledWith(presentation)
  pane.dispose()
  scope.dispose()
})
