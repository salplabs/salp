import { createLifetime } from '~/runtime/owner'
import { createEffect, createMemo, untrack } from '@solidjs/signals'

import { useWorkbenchSession } from './session/useWorkbenchSession'
import { createWorkbenchWorkspace } from './session/workspace'
import { useApplicationTheme } from '../application'
import { useHostApplication } from '#host/application'
import type { WorkbenchHostController } from './host'

/** Own the canonical workbench independently of its replaceable presentation. */
export function mountWorkbenchSession(host: WorkbenchHostController): { dispose(): void } {
  const scope = createLifetime(null)
  try {
    scope.run(() => {
      const { session, showEditor } = useWorkbenchSession(host)
      useApplicationTheme(session)
      useHostApplication(session)
      const editor = createMemo(() =>
        session.shell.hasEditor() ? untrack(() => createWorkbenchWorkspace(session)) : null
      )
      createEffect(editor, showEditor)
    })
  } catch (cause) {
    scope.dispose()
    throw cause
  }
  return { dispose: () => scope.dispose() }
}
