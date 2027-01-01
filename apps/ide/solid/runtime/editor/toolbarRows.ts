import { resolveEditorActionEntries } from '~/workbench/editor/editorActions'
import type { EditorGroup } from './group'

/** The groups of actions that the toolbar of an editor shows. */
export const toolbarRows = (group: Pick<EditorGroup, 'toolbar'>) =>
  group
    .toolbar()
    .map(group => ({
      ...group,
      entries: resolveEditorActionEntries(group).map((entry, index) => ({
        id: 'id' in entry ? entry.id : `${group.id}:${index}`,
        action: 'type' in entry ? undefined : entry
      }))
    }))
    .filter(({ entries }) => entries.length)
