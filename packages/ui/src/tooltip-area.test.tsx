import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { TooltipArea } from './tooltip-area'

it('names passive content by its hint and shows it to keyboard and pointer users', async () => {
  vi.useFakeTimers()
  try {
    const [path, setPath] = createSignal('BP/entities/example.json')
    const view = render(() => (
      <TooltipArea as="div" content={path()} class="w-full truncate">
        example.json
      </TooltipArea>
    ))
    flush()
    const anchor = screen.getByRole('img', { name: path() })
    expect(anchor.tagName).toBe('DIV')
    expect(anchor.tabIndex).toBe(0)
    expect(anchor.hasAttribute('title')).toBe(false)

    // ui-sdk starts tracking input modality a microtask after its first mount.
    await Promise.resolve()
    fireEvent.keyDown(document.body, { key: 'Tab' })
    anchor.focus()
    flush()
    expect(screen.getByRole('tooltip').textContent).toContain(path())

    setPath('RP/entities/example.json')
    flush()
    expect(screen.getByRole('img', { name: 'RP/entities/example.json' })).toBe(anchor)

    fireEvent.keyDown(anchor, { key: 'Escape' })
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.pointerOver(anchor, { pointerType: 'mouse' })
    vi.advanceTimersByTime(401)
    flush()
    expect(screen.getByRole('tooltip').textContent).toContain('RP/entities/example.json')
    view.unmount()
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a hint on an aria-hidden pointer affordance out of the tab order', () => {
  render(() => (
    <TooltipArea content="Drag to reorder" aria-hidden="true">
      ⋮⋮
    </TooltipArea>
  ))
  flush()
  const handle = document.querySelector<HTMLElement>('[aria-label="Drag to reorder"]')!
  expect(handle.hasAttribute('tabindex')).toBe(false)
})
