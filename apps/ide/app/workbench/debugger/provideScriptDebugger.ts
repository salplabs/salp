import { type Accessor, createEffect, onCleanup, setContext } from '@solidjs/signals'
import { browserStorage } from '~/utils/persistentStorage'
import { scriptDebuggerKey } from './debuggerContext'
import { persistDebuggerSettings, readBreakpoints, writeBreakpoints } from './debuggerStorage'
import type { OpenFile } from './inspection'
import { createScriptDebugger, type SetupContext } from './scriptDebugger'

/** Creates the debugger of the window and keeps its settings and breakpoints for the next start. */
export function provideScriptDebugger(
  native: Accessor<boolean>,
  project: Accessor<unknown>,
  openFile: OpenFile,
  context: SetupContext
) {
  const storage = browserStorage()
  const session = createScriptDebugger(
    async request => {
      if (!native()) throw new Error('Script debugging requires Salp Desktop')
      const { tauriServiceRequest } = await import('@salplabs/ide-runtime/desktop')
      return tauriServiceRequest({ domain: 'debugger', request })
    },
    openFile,
    context
  )
  session.available = native
  persistDebuggerSettings(session, storage)
  setContext(scriptDebuggerKey, session)
  let root: string | null = null
  createEffect(
    () => ({ next: context.project()?.rootPath ?? null, native: native(), project: project() }),
    ({ next, native, project }) => {
      void session.dispose()
      root = next
      session.openProject(next ? readBreakpoints(storage, next) : {})
      if (native && project) void session.refreshProject().catch(session.showError)
    }
  )
  createEffect(session.breakpoints, value => {
    if (root) writeBreakpoints(storage, root, value)
  })
  onCleanup(session.destroy)
  return session
}
