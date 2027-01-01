import { isReadonlyTab } from '~/workbench/resources/resourceAccess'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { titleFromPath, type IdeTab } from './ideTabs'
import type { TabDefinition } from '~/workbench/editor/tabDefinition'

export function definitionOf({ kind }: IdeTab): TabDefinition {
  const definition = editorCatalog().tab(kind)
  if (!definition) throw new Error('There is no editor of the kind ' + kind)
  return definition
}

const fieldOf = (tab: IdeTab, field: string) => (tab as unknown as Record<string, unknown>)[field]

const valueFor = <Value>(tab: IdeTab, value: Value | ((tab: IdeTab) => Value)): Value =>
  typeof value === 'function' ? (value as (tab: IdeTab) => Value)(tab) : value

export const tabIcon = (tab: IdeTab): string => valueFor(tab, definitionOf(tab).icon)

export const tabTitlePrefix = (tab: IdeTab): string | undefined =>
  valueFor(tab, definitionOf(tab).titlePrefix)

export const isReloadableTab = (tab: IdeTab): boolean =>
  valueFor(tab, definitionOf(tab).reloadable) === true

export const usesLanguageServer = (tab: IdeTab): boolean =>
  definitionOf(tab).languageSource === true

export const keepsSessionOnRename = (tab: IdeTab): boolean =>
  definitionOf(tab).keepsSessionOnRename === true

/** Whether the editor of the tab changes files, also if this one is only open for reading. */
export const editsFiles = (tab: IdeTab): boolean =>
  valueFor(tab, definitionOf(tab).editable) === true

export const isEditableTab = (tab: IdeTab): boolean => !isReadonlyTab(tab) && editsFiles(tab)

/** Two tabs with the same identity show the same. A tab gets another session when it changes. */
export function tabIdentity(tab: IdeTab): string {
  const { paths = [], view = [] } = definitionOf(tab)
  return JSON.stringify([
    tab.kind,
    normalizeDocumentPath(tab.path),
    ...paths.map(field => normalizeDocumentPath(String(fieldOf(tab, field) ?? ''))),
    ...view.map(field => fieldOf(tab, field) ?? null)
  ])
}

/** The files that the tab keeps open, as far as the tab itself knows them. */
export function tabSourcePaths(tab: IdeTab): string[] {
  const { keepsFile, paths = [] } = definitionOf(tab)
  if (keepsFile === false) return []
  return [tab.path, ...paths.map(field => fieldOf(tab, field) as string | null | undefined)].filter(
    path => !!path
  ) as string[]
}

/** The file that the tab stands for in a tab group, such as the animation of a model. */
export function tabGroupMemberPath(tab: IdeTab): string {
  const { memberPath } = definitionOf(tab)
  const shown = memberPath && (fieldOf(tab, memberPath) as string | null | undefined)
  return tab.groupMemberPath ?? shown ?? tab.path
}

/** Whether the tab moves with its file, and closes when that is deleted. */
export const followsFile = (tab: IdeTab): boolean => definitionOf(tab).followsFile !== false

/** Changes all paths of a tab after a file or folder was moved. Returns whether it had any. */
export function moveTabPaths(tab: IdeTab, from: string, to: string): boolean {
  if (!followsFile(tab)) return false
  const { paths = [] } = definitionOf(tab)
  function move(owner: object, field: string): boolean {
    const fields = owner as Record<string, string | null | undefined>
    const suffix = documentPathSuffix(fields[field] ?? '', from)
    if (suffix === null) return false
    fields[field] = to + suffix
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
