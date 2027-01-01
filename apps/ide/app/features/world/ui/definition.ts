import { createWorldTab, WORLD_DRAFT } from '~/features/world/worldContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { worldFileOpeners } from '~/features/world/worldFileOpeners'

export const worldEditor = defineEditor({
  kind: 'world',
  tab: {
    icon: 'i-lucide-globe',
    titlePrefix: 'World',
    editable: true,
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
