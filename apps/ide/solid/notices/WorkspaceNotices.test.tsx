import { render, fireEvent } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceNotices } from './WorkspaceNotices'
import type { WorkspaceNoticesSnapshot } from './contracts'

const initial: WorkspaceNoticesSnapshot = {
  revision: 4,
  recovery: {
    error: null,
    retainedPaths: ['draft.json'],
    conflicts: [{ path: 'BP/missing.json', canUseDisk: false }],
    busy: false
  },
  files: {
    error: null,
    choices: [{ path: '__opened__/a', label: 'a.json', displayPath: '/tmp/a.json' }],
    busy: false
  }
}

describe('native recovery notices', () => {
  it('keeps unavailable originals disabled and forwards exact canonical targets', () => {
    const action = vi.fn()
    render(() => <WorkspaceNotices state={initial} onAction={action} />)
    expect(
      (screen.getByRole('button', { name: 'Use project file' }) as HTMLButtonElement).disabled
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Keep editor changes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }))
    expect(action.mock.calls.map(call => call[0])).toEqual([
      { revision: 4, kind: 'recovery', path: 'BP/missing.json', useDisk: false },
      { revision: 4, kind: 'file', path: '__opened__/a', useDisk: false }
    ])
    expect(document.querySelector('[title]')).toBeNull()
  })
  it('confirms discarding after focus release and retires confirmation on replacement', async () => {
    const action = vi.fn()
    let replace!: (state: WorkspaceNoticesSnapshot) => void
    render(() => {
      const [state, setState] = createSignal(initial)
      replace = setState
      return <WorkspaceNotices state={state()} onAction={action} />
    })
    fireEvent.click(screen.getByRole('button', { name: 'Discard drafts' }))
    flush()
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Discard retained recovery drafts?'
    })
    fireEvent.click(
      confirm.querySelector('button.salp-button[data-tone="danger"]') ??
        [...confirm.querySelectorAll('button')].find(
          button => button.textContent === 'Discard drafts'
        )!
    )
    expect(action).not.toHaveBeenCalled()
    flush()
    await waitFor(() =>
      expect(action).toHaveBeenCalledExactlyOnceWith({ revision: 4, kind: 'discard' })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Discard drafts' }))
    flush()
    await screen.findByRole('alertdialog', { name: 'Discard retained recovery drafts?' })
    replace({ ...initial, revision: 5 })
    flush()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action).toHaveBeenCalledOnce()
  })
})
