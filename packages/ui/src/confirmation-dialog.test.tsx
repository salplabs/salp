import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { ConfirmationDialog, type ConfirmationTicket } from './confirmation-dialog'

describe('shared confirmation dialog', () => {
  it('settles one decision after releasing focus so the action can focus its next control', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    const resolve = vi.fn()
    const result = render(() => {
      const [ticket, setTicket] = createSignal<ConfirmationTicket | null>({
        id: 1,
        title: 'Replace All',
        confirmLabel: 'Replace'
      })
      return (
        <>
          <input aria-label="Next editor" />
          <ConfirmationDialog
            ticket={ticket()}
            onResolve={(id, confirmed) => {
              resolve(id, confirmed)
              setTicket(null)
              ;(screen.getByRole('textbox', { name: 'Next editor' }) as HTMLInputElement).focus()
            }}
          />
        </>
      )
    })
    flush()
    await screen.findByRole('alertdialog', { name: 'Replace All' })
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    flush()
    await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith(1, true))
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Next editor' }))
    result.unmount()
    expect(
      capture.events.filter(event =>
        ['STRICT_READ_UNTRACKED', 'NO_OWNER_EFFECT', 'REACTIVE_WRITE_IN_OWNED_SCOPE'].includes(
          event.code
        )
      )
    ).toEqual([])
    capture.stop()
  })

  it('does not settle an old decision after replacement or disposal', async () => {
    const resolve = vi.fn()
    let replace!: (ticket: ConfirmationTicket | null) => unknown
    const result = render(() => {
      const [ticket, setTicket] = createSignal<ConfirmationTicket | null>({
        id: 'old',
        title: 'Old request'
      })
      replace = setTicket
      return <ConfirmationDialog ticket={ticket()} onResolve={resolve} />
    })
    flush()
    await screen.findByRole('alertdialog', { name: 'Old request' })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    replace({ id: 'new', title: 'New request' })
    flush()
    await screen.findByRole('alertdialog', { name: 'New request' })
    expect(resolve).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    result.unmount()
    flush()
    await Promise.resolve()
    expect(resolve).not.toHaveBeenCalled()
  })
})
