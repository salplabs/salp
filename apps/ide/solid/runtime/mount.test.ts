import { createSignal, getContext, getOwner, onCleanup, setContext } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { whenSettled } from '~/runtime/settled'
import { mountWorkbenchSession } from './mount'
import { createWorkbenchHost } from './host'

const events = vi.hoisted(() => ({
  session: vi.fn(),
  release: vi.fn(),
  workspace: vi.fn(),
  releaseWorkspace: vi.fn()
}))
let setHasEditor: (value: boolean) => void
vi.mock('./session/useWorkbenchSession', () => ({
  useWorkbenchSession: () => {
    events.session()
    setContext('test-session-owner', 'canonical')
    onCleanup(events.release)
    const [hasEditor, publishHasEditor] = createSignal(false)
    setHasEditor = publishHasEditor
    const page = {
      shell: {
        get hasEditor() {
          return hasEditor()
        }
      }
    }
    return { page, editorBridge: {} }
  }
}))
vi.mock('./session/workspace', () => ({
  createWorkbenchWorkspace: () => {
    events.workspace(getOwner() ? (getContext('test-session-owner') ?? undefined) : undefined)
    onCleanup(events.releaseWorkspace)
  }
}))
vi.mock('../application', () => ({ useNativeApplication() {} }))
vi.mock('#host/application', () => ({ useHostApplication() {} }))
afterEach(() => vi.clearAllMocks())

it('retains one canonical session and scoped services while workspace views retire and reopen', async () => {
  const session = mountWorkbenchSession(createWorkbenchHost())
  try {
    expect(events.session).toHaveBeenCalledOnce()
    expect(events.workspace).not.toHaveBeenCalled()
    setHasEditor(true)
    await whenSettled()
    expect(events.workspace).toHaveBeenCalledExactlyOnceWith('canonical')
    setHasEditor(true)
    await whenSettled()
    expect(events.workspace).toHaveBeenCalledOnce()
    setHasEditor(false)
    await whenSettled()
    expect(events.releaseWorkspace).toHaveBeenCalledOnce()
    expect(events.release).not.toHaveBeenCalled()
    setHasEditor(true)
    await whenSettled()
    expect(events.workspace).toHaveBeenCalledTimes(2)
  } finally {
    session.dispose()
  }
  expect(events.release).toHaveBeenCalledOnce()
  expect(events.releaseWorkspace).toHaveBeenCalledTimes(2)
  session.dispose()
  setHasEditor(false)
  await whenSettled()
  expect(events.release).toHaveBeenCalledOnce()
  expect(events.releaseWorkspace).toHaveBeenCalledTimes(2)
})
