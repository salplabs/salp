import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { ToolbarButton, ToolbarToggleButton } from './toolbar'

it('keeps controlled toolbar toggles stable while their UI tooltip opens and the selection changes', () => {
  vi.useFakeTimers()
  const submitted = vi.fn()
  try {
    const [pressed, setPressed] = createSignal(false)
    const view = render(() => (
      <form onSubmit={submitted}>
        <ToolbarToggleButton
          icon="grid-3x3"
          label="Pixel grid"
          pressed={pressed()}
          onPressedChange={setPressed}
          shortcuts={['G']}
        />
        <ToolbarButton icon="scan" label="Fit texture" />
      </form>
    ))
    flush()
    const button = screen.getByRole('button', { name: 'Pixel grid' })
    expect(button.hasAttribute('title')).toBe(false)
    fireEvent.pointerEnter(button, { pointerType: 'mouse' })
    vi.advanceTimersByTime(401)
    flush()
    const tooltip = screen.getByRole('tooltip')
    expect(button.getAttribute('aria-describedby')).toBe(tooltip.id)
    expect(tooltip.textContent).toContain('Pixel grid')
    expect(tooltip.textContent).toContain('G')
    fireEvent.click(button)
    flush()
    expect(pressed()).toBe(true)
    expect(screen.getByRole('button', { name: 'Pixel grid' })).toBe(button)
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Fit texture' }).getAttribute('title')).toBeNull()
    expect(document.querySelectorAll('button')).toHaveLength(2)
    expect(submitted).not.toHaveBeenCalled()
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('composes consumer focus, pointer and bound click handlers with tooltip dismissal', async () => {
  vi.useFakeTimers()
  const focused = vi.fn()
  const entered = vi.fn()
  const clicked = vi.fn()
  const consumerRef = vi.fn()
  try {
    const view = render(() => (
      <ToolbarButton
        icon="save"
        label="Save current resource"
        ref={[consumerRef]}
        onFocus={focused}
        onPointerEnter={entered}
        onClick={[
          (value: string, event: MouseEvent) => clicked(value, event.defaultPrevented),
          'resource'
        ]}
      />
    ))
    flush()
    const button = screen.getByRole('button', { name: 'Save current resource' })
    expect(consumerRef).toHaveBeenCalledWith(button)
    fireEvent.keyDown(document.body, { key: 'Tab' })
    button.focus()
    flush()
    expect(focused).toHaveBeenCalledOnce()
    expect(screen.getByRole('tooltip').textContent).toContain('Save current resource')
    fireEvent.pointerEnter(button, { pointerType: 'mouse' })
    vi.advanceTimersByTime(401)
    flush()
    expect(entered).toHaveBeenCalledOnce()
    fireEvent.click(button)
    flush()
    expect(clicked).toHaveBeenCalledExactlyOnceWith('resource', false)
    await vi.runOnlyPendingTimersAsync()
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
    // The hidden hint stays in the page and keeps describing its trigger.
    const hint = document.getElementById(button.getAttribute('aria-describedby')!)
    expect(hint?.textContent).toContain('Save current resource')
    expect(screen.getByRole('button', { name: 'Save current resource' })).toBe(button)
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('respects a consumer that prevents the tooltip pointer action', () => {
  vi.useFakeTimers()
  try {
    const view = render(() => (
      <ToolbarButton
        icon="save"
        label="Owned pointer"
        onPointerEnter={event => event.preventDefault()}
      />
    ))
    flush()
    const button = screen.getByRole('button', { name: 'Owned pointer' })
    fireEvent.pointerEnter(button, { pointerType: 'mouse', cancelable: true })
    vi.advanceTimersByTime(401)
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})
