import type { ExtensionPrompts } from '~/extensions/extensionPrompts'
import type { useColorMode } from '~/settings/useColorMode'
import type { LibraryDependencies } from '~/project/library/libraryTypes'
import type { SettingsDependencies } from '~/settings/settings'
import type { Layout } from '~/session/layout'
import type { createCreation } from '~/session/creation'
import type { createExportDialog, BuildTargets } from '~/builds/projectBuild'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import type { WorkbenchCommands } from '../host'

export type WindowsModel = {
  session: SettingsDependencies &
    LibraryDependencies & {
      shell: {
        dialogs: Pick<
          Layout['dialogs'],
          'guidedTour' | 'setGuidedTour' | 'aboutOpen' | 'closeAbout'
        >
        panels: Pick<Layout['panels'], 'showSidebar'>
        minecraftSync: Pick<BuildTargets['minecraftSync'], 'games' | 'target' | 'edition'>
        restorePhase(): 'idle' | 'opening' | 'tabs'
        openLicenses(version?: string): Promise<void>
      }
      extensions: { prompts: ExtensionPrompts }
      layout: Pick<Layout, 'mobileViewport'>
      library: {
        workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'catalog'>
      }
      output: { build: Pick<BuildTargets['userBuild'], 'state'> }
      creation: ReturnType<typeof createCreation>
      exportDialog: ReturnType<typeof createExportDialog>
      deviceLink: BuildTargets['deviceLink']
      buildMethod: BuildTargets['buildMethod']
      liveReload: BuildTargets['liveReload']
    }
  commands: Pick<WorkbenchCommands, 'runAction'>
  colorMode: ReturnType<typeof useColorMode>
}
