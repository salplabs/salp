import { Annotation } from '@codemirror/state'

/**
 * Marks a transaction that copies an edit made in another view of the same
 * document (a split pane). It is the user's edit, only arriving elsewhere, so
 * features that react to external replacements (reloads) ignore it.
 */
export const mirroredEdit = Annotation.define<boolean>()
