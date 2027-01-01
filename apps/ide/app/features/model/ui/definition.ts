import { createModelEditTab, createModelPreviewTab } from '~/features/model/modelContracts'
import { isRecoveryPath } from '~/workbench/editor/editorTabRecovery'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { modelFileOpeners } from '~/features/model/modelFileOpeners'

const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null)
const keybindings = 'Model Studio'

export const modelPreviewEditor = defineEditor({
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
  kind: 'model-edit',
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
        animateLaunchId: Number.isFinite(animateLaunchId) ? (animateLaunchId as number) : undefined
      })
  },
  openers: modelFileOpeners,
  keybindings,
  load: async () => (await import('./parts')).modelEditParts
})
