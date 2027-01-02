import { createWorldTab, WORLD_DRAFT } from '../worldContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { worldFileOpeners } from '../worldFileOpeners'

export const worldEditor = defineEditor({
  paneLifetime: 'keep',
  kind: 'world',
  tab: {
    icon: 'i-lucide-globe',
    titlePrefix: 'World',
    editable: true,
    opensFolder: true,
    restore: createWorldTab,
    openDraft: draft =>
      draft.kind === 'session' && draft.type === WORLD_DRAFT
        ? createWorldTab({ path: draft.path })
        : null
  },
  openers: worldFileOpeners,
  keybindings: 'World',
  load: async () => (await import('./parts')).worldParts
})
