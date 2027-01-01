import type { EditorDefinition } from '~/workbench/editor/defineEditor'
import type { UiExtensionHost } from '@salplabs/ide-extension-api'
import { createSession } from '~/session/createSession'
import { createShell } from '~/session/workbench/createShell'
import { useApplicationTheme } from '~/settings/applicationTheme'
import { useHostApplication } from '#host/application'

export function mountWorkbenchSession(
  extensions: UiExtensionHost,
  definitions: readonly EditorDefinition[]
) {
  const session = createSession(definitions)
  const host = createShell(session, extensions)
  useApplicationTheme(session)
  useHostApplication(session)
  return host
}
