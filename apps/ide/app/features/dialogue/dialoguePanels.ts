import {
  defineEditorPanels,
  type EditorPanelDescriptor
} from '~/workbench/editorPanels/editorPanels'

/**
 * Dialogue Studio follows the shared studio layout: scenes on the left, the
 * in-game preview in the centre, the scene editor on the right and a map of
 * scene links at the bottom. Source editing stays in the regular text editor
 * and is exposed through the tab action bar's Open Source File action.
 */
export const DIALOGUE_PANEL_DESCRIPTORS: readonly EditorPanelDescriptor[] = [
  {
    id: 'scenes',
    label: 'Scenes',
    icon: 'i-lucide-messages-square',
    description: 'Navigate the scenes in this Bedrock dialogue file.',
    placement: 'left',
    defaultSize: 232,
    minSize: 180,
    maxSize: 420,
    location: 'tab-action-bar',
    collapsible: true,
    defaultOpen: true,
    defaultKeybind: { key: 'e' },
    mobile: true,
    mobileOrder: 0
  },
  {
    id: 'preview',
    label: 'Preview',
    icon: 'i-lucide-eye',
    description: 'Preview the active scene as players see it.',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    action: false,
    mobile: true,
    mobileOrder: 2
  },
  {
    id: 'inspector',
    label: 'Scene Editor',
    icon: 'i-lucide-square-pen',
    description: 'Edit the active scene, choices, and diagnostics.',
    placement: 'right',
    defaultSize: 360,
    minSize: 300,
    maxSize: 560,
    location: 'tab-action-bar',
    collapsible: true,
    defaultOpen: true,
    defaultKeybind: { key: 'i' },
    mobile: true,
    mobileOrder: 1
  },
  {
    id: 'map',
    label: 'Scene Map',
    icon: 'i-lucide-git-fork',
    description: 'See how choices link scenes together.',
    placement: 'bottom',
    defaultSize: 220,
    minSize: 140,
    maxSize: 520,
    location: 'tab-action-bar',
    collapsible: true,
    defaultOpen: true,
    defaultKeybind: { key: 'm' },
    mobile: true,
    mobileOrder: 3
  }
]

export const DIALOGUE_PANELS = defineEditorPanels(DIALOGUE_PANEL_DESCRIPTORS, {
  namespace: 'dialogue',
  category: 'Dialogue Studio'
})
