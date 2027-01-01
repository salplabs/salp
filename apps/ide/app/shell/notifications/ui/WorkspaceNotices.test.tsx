import { render, fireEvent } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceNotices } from './WorkspaceNotices'
import type { Notices } from '../notices'
import { testModel } from '../../../../test/testState'

function fixture() {
  const [revision, setRevision] = createSignal(4)
  const recovery = { discard: vi.fn(), resolve: vi.fn() }
  const files = { resolve: vi.fn() }
  const notices = {
    revision,
    recovery: testModel<Notices['recovery']>(
      () => ({
        error: null,
        paths: ['draft.json', 'BP/missing.json'],
        retainedPaths: ['draft.json'],
        conflicts: [{ path: 'BP/missing.json', canUseDisk: false }],
        busy: false
      }),
      recovery
    ),
    files: testModel<Notices['files']>(
      () => ({
        error: null,
        choices: [{ path: '__opened__/a', label: 'a.json', displayPath: '/tmp/a.json' }],
        busy: false
      }),
      files
    )
  }
  render(() => <WorkspaceNotices notices={notices} />)
  return { setRevision, recovery, files }
}

describe('native recovery notices', () => {
  it('keeps unavailable originals disabled and forwards exact canonical targets', () => {
    const f = fixture()
    expect(
      (screen.getByRole('button', { name: 'Use project file' }) as HTMLButtonElement).disabled
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Keep editor changes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }))
    expect(f.recovery.resolve).toHaveBeenCalledExactlyOnceWith('BP/missing.json', false)
    expect(f.files.resolve).toHaveBeenCalledExactlyOnceWith('__opened__/a', false)
    expect(document.querySelector('[title]')).toBeNull()
  })
  it('confirms discarding after focus release and retires confirmation on replacement', async () => {
    const { recovery, setRevision } = fixture()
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
    expect(recovery.discard).not.toHaveBeenCalled()
    flush()
    await waitFor(() => expect(recovery.discard).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: 'Discard drafts' }))
    flush()
    await screen.findByRole('alertdialog', { name: 'Discard retained recovery drafts?' })
    setRevision(5)
    flush()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(recovery.discard).toHaveBeenCalledOnce()
  })
})
