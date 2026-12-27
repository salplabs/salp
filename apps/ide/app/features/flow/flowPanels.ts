import type { EditorPanelDescriptor, EditorPanelLayoutState } from '~/workbench/panels/editorPanels'
import { defineEditorPanels } from '~/workbench/panels/editorPanels'

export const FLOW_PANEL_DESCRIPTORS: readonly EditorPanelDescriptor[] = [
  {
    id: 'library',
    label: 'Flow library',
    icon: 'i-lucide-library',
    description: 'Add schema-backed components, events, and responses.',
    placement: 'left',
    defaultSize: 240,
    minSize: 190,
    maxSize: 420,
    location: 'tab-action-bar',
    collapsible: true,
    defaultOpen: true,
    mobile: true,
    mobileOrder: 0
  },
  {
    id: 'graph',
    label: 'Flow graph',
    icon: 'i-lucide-git-branch',
    description: 'Arrange entity components and control-flow connections.',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    flexible: true,
    action: false,
    defaultOpen: true,
    mobile: true,
    mobileOrder: 1
  },
  {
    id: 'inspector',
    label: 'Inspector',
    icon: 'i-lucide-sliders-horizontal',
    description: 'Edit the selected node, connection, or selection.',
    placement: 'right',
    defaultSize: 320,
    minSize: 260,
    maxSize: 560,
    location: 'tab-action-bar',
    collapsible: true,
    defaultOpen: true,
    mobile: true,
    mobileOrder: 2
  }
]

export const FLOW_PANELS = defineEditorPanels(FLOW_PANEL_DESCRIPTORS, {
  namespace: 'flow',
  category: 'Flow'
})

export function flowPanelLayoutState(
  saved?: Partial<EditorPanelLayoutState> | null
): EditorPanelLayoutState {
  return FLOW_PANELS.layoutState(saved)
}
