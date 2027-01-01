import type { IdeAction } from './actions'
import { sidebarActions } from '../ideNavigation'
import type { SidebarPaneId } from '../sidebar/sidebarPanes'
import type { ShellRegionId } from '@salplabs/ide-core/layout'
import { editorAvailable, inProject, type ActiveEditorOptions } from './activeEditor'
import { switchTabActions } from './tabActions'

export interface ViewActionOptions extends ActiveEditorOptions {
  toggleSidebarPane: (id: SidebarPaneId) => void
  isSidebarPaneActive: (id: SidebarPaneId) => boolean
  toggleSidebarRegion: (region: ShellRegionId) => void
  toggleConsole: () => void
  openCommandBar: (mode: 'quickOpen' | 'commands') => void
  restartLanguageServer: () => void | Promise<void>
  showLanguageServerLog: () => void
  showProblems: () => void
  navigation: { canGo(direction: -1 | 1): boolean; go(direction: -1 | 1): Promise<boolean> }
}

/** Navigation, the command bar, panels and sidebars. */
export function viewActions(
  options: ViewActionOptions,
  browserReservesTabKeys: boolean
): IdeAction[] {
  const {
    editor,
    toggleSidebarPane,
    toggleConsole,
    openCommandBar,
    restartLanguageServer,
    showLanguageServerLog,
    showProblems
  } = options
  return [
    ...([-1, 1] as const).map(direction => ({
      id: direction === -1 ? 'work.navigateBack' : 'work.navigateForward',
      title: direction === -1 ? 'Go Back' : 'Go Forward',
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Navigation',
      icon: direction === -1 ? 'i-lucide-arrow-left' : 'i-lucide-arrow-right',
      defaultKeybind: {
        key: direction === -1 ? 'arrowleft' : 'arrowright',
        primary: true,
        alt: true
      },
      when: inProject,
      disabled: () => !options.navigation.canGo(direction),
      run: async () => {
        await options.navigation.go(direction)
      }
    })),
    {
      id: 'work.commandBar',
      title: 'Quick Open',
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Navigation',
      icon: 'i-lucide-search',
      keywords: ['quick open', 'files', 'symbols'],
      defaultKeybind: { key: 'p', primary: true },
      when: inProject,
      run: () => openCommandBar('quickOpen')
    },
    {
      id: 'work.tabMenu',
      title: 'Open Tab Menu',
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Navigation',
      icon: 'i-lucide-files',
      keywords: ['connected files', 'related files', 'group files', 'tab actions', 'tab group'],
      when: inProject,
      disabled: () => !editor()?.canOpenTabMenu?.(),
      run: () => {
        editor()?.openTabMenu?.()
      }
    },
    ...switchTabActions(options, browserReservesTabKeys),
    {
      id: 'work.commandPalette',
      title: 'Command Palette',
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Navigation',
      icon: 'i-lucide-terminal-square',
      keywords: ['commands', 'actions', 'palette'],
      defaultKeybind: { key: 'p', primary: true, shift: true },
      run: () => openCommandBar('commands')
    },
    {
      id: 'work.toggleConsole',
      title: 'Toggle Bottom Panel',
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Panels',
      icon: 'i-lucide-panel-bottom',
      defaultKeybind: { key: 'j', primary: true },
      when: editorAvailable(options),
      run: () => toggleConsole()
    },
    {
      id: 'language.restart',
      title: 'Restart Language Server',
      category: 'View',
      icon: 'i-lucide-rotate-cw',
      when: inProject,
      run: () => void restartLanguageServer()
    },
    {
      id: 'language.showProblems',
      title: 'Show Problems',
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Panels',
      icon: 'i-lucide-circle-alert',
      keywords: ['diagnostics', 'errors', 'warnings'],
      defaultKeybind: { key: 'm', primary: true, shift: true },
      when: inProject,
      run: () => showProblems()
    },
    {
      id: 'language.showLog',
      title: 'Show Language Server Log',
      category: 'View',
      icon: 'i-lucide-scroll-text',
      when: inProject,
      run: () => showLanguageServerLog()
    },
    ...sidebarActions({
      toggle: toggleSidebarPane,
      isActive: options.isSidebarPaneActive
    }),
    ...(['left', 'right'] as const).map(region => ({
      id: region === 'left' ? 'work.toggleSidebar' : 'work.toggleSecondarySidebar',
      title: region === 'left' ? 'Toggle Primary Sidebar' : 'Toggle Secondary Sidebar',
      icon: region === 'left' ? 'i-lucide-panel-left' : 'i-lucide-panel-right',
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Layout',
      when: inProject,
      run: () => options.toggleSidebarRegion(region)
    }))
  ]
}
