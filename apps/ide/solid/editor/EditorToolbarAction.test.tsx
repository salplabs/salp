import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { IdeAction, IdeActionGroup } from '../../app/utils/actions'
import { testEditorGroup } from '../../test/editorGroup'
import { EditorToolbar } from './EditorToolbar'
import { EditorToolbarAction } from './EditorToolbarAction'

const context = { hasProject: true, dirtyCount: 0, editorFocused: true }
/** The action bar; `refresh` stands for a change to what the groups read. */
function toolbar(groups: IdeActionGroup[]) {
  const [shown, setShown] = createSignal(groups)
  const view = render(() => (
    <EditorToolbar
      group={testEditorGroup(() => ({ id: 'main', toolbar: shown(), actionContext: context }))}
    />
  ))
  flush()
  const refresh = () => {
    setShown(groups => [...groups])
    flush()
  }
  return { view, refresh }
}

describe('editor action presentation contract', () => {
  it('separates ordinary visual emphasis from toggles and invokes each canonical action once', () => {
    const capture = OBSERVE!.diagnostics.capture()
    let pressed = false
    let disabled = false
    const ordinaryRun = vi.fn()
    const toggleRun = vi.fn(() => {
      pressed = !pressed
    })
    const actions: IdeAction[] = [
      { id: 'undo', title: 'Undo', active: true, run: ordinaryRun },
      {
        id: 'grid',
        title: 'Pixel grid',
        icon: 'grid-3x3',
        control: 'toggle',
        pressed: () => pressed,
        disabled: () => disabled,
        run: toggleRun
      }
    ]
    const { view, refresh } = toolbar([{ id: 'tools', actions }])
    try {
      flush()
      const undo = view.getByRole('button', { name: 'Undo' })
      const grid = view.getByRole('button', { name: 'Pixel grid', pressed: false })
      expect(undo.hasAttribute('aria-pressed')).toBe(false)
      expect(undo.hasAttribute('data-active')).toBe(true)
      fireEvent.click(undo)
      expect(ordinaryRun).toHaveBeenCalledOnce()
      fireEvent.click(grid)
      expect(toggleRun).toHaveBeenCalledOnce()
      refresh()
      expect(view.getByRole('button', { name: 'Pixel grid', pressed: true })).toBe(grid)
      expect(grid.hasAttribute('title')).toBe(false)
      expect(grid.getAttribute('data-tone')).toBe('primary')
      expect(grid.getAttribute('data-active-appearance')).toBe('primary')
      disabled = true
      // It is checked again when it is used, also before the bar shows it.
      fireEvent.click(grid)
      expect(toggleRun).toHaveBeenCalledOnce()
      refresh()
      fireEvent.click(grid)
      expect(toggleRun).toHaveBeenCalledOnce()
      expect(
        capture.events.filter(event =>
          /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
        )
      ).toEqual([])
    } finally {
      view.unmount()
      capture.stop()
    }
  })

  it('preserves structural entries, diagnostic badges and semantic tones', async () => {
    let severity: 'warning' | 'error' = 'warning'
    let count: string | number = 3
    const groups: IdeActionGroup[] = [
      {
        id: 'tools',
        displayMode: 'expanded',
        actions: [],
        entries: [
          {
            id: 'problems',
            title: 'Problems',
            icon: 'triangle-alert',
            color: 'neutral',
            badge: () => count,
            badgeColor: () => severity,
            submenu: [
              {
                id: 'findings',
                actions: [
                  {
                    id: 'warning',
                    title: 'Warnings',
                    badge: 2,
                    badgeColor: 'warning',
                    color: 'warning',
                    run: vi.fn()
                  },
                  {
                    id: 'filter',
                    title: 'Show warnings',
                    control: 'toggle',
                    pressed: true,
                    run: vi.fn()
                  },
                  {
                    id: 'nested',
                    title: 'Nested diagnostics',
                    badge: 5,
                    badgeColor: 'error',
                    submenu: [
                      { id: 'more', actions: [{ id: 'entry', title: 'One finding', run: vi.fn() }] }
                    ]
                  }
                ]
              }
            ]
          },
          { type: 'divider' },
          { type: 'search', id: 'find', label: 'Find settings', value: '', onInput: vi.fn() }
        ]
      }
    ]
    const { view, refresh } = toolbar(groups)
    expect(view.getByRole('textbox', { name: 'Find settings' })).toBeDefined()
    expect(view.getByRole('separator')).toBeDefined()
    fireEvent.click(view.getByRole('button', { name: 'Problems' }))
    flush()
    const item = await screen.findByRole('menuitem', { name: /Warnings/ })
    expect(item.textContent).toContain('2')
    expect(screen.getByRole('menuitemcheckbox', { name: 'Show warnings' }).ariaChecked).toBe('true')
    fireEvent.keyDown(item, { key: 'Escape' })
    flush()
    const badge = () =>
      view.getByRole('button', { name: 'Problems' }).querySelector('[data-action-badge]')
    expect(badge()?.textContent).toBe('3')
    expect(badge()?.className).toContain('warning')
    severity = 'error'
    count = '0'
    refresh()
    expect(badge()?.textContent).toBe('0')
    expect(badge()?.className).toContain('danger')
    count = 0
    refresh()
    expect(badge()).toBeNull()
    view.unmount()
  })

  it('keeps its search field while the query changes', () => {
    const onInput = vi.fn()
    const query = { value: '' }
    const { view, refresh } = toolbar([
      {
        id: 'form',
        actions: [],
        entries: [
          { type: 'search', id: 'find', label: 'Find', value: () => query.value, onInput },
          { id: 'save', title: 'Save', run: vi.fn() }
        ]
      }
    ])
    const field = view.getByRole<HTMLInputElement>('textbox', { name: 'Find' })
    const save = view.getByRole('button', { name: 'Save' })
    fireEvent.input(field, { target: { value: 'pig' } })
    expect(onInput).toHaveBeenCalledExactlyOnceWith('pig')
    query.value = 'pig'
    refresh()
    expect(view.getByRole('textbox', { name: 'Find' })).toBe(field)
    expect(field.value).toBe('pig')
    expect(view.getByRole('button', { name: 'Save' })).toBe(save)
  })

  it.each(['action', 'toggle', 'menu'] as const)(
    'omits redundant hints for labeled %s controls and retains shortcut hints',
    kind => {
      vi.useFakeTimers()
      const action = {
        id: 'local',
        title: 'Local action',
        icon: 'grid-3x3',
        run: vi.fn(),
        ...(kind === 'toggle' ? { control: 'toggle', pressed: false } : {}),
        ...(kind === 'menu'
          ? {
              submenu: [
                { id: 'more', actions: [{ id: 'child', title: 'Child action', run: vi.fn() }] }
              ]
            }
          : {})
      } as IdeAction
      const [current, setCurrent] = createSignal(action)
      const [expanded, setExpanded] = createSignal(true)
      const view = render(() => (
        <EditorToolbarAction action={current()} expanded={expanded()} context={context} />
      ))
      try {
        flush()
        const button = view.getByRole('button', { name: 'Local action' })
        fireEvent.pointerOver(button, { pointerType: 'mouse' })
        vi.advanceTimersByTime(401)
        flush()
        expect(view.queryByRole('tooltip')).toBeNull()
        expect(button.textContent).toContain('Local action')
        expect(button.hasAttribute('title')).toBe(false)
        fireEvent.pointerOver(document.body, { pointerType: 'mouse', clientX: 900 })
        setCurrent({ ...action, defaultKeybind: { key: 'g' } })
        flush()
        fireEvent.pointerOver(button, { pointerType: 'mouse' })
        vi.advanceTimersByTime(401)
        flush()
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Local action')
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('G')
        fireEvent.pointerOver(document.body, { pointerType: 'mouse', clientX: 900 })
        vi.advanceTimersByTime(101)
        flush()
        setExpanded(false)
        flush()
        fireEvent.pointerOver(button, { pointerType: 'mouse' })
        vi.advanceTimersByTime(401)
        flush()
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Local action')
      } finally {
        view.unmount()
        vi.useRealTimers()
      }
    }
  )
})
