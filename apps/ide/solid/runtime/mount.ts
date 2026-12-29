import { createLifetime } from '~/runtime/owner'
import { createEffect, createMemo, untrack } from '@solidjs/signals'

import { useWorkbenchSession } from './session/useWorkbenchSession'
import { createWorkbenchWorkspace } from './session/workspace'
import { useNativeApplication } from '../application'
import { useHostApplication } from '#host/application'
import type { WorkbenchHostController } from './host'

/** Own the canonical workbench independently of its replaceable presentation. */
export function mountWorkbenchSession(host: WorkbenchHostController): { dispose(): void } {
  const session = createLifetime(null)
  try {
    session.run(() => {
      const { page, showEditor } = useWorkbenchSession(host)
      useNativeApplication(page)
      useHostApplication(page)
      const editor = createMemo(() =>
        page.shell.hasEditor ? untrack(() => createWorkbenchWorkspace(page)) : null
      )
      createEffect(editor, showEditor)
    })
  } catch (cause) {
    session.dispose()
    throw cause
  }
  return { dispose: () => session.dispose() }
}
