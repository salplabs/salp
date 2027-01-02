import { taskProgress } from '~/shell/taskProgress'
import { createSignal, onCleanup } from '@solidjs/signals'

import type { UiExtensionHost } from '@salplabs/ide-extension-api'
import type { Accessor } from '@solidjs/signals'
import type { createLayoutDialogs } from '~/session/layout'
import type { ActionRegistry } from '~/shell/actions/actions'
import type { useShellPanels } from '~/shell/useShellPanels'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { IDE_SETTINGS_SECTIONS } from '~/settings/sections'
import { isSidebarPaneId } from '~/shell/sidebar/sidebarPanes'
import { bindUiFileContributions } from '../uiFileContributions'
import { withVanillaPacks } from './extensionResources'

export type UiExtensionDependencies = {
  editor?: {
    readonly readonlyResources: ReturnType<
      typeof import('~/vanillaPacks/useVanillaResources').useVanillaResources
    >['host']
    readonly featureGroups?: import('@salplabs/ide-extension-api').FeatureGroupHost
    readonly references?: import('@salplabs/ide-extension-api').FileReferenceHost
    readonly extensionTabs?: import('@salplabs/ide-extension-api').ExtensionTabHost
    readonly projectFiles?: import('@salplabs/ide-extension-api').ProjectFileHost
  }
  shell: {
    dialogs: Pick<ReturnType<typeof createLayoutDialogs>, 'showSettings'>
    readonly hasProject: Accessor<boolean>
    readonly appActions: { readonly registry: ActionRegistry }
    readonly panels: Pick<ReturnType<typeof useShellPanels>, 'hideSidebar'>
  }
  sidebar: { readonly host: Pick<SidebarHost, 'showPane'> }
}

/** Only adapts notifications and canonical services; extension state stays native. */
export function useUiExtensions(page: UiExtensionDependencies, runtime?: UiExtensionHost | null) {
  if (!runtime) return
  const [revision, setRevision] = createSignal(runtime.getSnapshot().revision)
  const unsubscribe = runtime.subscribe(() => {
    setRevision(() => runtime.getSnapshot().revision)
  })
  const openSettings = (target: { section: string; setting?: string }) => {
    if (!IDE_SETTINGS_SECTIONS.some(section => section.id === target.section)) return false
    page.shell.dialogs.showSettings(target.section + (target.setting ? `#${target.setting}` : ''))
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
      if (!page.shell.hasProject() || !isSidebarPaneId(id)) return false
      page.sidebar.host.showPane(id)
      return true
    },
    hideSidebar(id) {
      if (isSidebarPaneId(id)) page.shell.panels.hideSidebar(id)
    }
  })
  const unbindFiles = bindUiFileContributions(runtime)
  const unregister = page.shell.appActions.registry.registerSource('bundled-ui-extensions', {
    actions: () => {
      void revision()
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
