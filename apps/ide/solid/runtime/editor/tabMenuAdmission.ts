import type { IdeTab } from '../../../app/workbench/editor/ideTabs'
import type { IdeMenuSections } from '../../../app/utils/contextMenu'
import { featureMenuActionSignature } from '../../editor/featureMenuModel'
import type { EditorMenuItem } from '../../editor/contracts'
import type { createEditorChrome } from './chrome'

type Admission = {
  tabId: string
  view: string
  editorGroup: string
  tabGroup: string | null
  header: boolean
  prefix: string
  actions: EditorMenuItem[][]
}
type Options = {
  chrome: ReturnType<typeof createEditorChrome>
  tab: (id: string) => IdeTab | undefined
  editorGroup: () => { id: string; tabIds: string[] }
  tabGroup: (tab: IdeTab) => string | null
  identity: (tab: IdeTab) => string
  items: (tab: IdeTab, header: boolean) => IdeMenuSections
  open: () => boolean
}

/** A closed popup is not authority to run an old canonical command. */
export function createTabMenuAdmission(options: Options) {
  let admission: Admission | null = null
  const capture = (target: IdeTab, header: boolean) => {
    const tabGroup = options.tabGroup(target)
    const prefix = `tab:${target.id}:${header ? (tabGroup ?? 'group') : 'tab'}`
    const actions = options.chrome.menu(options.items(target, header), prefix)
    admission = {
      tabId: target.id,
      view: options.identity(target),
      editorGroup: options.editorGroup().id,
      tabGroup,
      header,
      prefix,
      actions
    }
    return actions
  }
  const dispatch = (id: string) => {
    if (!id.startsWith('tab:')) return options.chrome.runMenu(id)
    const captured = admission
    if (!captured || !id.startsWith(`${captured.prefix}:`)) return
    admission = null
    const target = options.tab(captured.tabId)
    const group = options.editorGroup()
    if (
      !target ||
      options.open() ||
      group.id !== captured.editorGroup ||
      !group.tabIds.includes(target.id) ||
      options.identity(target) !== captured.view ||
      options.tabGroup(target) !== captured.tabGroup
    )
      return
    const signature = featureMenuActionSignature(captured.actions, id)
    if (!signature) return
    const sections = options.items(target, captured.header)
    const current = options.chrome.menu(sections, captured.prefix, false)
    if (featureMenuActionSignature(current, id) !== signature) return
    options.chrome.menu(sections, captured.prefix)
    return options.chrome.runMenu(id)
  }
  return { capture, dispatch }
}
