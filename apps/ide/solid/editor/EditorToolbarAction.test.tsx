import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { IdeAction, IdeActionGroup } from '../../app/utils/actions'
import { createEditorChrome } from '../runtime/editor/chrome'
import { EditorToolbarAction } from './EditorToolbarAction'
import type { EditorGroupServices, EditorToolbarEntry } from './contracts'
import { editorMenuItems } from './menuItems'

const context = () => ({ hasProject: true, dirtyCount: 0 })

describe('editor action presentation contract', () => {
  it('separates ordinary visual emphasis from toggles and invokes each canonical action once', async () => {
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
    const chrome = createEditorChrome(context)
    const project = () => chrome.toolbar([{ id: 'tools', actions }])[0]!.entries
    const first = project()
    const [entry, setEntry] = createSignal<EditorToolbarEntry>(first[1]!)
    const runAction = vi.fn((id: string) => {
      void chrome.runAction(id)
    })
    const services = { runAction } as unknown as EditorGroupServices
    const view = render(() => (
      <>
        <EditorToolbarAction entry={first[0]!} services={services} />
        <EditorToolbarAction entry={entry()} services={services} />
      </>
    ))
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
      expect(runAction).toHaveBeenCalledTimes(2)
      setEntry(project()[1]!)
      flush()
      expect(view.getByRole('button', { name: 'Pixel grid', pressed: true })).toBe(grid)
      expect(grid.hasAttribute('title')).toBe(false)
      expect(grid.getAttribute('data-tone')).toBe('primary')
      expect(grid.getAttribute('data-active-appearance')).toBe('primary')
      disabled = true
      await chrome.runAction('grid')
      expect(toggleRun).toHaveBeenCalledOnce()
      setEntry(project()[1]!)
      flush()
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

  it('preserves structural entries, diagnostic badges and semantic tones through the real bridge', () => {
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
    const chrome = createEditorChrome(context)
    const project = () => chrome.toolbar(groups)[0]!.entries
    const entries = project()
    expect(entries.map(entry => entry.type)).toEqual(['action', 'divider', 'search'])
    expect(entries[0]).toMatchObject({ badge: '3', badgeTone: 'warning', expanded: true })
    const items = editorMenuItems(entries[0]!.menu!)[0]!
    expect(items[0]).toMatchObject({ badge: '2', badgeTone: 'warning', tone: 'warning' })
    expect(items[1]).toMatchObject({ checked: true })
    expect(items[2]).toMatchObject({ badge: '5', badgeTone: 'danger' })
    const [entry, setEntry] = createSignal(entries[0]!)
    const view = render(() => <EditorToolbarAction entry={entry()} services={undefined} />)
    flush()
    const badge = () =>
      view.getByRole('button', { name: 'Problems' }).querySelector('[data-action-badge]')
    expect(badge()?.textContent).toBe('3')
    expect(badge()?.className).toContain('warning')
    severity = 'error'
    count = '0'
    setEntry(project()[0]!)
    flush()
    expect(badge()?.textContent).toBe('0')
    expect(badge()?.className).toContain('danger')
    count = 0
    setEntry(project()[0]!)
    flush()
    expect(badge()).toBeNull()
    view.unmount()
  })

  it.each(['action', 'toggle', 'menu'] as const)(
    'omits redundant hints for labeled %s controls and retains shortcut hints',
    kind => {
      vi.useFakeTimers()
      const entry: EditorToolbarEntry = {
        id: 'local',
        type: 'action',
        title: 'Local action',
        icon: 'grid-3x3',
        expanded: true,
        ...(kind === 'toggle' ? { control: 'toggle', pressed: false } : {}),
        ...(kind === 'menu'
          ? { menu: [[{ id: 'child', label: 'Child action', disabled: false, shortcuts: [] }]] }
          : {})
      }
      const [current, setCurrent] = createSignal(entry)
      const view = render(() => <EditorToolbarAction entry={current()} services={undefined} />)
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
        setCurrent({ ...entry, shortcuts: ['G'] })
        flush()
        fireEvent.pointerOver(button, { pointerType: 'mouse' })
        vi.advanceTimersByTime(401)
        flush()
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Local action')
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('G')
        fireEvent.pointerOver(document.body, { pointerType: 'mouse', clientX: 900 })
        vi.advanceTimersByTime(101)
        flush()
        setCurrent({ ...entry, expanded: false })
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
