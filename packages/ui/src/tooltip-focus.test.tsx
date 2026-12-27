import { render } from '@solidjs/testing-library'
import { isOwnershipError } from '../test/diagnostics'
import { screen } from '@testing-library/dom'
import { createEffect, createSignal, flush } from 'solid-js'
import { OBSERVE } from '@solidjs/signals'
import { expect, it, vi } from 'vite-plus/test'
import { Tooltip } from './overlays/tooltip'

it('releases a focused tooltip when an owned navigation effect moves focus', async () => {
  vi.useFakeTimers()
  const capture = OBSERVE!.diagnostics.capture()
  let move!: () => void
  const view = render(() => {
    const [next, setNext] = createSignal(false)
    let destination!: HTMLInputElement
    move = () => setNext(true)
    createEffect(next, value => {
      if (value) destination.focus()
    })
    return (
      <>
        <Tooltip content="Step details" ariaLabel="Hinted step">
          Step
        </Tooltip>
        <input
          aria-label="Destination"
          ref={element => {
            destination = element
          }}
        />
      </>
    )
  })
  try {
    const trigger = view.getByRole('button', { name: 'Hinted step' })
    // ui-sdk starts tracking input modality a microtask after its first mount.
    await Promise.resolve()
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    trigger.focus()
    flush()
    expect(screen.getByRole('tooltip')).toBeTruthy()
    move()
    flush()
    vi.advanceTimersByTime(110)
    flush()
    expect(document.activeElement).toBe(view.getByRole('textbox', { name: 'Destination' }))
    expect(capture.events.filter(isOwnershipError)).toEqual([])
  } finally {
    view.unmount()
    capture.stop()
    vi.useRealTimers()
  }
})

it('raises a hint for keyboard focus but not for focus a pointer-driven popup returns', () => {
  vi.useFakeTimers()
  const view = render(() => <Tooltip content="Files and actions" ariaLabel="Tab files" />)
  try {
    const trigger = view.getByRole('button', { name: 'Tab files' })
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    trigger.focus()
    flush()
    vi.advanceTimersByTime(500)
    flush()
    expect(screen.queryByRole('tooltip')).toBeNull()
    trigger.blur()
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    trigger.focus()
    flush()
    expect(screen.getByRole('tooltip')).toBeTruthy()
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})
