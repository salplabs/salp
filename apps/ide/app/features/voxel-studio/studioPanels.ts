import {
  createEditorPanelLayoutState,
  defineEditorPanels,
  type EditorPanelActionState,
  type EditorPanelDescriptor,
  type EditorPanelLayoutState
} from '~/workbench/panels/editorPanels'

const VIEWPORT: EditorPanelDescriptor = {
  id: 'preview',
  label: 'Viewport',
  icon: 'i-lucide-box',
  placement: 'center',
  defaultSize: 0,
  minSize: 0,
  maxSize: 0,
  action: false,
  mobile: true,
  mobileOrder: 0
}
const LEFT = {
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
} as const
const INSPECTOR: EditorPanelDescriptor = {
  id: 'inspector',
  label: 'Inspector',
  icon: 'i-lucide-panel-right',
  placement: 'right',
  defaultSize: 300,
  minSize: 260,
  maxSize: 520,
  collapsible: true,
  location: 'activity-rail',
  action: false,
  mobile: true,
  mobileOrder: 2
}

/** Model Studio's positions and sizes: what to build with, the viewport, and an inspector. */
export const VOXEL_STUDIO_PANEL_DESCRIPTORS: readonly EditorPanelDescriptor[] = [
  VIEWPORT,
  {
    ...LEFT,
    id: 'blocks',
    label: 'Blocks',
    icon: 'i-lucide-boxes',
    description: 'The blocks to build with.'
  },
  { ...INSPECTOR, description: 'The selection, the size and the history.' }
]

/** The same for a jigsaw: its pools and pieces on the left, and what is picked on the right. */
export const JIGSAW_PANEL_DESCRIPTORS: readonly EditorPanelDescriptor[] = [
  VIEWPORT,
  {
    ...LEFT,
    id: 'parts',
    label: 'Parts',
    icon: 'i-lucide-panel-left',
    description: 'Everything the structure is made of: where it spawns, its pools and pieces.'
  },
  { ...INSPECTOR, description: 'Edit what is selected.' }
]

/** A file that defines nothing yet has no parts; setting it up fills the inspector. */
export const jigsawPanelDescriptors = (defined: boolean) =>
  defined
    ? JIGSAW_PANEL_DESCRIPTORS
    : JIGSAW_PANEL_DESCRIPTORS.filter(panel => panel.id !== 'parts')

export function voxelStudioPanelState(
  saved?: Partial<EditorPanelLayoutState> | null
): EditorPanelActionState {
  return createEditorPanelLayoutState(VOXEL_STUDIO_PANEL_DESCRIPTORS, saved)
}

export const VOXEL_STUDIO_PANELS = {
  world: defineEditorPanels(VOXEL_STUDIO_PANEL_DESCRIPTORS, {
    namespace: 'world',
    category: 'World'
  }),
  structure: defineEditorPanels(VOXEL_STUDIO_PANEL_DESCRIPTORS, {
    namespace: 'structure',
    category: 'Structure'
  }),
  jigsaw: defineEditorPanels(JIGSAW_PANEL_DESCRIPTORS, {
    namespace: 'structure',
    category: 'Structure'
  })
} as const
