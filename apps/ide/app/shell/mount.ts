import type { UiExtensionHost } from '@salplabs/ide-extension-api'
import { createSession } from '~/session/createSession'
import { createShell } from '~/session/workbench/createShell'
import { useApplicationTheme } from '~/settings/applicationTheme'
import { useHostApplication } from '#host/application'

export function mountWorkbenchSession(extensions: UiExtensionHost) {
  const session = createSession()
  const host = createShell(session, extensions)
  useApplicationTheme(session)
  useHostApplication(session)
  return host
}
