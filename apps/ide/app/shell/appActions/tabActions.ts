import type { ActionKeybind, IdeAction } from '~/utils/actions'
import type { EditorTabCommand } from '~/workbench/editor/tabCommands'
import { editorAvailable, type ActiveEditorOptions } from './activeEditor'

/**
 * A browser tab keeps Mod+W and Mod+PageUp/PageDown for its own tab strip and never
 * delivers them to the page. The desktop shell and installed app windows have no tab
 * strip and pass them through, so only a plain browser tab needs the Alt variants.
 */
export function browserTabReservesTabKeys(runtimeKind: string | undefined): boolean {
  if (runtimeKind === 'tauri') return false
  if (typeof matchMedia !== 'function') return true
  return !['standalone', 'minimal-ui', 'window-controls-overlay'].some(
    mode => matchMedia(`(display-mode: ${mode})`).matches
  )
}

const tabKeybind = (key: string, browserReservesTabKeys: boolean): ActionKeybind => ({
  key,
  primary: true,
  alt: browserReservesTabKeys
})

const tabCommandAction = (
  options: ActiveEditorOptions,
  id: string,
  command: EditorTabCommand,
  action: Pick<
    IdeAction,
    'title' | 'icon' | 'defaultKeybind' | 'category' | 'menuGroup' | 'menuSection' | 'keywords'
  >
): IdeAction => ({
  ...action,
  id,
  when: editorAvailable(options),
  disabled: () => !options.editor()?.canRunTabCommand?.(command),
  run: () => {
    options.editor()?.runTabCommand?.(command)
  }
})

export const closeTabActions = (
  options: ActiveEditorOptions,
  browserReservesTabKeys: boolean
): IdeAction[] =>
  (
    [
      [
        'work.closeTab',
        'close',
        'Close Tab',
        'i-lucide-x',
        tabKeybind('w', browserReservesTabKeys)
      ],
      ['work.closeOtherTabs', 'closeOthers', 'Close Other Tabs', 'i-lucide-copy-x'],
      [
        'work.closeAllTabs',
        'closeAll',
        'Close All Tabs',
        'i-lucide-list-x',
        browserReservesTabKeys ? undefined : { key: 'w', primary: true, alt: true }
      ]
    ] as const
  ).map(([id, command, title, icon, defaultKeybind]) =>
    tabCommandAction(options, id, command, {
      title,
      icon,
      defaultKeybind,
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Close',
      keywords: ['tab', 'editor', 'close']
    })
  )

export const switchTabActions = (
  options: ActiveEditorOptions,
  browserReservesTabKeys: boolean
): IdeAction[] =>
  (
    [
      ['work.nextTab', 'next', 'Next Tab', 'i-lucide-chevron-right', 'PageDown'],
      ['work.previousTab', 'previous', 'Previous Tab', 'i-lucide-chevron-left', 'PageUp']
    ] as const
  ).map(([id, command, title, icon, key]) =>
    tabCommandAction(options, id, command, {
      title,
      icon,
      defaultKeybind: tabKeybind(key, browserReservesTabKeys),
      category: 'View',
      menuGroup: 'View',
      menuSection: 'Navigation',
      keywords: ['tab', 'editor', 'switch', 'cycle']
    })
  )
