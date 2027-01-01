import { defineEditor } from '~/workbench/editor/defineEditor'
import {
  particleEditFileOpener,
  particlePreviewFileOpener
} from '~/features/particle/particleFileOpeners'

const keybindings = 'Particle Studio'

export const particlePreviewEditor = defineEditor({
  kind: 'particle-preview',
  openers: [particlePreviewFileOpener],
  keybindings,
  load: async () => (await import('./parts')).particlePreviewParts
})

export const particleEditEditor = defineEditor({
  kind: 'particle-edit',
  openers: [particleEditFileOpener],
  keybindings,
  load: async () => (await import('./parts')).particleEditParts
})
