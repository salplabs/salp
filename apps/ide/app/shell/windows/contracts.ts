import type { useColorMode } from '~/settings/useColorMode'
import type { Session } from '~/session/createSession'
import type { WorkbenchCommands } from '../host'

/** What the open session gives its windows, which make their own settings and tours of it. */
export type WindowsModel = {
  session: Pick<
    Session,
    | 'shell'
    | 'layout'
    | 'library'
    | 'editor'
    | 'output'
    | 'files'
    | 'creation'
    | 'exportDialog'
    | 'deviceLink'
    | 'buildMethod'
    | 'liveReload'
  >
  commands: Pick<WorkbenchCommands, 'runAction'>
  colorMode: ReturnType<typeof useColorMode>
}
