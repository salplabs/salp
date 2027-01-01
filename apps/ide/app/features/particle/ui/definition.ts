import { fileCategory } from '~/files/editorDefaults'
import { createParticleEditTab, createParticlePreviewTab } from '../particleContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { particleEditFileOpener, particlePreviewFileOpener } from '../particleFileOpeners'

const keybindings = 'Particle Studio'

export const particlePreviewEditor = defineEditor({
  paneLifetime: 'keep',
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
  paneLifetime: 'keep',
  kind: 'particle-edit',
  categories: [
    fileCategory('particle', 'Particles', 'sparkles', {
      order: 10,
      balanced: particleEditFileOpener.id,
      matches: particleEditFileOpener.supports
    })
  ],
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
