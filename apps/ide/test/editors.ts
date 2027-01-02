import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { beforeAll } from 'vitest'
import type { FileOpenerDefinition } from '~/files/fileOpeners'
import type { EditorDefinition, EditorParts } from '~/workbench/editor/defineEditor'
import { EditorCatalog } from '~/workbench/editor/editorCatalog'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { TabDefinition } from '~/workbench/editor/tabDefinition'

let current: EditorCatalog
export const editorCatalog = () => current
export function installEditors(definitions: readonly EditorDefinition[]): EditorCatalog {
  return (current = new EditorCatalog(definitions))
}

/** Gives the app these editors in place of its openers. Returns what brings back those it had. */
export function replaceEditors(editors: readonly EditorDefinition[]) {
  const previous = editorCatalog()
  const kinds = new Set(editors.map(({ kind }) => kind))
  // The workbench can still show the tabs of the others.
  const others = previous.definitions.filter(({ kind }) => !kinds.has(kind))
  installEditors([...editors, ...others.map(other => ({ ...other, openers: [] }))])
  return () => void installEditors(previous.definitions)
}

/** Adds an editor to those of the app, for all tests of the file. Most need only its tabs. */
export function installEditor<Kind extends EditorTab['kind']>(
  kind: Kind,
  tab: TabDefinition<Extract<EditorTab, { kind: Kind }>>,
  session?: SessionDefinition
): void {
  const editor: EditorDefinition = {
    kind,
    paneLifetime: 'shared',
    tab,
    parts: { session } as EditorParts
  }
  beforeAll(async () => {
    const restore = replaceEditors([...editorCatalog().definitions, editor])
    const catalog = editorCatalog()
    await Promise.all(catalog.definitions.map(other => catalog.ensure(other.kind)))
    return restore
  })
}

const tabOf = (kind: string): TabDefinition =>
  editorCatalog().tabs.tabDefinition(kind) ?? { icon: 'test' }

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
    paneLifetime: 'shared',
    tab: tabOf(kind),
    openers: [{ id, actionId: id + '.open', icon: 'test', supports: () => true, ...opener }],
    ...(load ? { load: async () => (await load(), parts) } : { parts })
  }
}

export type PaneParts<Tab extends EditorTab> =
  | Pick<EditorParts<Tab>, 'createPane'>
  | Pick<EditorParts<Tab>, 'createText'>

/** A pane test supplies the same component and model factory for each session. */
export function paneEditors<Tab extends EditorTab>(pane: PaneParts<Tab>) {
  const parts = { component: () => null, ...pane } as unknown as EditorParts
  return { parts: () => parts }
}
