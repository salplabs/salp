import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { FeatureTabEditorChoice } from './featureTabMenuTypes'
import { sameDocumentPath } from './documentIdentity'
import type { TabDescriptions } from '~/workbench/tabs/tabs'

/** Navigation projection never changes canonical save/history resource ownership. */
export function representedViewPaths(
  descriptions: TabDescriptions,
  tab: EditorTab,
  resolve?: (tab: EditorTab) => readonly string[]
): readonly string[] {
  return [
    ...new Set(
      [
        tab.path,
        descriptions.tabGroupMemberPath(tab),
        ...descriptions.tabSourcePaths(tab),
        ...(resolve?.(tab) ?? [])
      ].filter(Boolean)
    )
  ]
}
export function viewRepresentsPath(
  descriptions: TabDescriptions,
  tab: EditorTab,
  path: string,
  resolve?: (tab: EditorTab) => readonly string[]
): boolean {
  return representedViewPaths(descriptions, tab, resolve).some(source =>
    sameDocumentPath(source, path)
  )
}
export function viewMatchesEditor(tab: EditorTab, editor: FeatureTabEditorChoice): boolean {
  return editor.viewIds ? editor.viewIds.includes(tab.id) : editor.editorKind === tab.kind
}
