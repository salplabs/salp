import { createLifetime } from '~/runtime/owner'
import { createEffect, onCleanup } from '@solidjs/signals'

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
      const { page, editorBridge } = useWorkbenchSession(host)
      useNativeApplication(page)
      useHostApplication(page)
      let workspace: ReturnType<typeof createLifetime> | undefined
      createEffect(
        () => page.shell.hasEditor,
        visible => {
          workspace?.dispose()
          workspace = undefined
          if (!visible) return
          session.run(() => {
            workspace = createLifetime()
            workspace.run(() => createWorkbenchWorkspace(page, editorBridge))
          })
        }
      )
      onCleanup(() => workspace?.dispose())
    })
  } catch (cause) {
    session.dispose()
    throw cause
  }
  return { dispose: () => session.dispose() }
}
