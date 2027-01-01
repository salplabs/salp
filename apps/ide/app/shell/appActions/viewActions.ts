import type { IdeAction } from '~/utils/actions'
import { sidebarActions } from '~/utils/ideNavigation'
import type { SidebarPaneId } from '~/utils/sidebarPanes'
import type { Accessor } from '@solidjs/signals'
import { inProject, type ActiveEditorOptions } from './activeEditor'
import { switchTabActions } from './tabActions'

export interface ViewActionOptions extends ActiveEditorOptions {
  toggleSidebarPane: (id: SidebarPaneId) => void
  sidebarContent: Accessor<SidebarPaneId | null>
  isSidebarPaneActive?: (id: SidebarPaneId) => boolean
  toggleSidebar?: () => void
  toggleSecondarySidebar?: () => void
  toggleConsole: () => void
  openCommandBar: (mode: 'quickOpen' | 'commands') => void
  /** Optional so hosts without a language service can omit these actions. */
  restartLanguageServer?: () => void | Promise<void>
  showLanguageServerLog?: () => void
  showProblems?: () => void
  navigation?: { canGo(direction: -1 | 1): boolean; go(direction: -1 | 1): Promise<boolean> }
}

/** Navigation, the command bar, panels and sidebars. */
export function viewActions(
  options: ViewActionOptions,
  browserReservesTabKeys: boolean
): IdeAction[] {
  const {
    editor,
    toggleSidebarPane,
    sidebarContent,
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
      disabled: () => !options.navigation?.canGo(direction),
      run: async () => {
        await options.navigation?.go(direction)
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
      when: inProject,
      run: () => toggleConsole()
    },
    ...(restartLanguageServer
      ? [
          {
            id: 'language.restart',
            title: 'Restart Language Server',
            category: 'View',
            icon: 'i-lucide-rotate-cw',
            when: inProject,
            run: () => void restartLanguageServer()
          }
        ]
      : []),
    ...(showProblems
      ? [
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
          }
        ]
      : []),
    ...(showLanguageServerLog
      ? [
          {
            id: 'language.showLog',
            title: 'Show Language Server Log',
            category: 'View',
            icon: 'i-lucide-scroll-text',
            when: inProject,
            run: () => showLanguageServerLog()
          }
        ]
      : []),
    ...sidebarActions({
      toggle: toggleSidebarPane,
      isActive: options.isSidebarPaneActive ?? (id => sidebarContent() === id)
    }),
    ...(
      [
        [
          'work.toggleSidebar',
          'Toggle Primary Sidebar',
          options.toggleSidebar,
          'i-lucide-panel-left'
        ],
        [
          'work.toggleSecondarySidebar',
          'Toggle Secondary Sidebar',
          options.toggleSecondarySidebar,
          'i-lucide-panel-right'
        ]
      ] as const
    ).flatMap(([id, title, toggle, icon]) =>
      toggle
        ? [
            {
              id,
              title,
              icon,
              category: 'View',
              menuGroup: 'View',
              menuSection: 'Layout',
              when: inProject,
              run: toggle
            }
          ]
        : []
    )
  ]
}
