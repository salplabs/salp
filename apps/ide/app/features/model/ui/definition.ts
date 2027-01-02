import { fileCategory } from '~/files/editorDefaults'
import { createModelEditTab, createModelPreviewTab } from '../modelContracts'
import { isRecoveryPath } from '~/workbench/tabs/editorTabRecovery'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { modelFileOpeners } from '../modelFileOpeners'

const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null)
const keybindings = 'Model Studio'

export const modelPreviewEditor = defineEditor({
  paneLifetime: 'keep',
  kind: 'model-preview',
  tab: {
    icon: 'i-lucide-box',
    reloadable: true,
    keepsSessionOnRename: true,
    view: ['seedIdentifier'],
    restore: (input, { seedIdentifier }) =>
      createModelPreviewTab({ ...input, seedIdentifier: stringOrNull(seedIdentifier) })
  },
  keybindings,
  load: async () => (await import('./parts')).modelPreviewParts
})

export const modelEditEditor = defineEditor({
  paneLifetime: 'keep',
  kind: 'model-edit',
  categories: [
    fileCategory('geometry', 'Models', 'box', { balanced: 'model-edit' }),
    fileCategory('clientAnimation', 'Animations', 'film', { balanced: 'animation' }),
    fileCategory('clientEntity', 'Client entities', 'user-round', { artist: 'model-edit' }),
    fileCategory('attachable', 'Attachables', 'sword', { artist: 'model-edit' })
  ],
  tab: {
    icon: 'i-lucide-box',
    editable: true,
    keepsSessionOnRename: true,
    paths: ['animationPath'],
    view: ['seedIdentifier'],
    memberPath: 'animationPath',
    saved: ({ animationPath }) => ({ initialTool: animationPath ? 'animate' : null }),
    restore: (input, { seedIdentifier, animationPath, initialTool, animateLaunchId }) =>
      createModelEditTab({
        ...input,
        seedIdentifier: stringOrNull(seedIdentifier),
        animationPath: isRecoveryPath(animationPath) ? animationPath : null,
        initialTool: initialTool === 'animate' ? initialTool : null,
        animateLaunchId:
          typeof animateLaunchId === 'number' && Number.isFinite(animateLaunchId)
            ? animateLaunchId
            : undefined
      })
  },
  openers: modelFileOpeners,
  keybindings,
  load: async () => (await import('./parts')).modelEditParts
})
