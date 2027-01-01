import type { EditorDefinition } from './defineEditor'
import { EditorCatalog } from './editorCatalog'
import type { TabDefinition } from './tabDefinition'

let editors: readonly EditorDefinition[] = []
let tabs: ReadonlyMap<string, TabDefinition> = new Map()

/** `features/editors.ts` lists the editors here, because the workbench doesn't import features. */
export function provideEditors(definitions: readonly EditorDefinition[]): void {
  editors = definitions
  tabs = new Map(definitions.map(({ kind, tab }) => [kind, tab]))
}

/** The editors of one window, which loads their code itself. */
export const createWindowEditors = () => new EditorCatalog(editors)

/** What is known about the tabs of a kind without the code of its editor. */
export const tabDefinition = (kind: string) => tabs.get(kind)
