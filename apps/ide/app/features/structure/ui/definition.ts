import { fileCategory } from '~/files/editorDefaults'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { createStructureTab, structureTitlePrefix } from '../structureContracts'
import { isJigsaw, structureFileOpeners } from '../structureFileOpeners'

export const structureEditor = defineEditor({
  paneLifetime: 'keep',
  kind: 'structure',
  categories: [
    fileCategory('jigsaw', 'Jigsaw structures', 'puzzle', {
      order: 40,
      balanced: 'structure-preview',
      sample: { path: 'BP/worldgen/structures/sample.json', fileType: 'jigsawStructure' },
      matches: isJigsaw
    }),
    fileCategory('mcstructure', 'Structure files', 'boxes', {
      order: 40,
      balanced: 'structure-edit',
      binary: true,
      sample: { path: 'BP/structures/sample.mcstructure', fileType: 'mcstructure' },
      matches: structureFileOpeners[1]!.supports
    })
  ],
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
