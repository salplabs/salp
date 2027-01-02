// @vitest-environment jsdom
import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { createSignal, flush, setContext } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui/view-shown'
import { invokeAction } from '~/shell/actions/actions'

import { describe, expect, it, vi } from 'vitest'
import { createEditorPanelActionGroup, type EditorPanelDescriptor } from './editorPanels'
import {
  createEditorPanelLayoutState,
  type EditorPanelLayoutState
} from '@salplabs/ui/editor-panel-model'
import { createEditorPanelLayout } from './createEditorPanelLayout'

const panels: EditorPanelDescriptor[] = [
  {
    id: 'preview',
    label: 'Preview',
    placement: 'center',
    minSize: 0,
    maxSize: 0,
    defaultSize: 0,
    action: false
  },
  {
    id: 'animate',
    label: 'Animate',
    placement: 'right',
    minSize: 100,
    maxSize: 400,
    defaultSize: 200,
    exclusiveGroup: 'side',
    defaultOpen: false
  },
  {
    id: 'texture',
    label: 'Texture',
    placement: 'right',
    minSize: 100,
    maxSize: 400,
    defaultSize: 200,
    exclusiveGroup: 'side'
  },
  {
    id: 'timeline',
    label: 'Timeline',
    placement: 'bottom',
    minSize: 100,
    maxSize: 400,
    defaultSize: 200,
    parentId: 'animate',
    defaultOpen: false
  }
]

describe('editor panel controller', () => {
  it('rejects invalid graphs and dimensions before creating layout state', () => {
    expect(() => createEditorPanelLayoutState([...panels, panels[0]!])).toThrow(/Duplicate/)
    expect(() => createEditorPanelLayoutState([{ ...panels[0]!, parentId: 'missing' }])).toThrow(
      /Unknown/
    )
    expect(() => createEditorPanelLayoutState([{ ...panels[0]!, parentId: 'preview' }])).toThrow(
      /cycle/
    )
    expect(() => createEditorPanelLayoutState([{ ...panels[1]!, defaultSize: NaN }])).toThrow(
      /constraints/
    )
    expect(() => createEditorPanelLayoutState([{ ...panels[1]!, minSize: 500 }])).toThrow(
      /constraints/
    )
  })

  it('enforces transitive parent visibility independently of declaration order', () => {
    const child = { ...panels[3]!, id: 'grandchild', parentId: 'timeline' }
    const state = createEditorPanelLayoutState([child, ...panels], {
      open: { animate: false, timeline: true, grandchild: true }
    })
    expect(state.open.grandchild).toBe(false)
    expect(state.open.timeline).toBe(false)
  })

  it('runs effects once per visibility transition through every command', () => {
    const scope = createLifetime()
    const transitions = vi.fn()
    const persisted = vi.fn()
    const layout = scope.run(() =>
      createEditorPanelLayout(() => panels, {
        onTransition: transitions,
        onChange: persisted
      })
    )!
    layout.activate('timeline')
    expect(layout.snapshot().open).toMatchObject({ animate: true, texture: false, timeline: true })
    expect(layout.snapshot().activeMobileTab).toBe('timeline')
    expect(
      transitions.mock.calls.map(([transition]) => [transition.id, transition.visible])
    ).toEqual([
      ['animate', true],
      ['texture', false],
      ['timeline', true]
    ])
    transitions.mockClear()
    layout.open('timeline')
    expect(transitions).not.toHaveBeenCalled()
    layout.setOpen('animate', false)
    expect(transitions.mock.calls.map(([transition]) => transition.id)).toEqual([
      'animate',
      'timeline'
    ])
    expect(persisted).toHaveBeenCalledTimes(2)
    scope.dispose()
  })

  it('keeps an empty panel closed until it has content, unless the reader chose first', () => {
    const scope = createLifetime()
    const [empty, setEmpty] = createSignal(true)
    const list = () =>
      panels.map(panel => (panel.id === 'texture' ? { ...panel, empty: empty() } : panel))
    const layout = scope.run(() => createEditorPanelLayout(list))!
    expect(layout.snapshot().open.texture).toBe(false)
    setEmpty(false)
    flush()
    expect(layout.snapshot().open.texture).toBe(true)

    const [later, setLater] = createSignal(true)
    const chosen = scope.run(() =>
      createEditorPanelLayout(() =>
        panels.map(panel => (panel.id === 'texture' ? { ...panel, empty: later() } : panel))
      )
    )!
    chosen.setOpen('texture', false)
    setLater(false)
    flush()
    expect(chosen.snapshot().open.texture).toBe(false)
    scope.dispose()
  })

  it('ignores a resize completion retained after the panel owner closes', () => {
    const scope = createLifetime()
    const completed = vi.fn()
    const layout = scope.run(() =>
      createEditorPanelLayout(() => panels, { onResizeEnd: completed })
    )
    layout.notifyResizeEnd()
    expect(completed).toHaveBeenCalledOnce()
    scope.dispose()
    layout.notifyResizeEnd()
    expect(completed).toHaveBeenCalledOnce()
  })

  it('retains dynamic panel dimensions and chooses a valid mobile fallback', async () => {
    const scope = createLifetime()
    const [definitions, setDefinitions] = createSignal(panels)
    const layout = scope.run(() => createEditorPanelLayout(definitions))!
    layout.activate('timeline')
    const command = createEditorPanelActionGroup(panels, null, { controller: layout }).actions.find(
      action => action.id === 'editor.panel.timeline'
    )!
    layout.setSize('timeline', 350)
    setDefinitions(() => panels.filter(panel => panel.id !== 'timeline'))
    await whenSettled()
    expect(layout.snapshot().activeMobileTab).toBe('preview')
    expect(layout.isVisible('timeline')).toBe(false)
    expect(await invokeAction(command, { hasProject: true, dirtyCount: 0 })).toBe(false)
    setDefinitions(() => panels)
    await whenSettled()
    expect(layout.snapshot().sizes.timeline).toBe(350)
    expect(layout.snapshot().open.timeline).toBe(true)
    scope.dispose()
  })

  it('restores saved dimensions when a lazily discovered panel becomes available', async () => {
    const scope = createLifetime()
    const [definitions, setDefinitions] = createSignal(
      panels.filter(panel => panel.id !== 'timeline')
    )
    const layout = scope.run(() =>
      createEditorPanelLayout(definitions, {
        restore: () => ({
          sizes: { timeline: 375 },
          open: { timeline: true, animate: true, texture: false }
        })
      })
    )!
    setDefinitions(() => panels)
    await whenSettled()
    expect(layout.snapshot().sizes.timeline).toBe(375)
    expect(layout.isVisible('timeline')).toBe(true)
    scope.dispose()
  })

  it('shows the chosen panel on a phone once it is there, unless another was chosen', async () => {
    const without = panels.filter(panel => panel.id !== 'timeline')
    for (const [chosen, expected] of [
      [null, 'timeline'],
      ['preview', 'preview']
    ] as const) {
      const scope = createLifetime()
      const [definitions, setDefinitions] = createSignal(without)
      let saved: Partial<EditorPanelLayoutState> | null = { activeMobileTab: 'timeline' }
      const memory = { load: () => saved, save: (state: EditorPanelLayoutState) => (saved = state) }
      const layout = scope.run(() => createEditorPanelLayout(definitions, { memory }))!
      expect(layout.snapshot().activeMobileTab).toBe('preview')
      if (chosen) layout.activate(chosen)
      setDefinitions(() => panels)
      await whenSettled()
      expect(layout.snapshot().activeMobileTab).toBe(expected)
      scope.dispose()
    }
  })

  it('remembers an explicit choice of the fallback before a lazy panel returns', () => {
    const scope = createLifetime()
    const without = panels.filter(panel => panel.id !== 'timeline')
    let saved: Partial<EditorPanelLayoutState> = { activeMobileTab: 'timeline' }
    const memory = { load: () => saved, save: (state: EditorPanelLayoutState) => (saved = state) }
    const layout = scope.run(() => createEditorPanelLayout(() => without, { memory }))
    expect(layout.snapshot().activeMobileTab).toBe('preview')
    layout.activate('preview')
    scope.dispose()
    const reopened = createEditorPanelLayout(() => panels, { memory })
    expect(reopened.snapshot().activeMobileTab).toBe('preview')
  })

  it('isolates layout state across editors', () => {
    const scope = createLifetime()
    const [first, second] = scope.run(() => [
      createEditorPanelLayout(() => panels),
      createEditorPanelLayout(() => panels)
    ])!
    first.setSize('texture', 900)
    expect(first.snapshot().sizes.texture).toBe(400)
    expect(second.snapshot().sizes.texture).toBe(200)
    scope.dispose()
  })
})

it('waits to apply dynamic panel changes until the studio is shown again', () => {
  const scope = createLifetime()
  const [shown, show] = createSignal(true)
  const [list, setList] = createSignal(panels)
  const changed = vi.fn()
  try {
    const layout = scope.run(() => {
      setContext(ViewShown, shown)
      return createEditorPanelLayout(list, { onChange: changed })
    })
    flush()
    show(false)
    flush()
    setList(panels.slice(0, 2))
    flush()
    setList(panels.slice(0, 1))
    flush()
    expect(changed).not.toHaveBeenCalled()
    expect(layout.hasPanel('texture')).toBe(false)
    show(true)
    flush()
    expect(changed).toHaveBeenCalledOnce()
    expect(Object.keys(layout.snapshot().open)).toEqual(['preview'])
  } finally {
    scope.dispose()
  }
})
