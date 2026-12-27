import { getOwner, onCleanup } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '../../../app/runtime/owner'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import { createNativePaneOwner } from './nativePaneOwner'
import type { NativePaneAdapterInput } from './nativePaneInput'

function paneFixture() {
  const scope = createLifetime()
  const session = {} as EditorSession
  const publish = vi.fn()
  const pane = scope.run(() =>
    createNativePaneOwner(
      { isCurrent: () => true } as NativePaneAdapterInput,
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

it('retires connections and releases subscribers even when lifetime cleanup fails', () => {
  const { scope, publish, pane } = paneFixture()
  const listener = vi.fn()
  pane.subscribe(listener)
  pane.publish()
  expect(listener).toHaveBeenCalledOnce()
  pane.run(() =>
    onCleanup(() => {
      throw new Error('cleanup failed')
    })
  )
  expect(() => pane.dispose()).toThrow('cleanup failed')
  expect(pane.current()).toBe(false)
  pane.publish()
  pane.connect({})
  expect(listener).toHaveBeenCalledOnce()
  expect(publish).not.toHaveBeenCalled()
  scope.dispose()
})

it('ignores an old presentation release after another owner takes over', () => {
  const scope = createLifetime()
  const session = {} as EditorSession
  const publish = vi.fn()
  const input = { isCurrent: () => true } as NativePaneAdapterInput
  const old = scope.run(() => createNativePaneOwner(input, session, 'pane', publish, getOwner()))
  const panels = {} as NonNullable<EditorSession['panels']>
  const release = old.connect({}, panels)
  old.dispose()
  expect(session.panels).toBeUndefined()
  const next = scope.run(() => createNativePaneOwner(input, session, 'pane', publish, getOwner()))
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
