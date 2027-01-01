import { defineEditor } from '~/workbench/editor/defineEditor'
import { createStructureTab, structureTitlePrefix } from '~/features/structure/structureContracts'
import { structureFileOpeners } from '~/features/structure/structureFileOpeners'

export const structureEditor = defineEditor({
  kind: 'structure',
  tab: {
    icon: 'i-lucide-blocks',
    titlePrefix: structureTitlePrefix,
    // A jigsaw definition opens as a preview of its assembly, but edits its files.
    editable: ({ mode, path }) => mode === 'edit' || !/\.mcstructure$/i.test(path),
    keepsSessionOnRename: true,
    view: ['mode'],
    restore: (input, { mode }) =>
      createStructureTab({ ...input, mode: mode === 'edit' ? 'edit' : 'preview' }),
    openDraft: draft =>
      draft.kind === 'binary' && /\.mcstructure$/i.test(draft.path)
        ? createStructureTab({ path: draft.path, mode: 'edit', preview: false })
        : null
  },
  openers: structureFileOpeners,
  keybindings: 'Structure',
  load: async () => (await import('./parts')).structureParts
})
