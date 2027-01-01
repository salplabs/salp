import type { FileOpenerDefinition } from '~/shared/fileOpeners'
import type { EditorDefinition, EditorParts } from '~/workbench/editor/defineEditor'
import { EditorCatalog, editorCatalog, installEditors } from '~/workbench/editor/editorCatalog'

/** Gives the app other editors. Returns what brings back those it had. */
export function replaceEditors(editors: readonly EditorDefinition[]) {
  const previous = editorCatalog()
  installEditors(new EditorCatalog(editors))
  return () => void installEditors(previous)
}

/** An editor that only opens files. */
export function openingEditor(
  id: string,
  opener: Pick<FileOpenerDefinition, 'label' | 'open'> & Partial<FileOpenerDefinition>,
  load?: () => Promise<unknown>,
  kind: EditorDefinition['kind'] = 'binary-probe'
): EditorDefinition {
  const parts = {} as EditorParts
  return {
    kind,
    openers: [{ id, actionId: id + '.open', icon: 'test', supports: () => true, ...opener }],
    ...(load ? { load: async () => (await load(), parts) } : { parts })
  }
}

type PaneParts = Pick<EditorParts, 'createPane'> | Pick<EditorParts, 'createText'>

/** Gives a kind of tab an editor with this pane. Returns what brings back its own. */
export function replacePane(kind: string, pane: PaneParts) {
  const editor = { kind, parts: { component: () => null, ...pane } } as unknown as EditorDefinition
  return replaceEditors([
    ...editorCatalog().definitions.filter(other => other.kind !== kind),
    editor
  ])
}
