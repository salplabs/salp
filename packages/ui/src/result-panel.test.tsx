import { fireEvent, render, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { CommandRow, ResultPanel } from './result-panel'

const settle = async () => {
  flush()
  await Promise.resolve()
  await Promise.resolve()
  flush()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ResultPanel', () => {
  it('announces the outcome by focusing its title', async () => {
    render(() => <ResultPanel title="Created Mud Pig" subtitle="demo:mud_pig" autoFocus />)
    await settle()
    const heading = screen.getByRole('heading', { name: 'Created Mud Pig' })
    expect(document.activeElement).toBe(heading)
    expect(screen.getByRole('region', { name: 'Created Mud Pig' })).toBeTruthy()
  })

  it('leaves focus where it is without autoFocus', async () => {
    render(() => <ResultPanel title="Created Mud Pig" />)
    await settle()
    expect(document.activeElement).not.toBe(
      screen.getByRole('heading', { name: 'Created Mud Pig' })
    )
  })
})

describe('CommandRow', () => {
  const status = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-slot="copy-status"]')!

  it('copies a command and confirms it in a polite live region', async () => {
    vi.useFakeTimers()
    const copy = vi.fn(async () => {})
    const view = render(() => (
      <CommandRow label="Summon it" command="/summon demo:pig" onCopy={copy} />
    ))
    await settle()
    expect(status(view.container).getAttribute('aria-live')).toBe('polite')
    expect(status(view.container).textContent).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Copy /summon demo:pig' }))
    await settle()
    expect(copy).toHaveBeenCalledWith('/summon demo:pig')
    expect(status(view.container).textContent).toBe('Copied')
    // The confirmation fades, so copying again is announced again.
    vi.advanceTimersByTime(2000)
    flush()
    expect(status(view.container).textContent).toBe('')
  })

  it('says nothing was copied when the clipboard refuses', async () => {
    let refuse = false
    const view = render(() => (
      <CommandRow
        label="Summon it"
        command="/summon demo:pig"
        onCopy={() => (refuse ? Promise.reject(new Error('denied')) : Promise.resolve())}
      />
    ))
    await settle()
    const button = screen.getByRole('button', { name: 'Copy /summon demo:pig' })
    fireEvent.click(button)
    await settle()
    expect(status(view.container).textContent).toBe('Copied')
    // A refusal after a copy never leaves the earlier confirmation standing.
    refuse = true
    fireEvent.click(button)
    await settle()
    expect(status(view.container).textContent).toBe(
      'Could not copy. Select the command to copy it.'
    )
    expect(screen.queryByText('Copied')).toBeNull()
  })
})
