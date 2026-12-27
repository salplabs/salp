/** Capabilities shared by the World and Structure feature panes. */
export type VoxelStudioCapabilities = {
  tool?: () => 'select' | 'pencil' | 'brush' | 'line' | 'shape' | 'fill' | 'extrude' | 'pick'
  setTool?: (
    tool: 'select' | 'pencil' | 'brush' | 'line' | 'shape' | 'fill' | 'extrude' | 'pick'
  ) => void
  view?: () => 'perspective' | 'top' | 'front' | 'side'
  setView?: (view: 'perspective' | 'top' | 'front' | 'side') => void
  editable?: () => boolean
  grid?: () => boolean
  toggleGrid?: () => void
  frame?: () => void
  frameSelection?: () => void
  openBlocks?: () => void
  /** Structures only. */
  layer?: () => 'primary' | 'secondary'
  selectLayer?: (layer: 'primary' | 'secondary') => void
  focusViewport?: () => void
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    voxel?: VoxelStudioCapabilities
  }
}
