import {
  createParticleEditTab,
  createParticlePreviewTab
} from '~/features/particle/particleContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import {
  particleEditFileOpener,
  particlePreviewFileOpener
} from '~/features/particle/particleFileOpeners'

const keybindings = 'Particle Studio'

export const particlePreviewEditor = defineEditor({
  kind: 'particle-preview',
  tab: {
    icon: 'i-lucide-sparkles',
    reloadable: true,
    restore: createParticlePreviewTab
  },
  openers: [particlePreviewFileOpener],
  keybindings,
  load: async () => (await import('./parts')).particlePreviewParts
})

export const particleEditEditor = defineEditor({
  kind: 'particle-edit',
  tab: {
    icon: 'i-lucide-sparkles',
    editable: true,
    languageSource: true,
    restore: createParticleEditTab
  },
  openers: [particleEditFileOpener],
  keybindings,
  load: async () => (await import('./parts')).particleEditParts
})
