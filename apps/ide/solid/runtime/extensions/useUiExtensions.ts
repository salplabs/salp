import { taskProgress } from '~/shared/taskProgress'
import { createSignal, onCleanup } from '@solidjs/signals'

import type { UiExtensionHost } from '@salplabs/ide-extension-api'
import type { UiExtensionDependencies } from '../serviceContracts'
import { IDE_SETTINGS_SECTIONS } from '~/utils/idePreferences'
import { isSidebarPaneId } from '../../../app/utils/sidebarPanes'
import { bindUiFileContributions } from '../../../app/extensions/uiFileContributions'
import { withVanillaPacks } from '../../vanillaPacks/extensionResources'

/** Only adapts notifications and canonical services; extension state stays native. */
export function useUiExtensions(page: UiExtensionDependencies, runtime?: UiExtensionHost | null) {
  if (!runtime) return
  const revision = createSignal(runtime.getSnapshot().revision)
  const unsubscribe = runtime.subscribe(() => {
    revision[1](() => runtime.getSnapshot().revision)
  })
  const openSettings = (target: { section: string; setting?: string }) => {
    if (!IDE_SETTINGS_SECTIONS.some(section => section.id === target.section)) return false
    page.shell.settingsSection = target.section + (target.setting ? `#${target.setting}` : '')
    page.shell.settingsOpen = true
    return true
  }
  const resources = page.editor?.readonlyResources
  const unbind = runtime.bind({
    resources:
      resources &&
      withVanillaPacks(resources, {
        openSettings: () => void openSettings({ section: 'vanilla', setting: 'vanillaVersion' })
      }),
    files: page.editor?.projectFiles,
    tabs: page.editor?.extensionTabs,
    featureGroups: page.editor?.featureGroups,
    references: page.editor?.references,
    progress: { start: task => taskProgress.start({ ...task, icon: task.icon ?? 'download' }) },
    openSettings,
    showSidebar(id) {
      if (!page.shell.hasProject || !isSidebarPaneId(id)) return false
      page.sidebar.host.showPane(id)
      return true
    },
    hideSidebar(id) {
      if (isSidebarPaneId(id)) page.shell.panels.hideSidebar(id)
    }
  })
  const unbindFiles = bindUiFileContributions(runtime)
  const unregister = page.shell.ideActions.registry.registerSource('bundled-ui-extensions', {
    actions: () => {
      void revision[0]()
      return runtime.getSnapshot().commands.map(command => {
        const run = runtime.commandRunner(command.id)
        return {
          id: command.id,
          title: command.title,
          icon: command.icon,
          category: 'Extensions',
          defaultKeybind: command.keybind,
          run: async () => {
            await run()
          }
        }
      })
    }
  })
  onCleanup(() => {
    unregister()
    unbindFiles()
    unbind()
    unsubscribe()
  })
}
