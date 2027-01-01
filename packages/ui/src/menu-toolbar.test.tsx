import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { MenuToolbar } from './menu-toolbar'

const groups = [
  [
    { id: 'close', label: 'Close', iconName: 'x' },
    { id: 'close-all', label: 'Close All', iconName: 'list-x' }
  ],
  [
    { id: 'split', label: 'Split Right', iconName: 'panel-right' },
    { id: 'reveal', label: 'Reveal in Project Explorer', iconName: 'folder-search' }
  ]
]

describe('MenuToolbar', () => {
  // A browser reports a newly observed size in the next frame.
  beforeEach(() =>
    vi.stubGlobal(
      'ResizeObserver',
      class {
        #frame = 0
        #report: () => void
        constructor(report: () => void) {
          this.#report = report
        }
        observe() {
          this.#frame = requestAnimationFrame(this.#report)
        }
        disconnect() {
          cancelAnimationFrame(this.#frame)
        }
      }
    )
  )
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows every action as a one-click icon when they fit', () => {
    const selected = vi.fn()
    render(() => <MenuToolbar ariaLabel="Tab actions" groups={groups} onSelect={selected} />)
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Reveal in Project Explorer' }))
    expect(selected).toHaveBeenCalledWith('reveal')
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull()
  })

  it('is one tab stop whose arrow keys move between its actions', async () => {
    render(() => <MenuToolbar ariaLabel="Tab actions" groups={groups} />)
    await settled()
    const close = screen.getByRole('button', { name: 'Close' })
    const closeAll = screen.getByRole('button', { name: 'Close All' })
    expect(close.tabIndex).toBe(0)
    expect(closeAll.tabIndex).toBe(-1)
    close.focus()
    fireEvent.keyDown(close, { key: 'ArrowRight' })
    await settled()
    expect(document.activeElement).toBe(closeAll)
  })

  it('toggles a checked command and reports selection from its visible button', () => {
    const [bold, setBold] = createSignal(false)
    const select = vi.fn()
    render(() => (
      <MenuToolbar
        ariaLabel="Text"
        groups={[[{ id: 'bold', label: 'Bold', checked: bold(), onCheckedChange: setBold }]]}
        onSelect={select}
      />
    ))
    const button = () => screen.getByRole('button', { name: 'Bold' })
    button().focus()
    fireEvent.click(button())
    flush()
    expect(bold()).toBe(true)
    expect(document.activeElement).toBe(button())
    expect(button().getAttribute('aria-pressed')).toBe('true')
    expect(button().hasAttribute('data-active')).toBe(true)
    expect(select).toHaveBeenCalledExactlyOnceWith('bold')
    fireEvent.click(button())
    flush()
    expect(bold()).toBe(false)
  })

  it('blocks a loading submenu even when its children are enabled', async () => {
    render(() => (
      <MenuToolbar
        ariaLabel="Text"
        groups={[[{ id: 'formats', label: 'Formats', loading: true, children: groups }]]}
      />
    ))
    const trigger = screen.getByRole('button', { name: 'Formats' })
    fireEvent.click(trigger)
    await settled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it.each(['rtl', 'resize'])('moves clipped actions into overflow for %s', async mode => {
    const [size, setSize] = createSignal<'xs' | 'sm'>('xs')
    const room = mode === 'rtl' ? 90 : 105
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() =>
      size() === 'sm' ? 28 : 24
    )
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      const items = [...(this.parentElement?.querySelectorAll('[data-menu-toolbar-item]') ?? [])]
      const offset = items.indexOf(this) * (this.offsetWidth + 2)
      return mode === 'rtl' ? room - offset - this.offsetWidth : offset
    })
    const actions = [groups.flat()]
    render(() => <MenuToolbar ariaLabel="Tab actions" groups={actions} size={size()} />)
    flush()
    const toolbar = screen.getByRole('toolbar')
    if (mode === 'rtl') toolbar.style.direction = 'rtl'
    await new Promise(resolve => requestAnimationFrame(resolve))
    flush()
    if (mode === 'resize') {
      expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull()
      setSize('sm')
      flush()
      await new Promise(resolve => requestAnimationFrame(resolve))
      flush()
    }
    expect(screen.getByRole('button', { name: 'More actions' })).toBeDefined()
    expect(toolbar.querySelectorAll('[data-menu-toolbar-item]:not([hidden])')).toHaveLength(2)
  })

  it('collapses trailing actions that do not fit into a More actions menu', async () => {
    // Four 24px actions with a 9px divider after the second; the toolbar has room for about three.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.hasAttribute('data-menu-toolbar-item') ? 24 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      const items = [...(this.parentElement?.querySelectorAll('[data-menu-toolbar-item]') ?? [])]
      const index = items.indexOf(this)
      return index < 0 ? 0 : index * 26 + (index >= 2 ? 9 : 0)
    })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.getAttribute('role') === 'toolbar' ? 90 : 0
    })
    render(() => <MenuToolbar ariaLabel="Tab actions" groups={groups} />)
    flush()
    // Its last action has the focus, and with it the toolbar's tab stop, when the room gets smaller.
    screen.getByRole('button', { name: 'Reveal in Project Explorer' }).focus()
    await new Promise(resolve => requestAnimationFrame(resolve))
    flush()
    const toolbar = screen.getByRole('toolbar', { name: 'Tab actions' })
    const shown = [
      ...toolbar.querySelectorAll('[data-menu-toolbar-item]:not([hidden]) button')
    ].map(button => button.getAttribute('aria-label'))
    expect(shown).toEqual(['Close', 'Close All'])
    expect(screen.getByRole('button', { name: 'More actions' })).toBeDefined()
    const stops = [...toolbar.querySelectorAll('button[tabindex="0"]')]
    expect(stops.filter(button => !button.closest('[hidden]'))).toHaveLength(1)
  })
})
