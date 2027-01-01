import type { EditorPanelDescriptor } from '~/workbench/editorPanels/editorPanels'

/**
 * What the artist is working on: the model's shape, its look (textures and
 * render rules), its motion (clips), its behaviour (controllers), the
 * entity's own settings, its scripts or its effects. Picking something in
 * Parts sets it; the inspector and the dock follow it.
 */
export type StudioFocus =
  | 'model'
  | 'look'
  | 'motion'
  | 'behaviour'
  | 'entity'
  | 'scripts'
  | 'effects'

/** One fixed layout: Parts, the viewport, an inspector following the selection, and a dock for time. */
export const MODEL_PANEL_DESCRIPTORS: readonly EditorPanelDescriptor[] = [
  {
    id: 'preview',
    label: 'Preview',
    icon: 'i-lucide-eye',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    action: false,
    description: 'The model, as the game draws it.',
    mobile: true,
    mobileOrder: 0
  },
  {
    id: 'parts',
    label: 'Parts',
    icon: 'i-lucide-panel-left',
    description: 'Everything the model is made of: its shape, look, motion and behaviour.',
    placement: 'left',
    defaultSize: 260,
    minSize: 200,
    maxSize: 420,
    collapsible: true,
    // Once closed, a toggle on the studio's edge brings it back; the tab bar stays clear.
    location: 'activity-rail',
    action: false,
    mobile: true,
    mobileOrder: 1
  },
  {
    id: 'inspector',
    label: 'Inspector',
    icon: 'i-lucide-panel-right',
    description: 'Edit what is selected.',
    placement: 'right',
    defaultSize: 300,
    minSize: 260,
    maxSize: 520,
    collapsible: true,
    // Empty until something is picked; Parts opens it on selection.
    defaultOpen: false,
    // It also points the brush at the texture of the picked face.
    worksClosed: true,
    // Once closed, a toggle on the studio's edge brings it back; the tab bar stays clear.
    location: 'activity-rail',
    action: false,
    mobile: true,
    mobileOrder: 2
  },
  {
    id: 'dock',
    label: 'Timeline',
    icon: 'i-lucide-timeline',
    description: "A clip's keyframes, or a controller's states.",
    placement: 'bottom',
    defaultSize: 280,
    minSize: 160,
    maxSize: 720,
    collapsible: false,
    defaultOpen: false,
    action: false,
    mobile: true,
    mobileOrder: 3
  }
]
