import { render } from '@solidjs/testing-library'
import { createRoot, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { createCopyFeedback, type CopyFeedback } from './copy-feedback'

function setup(duration?: number, write?: (text: string) => Promise<void>) {
  let feedback!: CopyFeedback
  const dispose = createRoot(dispose => {
    feedback = createCopyFeedback({ duration, write })
    return dispose
  })
  flush()
  return { feedback, dispose }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createCopyFeedback', () => {
  it('shows a copy until it fades', async () => {
    vi.useFakeTimers()
    const { feedback, dispose } = setup(1500)
    expect(await feedback.copy(async () => {})).toBe(true)
    flush()
    expect(feedback.outcome()).toBe('copied')
    vi.advanceTimersByTime(1499)
    flush()
    expect(feedback.outcome()).toBe('copied')
    vi.advanceTimersByTime(1)
    flush()
    expect(feedback.outcome()).toBeNull()
    dispose()
  })

  it('reports a rejected, throwing or refused copy as failed', async () => {
    const { feedback, dispose } = setup()
    expect(await feedback.copy(() => Promise.reject(new Error('denied')))).toBe(false)
    flush()
    expect(feedback.outcome()).toBe('failed')
    expect(
      await feedback.copy(() => {
        throw new Error('no clipboard')
      })
    ).toBe(false)
    expect(await feedback.copy(async () => false)).toBe(false)
    flush()
    expect(feedback.outcome()).toBe('failed')
    dispose()
  })

  it('lets a later copy supersede an earlier one, and stops with its owner', async () => {
    vi.useFakeTimers()
    const { feedback, dispose } = setup()
    let finish!: () => void
    const slow = feedback.copy(() => new Promise<void>(resolve => (finish = resolve)))
    await feedback.copy(() => Promise.reject(new Error('denied')))
    finish()
    await slow
    flush()
    expect(feedback.outcome()).toBe('failed')
    expect(vi.getTimerCount()).toBe(1)
    dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(await feedback.copy(async () => {})).toBe(true)
    flush()
    expect(feedback.outcome()).not.toBe('copied')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('writes text through its writer and names the outcome on the action', async () => {
    const write = vi.fn(async () => {})
    const { feedback, dispose } = setup(undefined, write)
    const labels = { idle: 'Copy version', copied: 'Version copied' }
    expect([feedback.icon(), feedback.label(labels)]).toEqual(['copy', 'Copy version'])
    expect(await feedback.copy('Salp 1.0')).toBe(true)
    expect(write).toHaveBeenCalledWith('Salp 1.0')
    flush()
    expect([feedback.icon(), feedback.label(labels)]).toEqual(['check', 'Version copied'])
    write.mockRejectedValueOnce(new Error('denied'))
    expect(await feedback.copy('again')).toBe(false)
    flush()
    expect([feedback.icon(), feedback.label(labels)]).toEqual(['circle-alert', 'Not copied'])
    dispose()
  })

  it('announces each outcome in one polite live region that stays mounted', async () => {
    const write = vi.fn(async () => {})
    let feedback!: CopyFeedback
    const view = render(() => {
      feedback = createCopyFeedback({ write })
      return <feedback.Status failed="Select the text to copy it" />
    })
    const status = view.getByRole('status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toBe('')
    await feedback.copy('text')
    flush()
    expect(status.textContent).toBe('Copied')
    write.mockRejectedValueOnce(new Error('denied'))
    await feedback.copy('text')
    flush()
    expect(view.getByRole('status')).toBe(status)
    expect(status.textContent).toBe('Select the text to copy it')
    view.unmount()
  })
})
