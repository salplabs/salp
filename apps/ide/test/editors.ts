import { beforeAll } from 'vitest'
import type { FileOpenerDefinition } from '~/files/fileOpeners'
import type { EditorDefinition, EditorParts } from '~/workbench/editor/defineEditor'
import { EditorCatalog, editorCatalog, installEditors } from '~/workbench/editor/editorCatalog'
import type { IdeTab } from '~/workbench/tabs/ideTabs'
import type { TabDefinition } from '~/workbench/editor/tabDefinition'

/** Gives the app these editors in place of its openers. Returns what brings back those it had. */
export function replaceEditors(editors: readonly EditorDefinition[]) {
  const previous = editorCatalog()
  const kinds = new Set(editors.map(({ kind }) => kind))
  // The workbench can still show the tabs of the others.
  const others = previous.definitions.filter(({ kind }) => !kinds.has(kind))
  installEditors(
    new EditorCatalog([...editors, ...others.map(other => ({ ...other, openers: [] }))])
  )
  return () => void installEditors(previous)
}

/** Adds an editor to those of the app, for all tests of the file. Most need only its tabs. */
export function installEditor<Kind extends IdeTab['kind']>(
  kind: Kind,
  tab: TabDefinition<Extract<IdeTab, { kind: Kind }>>
): void {
  const editor: EditorDefinition = { kind, tab, parts: {} as EditorParts }
  beforeAll(async () => {
    const restore = replaceEditors([...editorCatalog().definitions, editor])
    const catalog = editorCatalog()
    await Promise.all(catalog.definitions.map(other => catalog.ensure(other.kind)))
    return restore
  })
}

const tabOf = (kind: string): TabDefinition =>
  editorCatalog().definitions.find(editor => editor.kind === kind)?.tab ?? { icon: 'test' }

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
    tab: tabOf(kind),
    openers: [{ id, actionId: id + '.open', icon: 'test', supports: () => true, ...opener }],
    ...(load ? { load: async () => (await load(), parts) } : { parts })
  }
}

export type PaneParts<Tab extends IdeTab> =
  | Pick<EditorParts<Tab>, 'createPane'>
  | Pick<EditorParts<Tab>, 'createText'>

/** Gives a kind of tab an editor with this pane. Returns what brings back its own. */
export function replacePane<Tab extends IdeTab>(kind: string, pane: PaneParts<Tab>) {
  const parts = { component: () => null, ...pane } as unknown as EditorParts
  const others = editorCatalog().definitions.filter(other => other.kind !== kind)
  return replaceEditors([...others, { kind, tab: tabOf(kind), parts } as EditorDefinition])
}
