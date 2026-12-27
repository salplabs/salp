import type { IdeTab } from './ideTabs'
import type { FeatureTabEditorChoice } from './featureTabMenuTypes'
import { sameDocumentPath } from './documentIdentity'
import { tabGroupMemberPath } from './tabGroups'

/** Navigation projection never changes canonical save/history resource ownership. */
export function representedViewPaths(
  tab: IdeTab,
  resolve?: (tab: IdeTab) => readonly string[]
): readonly string[] {
  return [
    ...new Set(
      [
        tab.path,
        tabGroupMemberPath(tab),
        ...(tab.lifecycle?.sourcePaths?.(tab) ?? []),
        ...(resolve?.(tab) ?? [])
      ].filter(Boolean)
    )
  ]
}
export function viewRepresentsPath(
  tab: IdeTab,
  path: string,
  resolve?: (tab: IdeTab) => readonly string[]
): boolean {
  return representedViewPaths(tab, resolve).some(source => sameDocumentPath(source, path))
}
export function viewMatchesEditor(tab: IdeTab, editor: FeatureTabEditorChoice): boolean {
  return editor.viewIds
    ? editor.viewIds.includes(tab.id)
    : editor.editorKinds?.includes(tab.kind) === true
}
