import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { isReadonlyTab } from '~/workbench/resources/resourceAccess'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  isRecoveryPath,
  portableEditorTab,
  type PortableEditorTab,
  type SerializedEditorTab
} from './editorTabRecovery'
import { isSourceDocumentTab, titleFromPath, type EditorTab } from './editorTabs'
import type { TabDefinition } from '~/workbench/editor/tabDefinition'

export type TabDescriptions = ReturnType<typeof describeTabs>

export function describeTabs(tabDefinition: (kind: string) => TabDefinition | undefined) {
  function definitionOf({ kind }: EditorTab): TabDefinition {
    const definition = tabDefinition(kind)
    if (!definition) throw new Error('There is no editor of the kind ' + kind)
    return definition
  }

  const fieldOf = (tab: EditorTab, field: string) =>
    (tab as unknown as Record<string, unknown>)[field]

  const valueFor = <Value>(tab: EditorTab, value: Value | ((tab: EditorTab) => Value)): Value =>
    typeof value === 'function' ? (value as (tab: EditorTab) => Value)(tab) : value

  const tabIcon = (tab: EditorTab): string => valueFor(tab, definitionOf(tab).icon)

  const tabTitlePrefix = (tab: EditorTab): string | undefined =>
    valueFor(tab, definitionOf(tab).titlePrefix)

  const isReloadableTab = (tab: EditorTab): boolean =>
    valueFor(tab, definitionOf(tab).reloadable) === true

  const usesLanguageServer = (tab: EditorTab): boolean => definitionOf(tab).languageSource === true

  const keepsSessionOnRename = (tab: EditorTab): boolean =>
    definitionOf(tab).keepsSessionOnRename === true

  /** Whether the editor of the tab changes files, also if this one is only open for reading. */
  const editsFiles = (tab: EditorTab): boolean => valueFor(tab, definitionOf(tab).editable) === true

  const isEditableTab = (tab: EditorTab): boolean => !isReadonlyTab(tab) && editsFiles(tab)

  /** Two tabs with the same identity show the same. A tab gets another session when it changes. */
  function tabIdentity(tab: EditorTab): string {
    const { paths = [], view = [] } = definitionOf(tab)
    return JSON.stringify([
      tab.kind,
      normalizeDocumentPath(tab.path),
      ...paths.map(field => normalizeDocumentPath(String(fieldOf(tab, field) ?? ''))),
      ...view.map(field => fieldOf(tab, field) ?? null)
    ])
  }

  /** The files that the tab keeps open, as far as the tab itself knows them. */
  function tabSourcePaths(tab: EditorTab): string[] {
    const { keepsFile, paths = [] } = definitionOf(tab)
    if (keepsFile === false) return []
    return [
      tab.path,
      ...paths.map(field => fieldOf(tab, field) as string | null | undefined)
    ].filter(path => !!path) as string[]
  }

  /** The file that the tab stands for in a tab group, such as the animation of a model. */
  function tabGroupMemberPath(tab: EditorTab): string {
    const { memberPath } = definitionOf(tab)
    const shown = memberPath && (fieldOf(tab, memberPath) as string | null | undefined)
    return tab.groupMemberPath ?? shown ?? tab.path
  }

  /** Whether the tab moves with its file, and closes when that is deleted. */
  const followsFile = (tab: EditorTab): boolean => definitionOf(tab).followsFile !== false

  /** Whether opening the path of the tab shows its file again. */
  const reopensByPath = (tab: EditorTab): boolean =>
    !!tab.path && followsFile(tab) && !definitionOf(tab).opensFolder

  /** Changes all paths of a tab after a file or folder was moved. Returns whether it had any. */
  function moveTabPaths(tab: EditorTab, change: WorkspaceMove): boolean {
    if (!followsFile(tab)) return false
    const { paths = [] } = definitionOf(tab)
    function move(owner: object, field: string): boolean {
      const fields = owner as Record<string, string | null | undefined>
      const next = change.destination(fields[field] ?? '')
      if (next === undefined) return false
      fields[field] = next
      return true
    }
    const hasMoved = move(tab, 'path')
    if (hasMoved) {
      const prefix = tabTitlePrefix(tab)
      const name = titleFromPath(tab.path)
      tab.title = prefix ? `${prefix} · ${name}` : name
    }
    const others = paths.map(field => move(tab, field))
    const isMemberMoved = !!tab.groupMemberPath && move(tab, 'groupMemberPath')
    return hasMoved || isMemberMoved || others.includes(true)
  }
  /** Whether the tab opens again after a restart. */
  const isRestorable = (tab: EditorTab): boolean => !!tabDefinition(tab.kind)?.restore

  /** Creates a stored tab again. Its editor doesn't have to be loaded. */
  function restoredTab(stored: SerializedEditorTab): EditorTab | null {
    const { kind, id, path, title, preview } = stored
    const definition = typeof kind === 'string' ? tabDefinition(kind) : undefined
    const isPathless = definition?.keepsFile === false && path === ''
    if (!definition?.restore || typeof id !== 'string' || !id) return null
    if (!isPathless && !isRecoveryPath(path)) return null
    const tab: EditorTab | null = definition.restore(
      {
        id,
        path: path as string,
        ...(typeof title === 'string' ? { title } : {}),
        ...(typeof preview === 'boolean' ? { preview } : {})
      },
      stored
    )
    if (!tab) return null
    if (stored.readonly === true) tab.readonly = true
    if (isRecoveryPath(stored.groupMemberPath)) tab.groupMemberPath = stored.groupMemberPath
    return tab
  }

  /** What a saved group keeps of a tab, for every window and without unsaved work. */
  function portableTab(tab: EditorTab): PortableEditorTab {
    const definition = tabDefinition(tab.kind)
    if (!definition?.restore)
      throw new Error(`The ${tab.kind} view cannot be saved in a tab group.`)
    const { view = [], paths = [], saved } = definition
    const fields = tab as unknown as SerializedEditorTab
    const descriptor = portableEditorTab({
      ...Object.fromEntries([...view, ...paths].map(field => [field, fields[field] ?? null])),
      ...saved?.(tab),
      kind: tab.kind,
      path: tab.path,
      ...(tab.readonly ? { readonly: true } : {}),
      ...(isSourceDocumentTab(tab) ? { sourceDocument: true } : {})
    })
    if (!descriptor) throw new Error(`The ${tab.kind} view has data that cannot be saved.`)
    return descriptor
  }

  return {
    tabDefinition,
    definitionOf,
    tabIcon,
    tabTitlePrefix,
    isReloadableTab,
    usesLanguageServer,
    keepsSessionOnRename,
    editsFiles,
    isEditableTab,
    tabIdentity,
    tabSourcePaths,
    tabGroupMemberPath,
    followsFile,
    reopensByPath,
    moveTabPaths,
    isRestorable,
    restoredTab,
    portableTab
  }
}
