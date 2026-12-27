import { defineEditorPanels, type EditorPanelDescriptor } from '~/workbench/panels/editorPanels'

/**
 * The Visual Editor's outline sits beside the focused group. Both are editor
 * panels, so resizing, collapsing, the action-bar toggle and the mobile
 * switcher come from the shared panel host.
 */
export const JSON_FORM_PANEL_DESCRIPTORS: readonly EditorPanelDescriptor[] = [
  {
    id: 'outline',
    label: 'Outline',
    icon: 'i-lucide-list-tree',
    description: 'Move between the groups and lists in this file.',
    placement: 'inline',
    defaultSize: 240,
    minSize: 180,
    maxSize: 420,
    desktopOrder: 0,
    location: 'tab-action-bar',
    collapsible: true,
    defaultOpen: true,
    mobile: true,
    mobileOrder: 1
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: 'i-lucide-sliders-horizontal',
    description: 'Edit the settings of the focused group.',
    placement: 'inline',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    desktopOrder: 1,
    flexible: true,
    action: false,
    defaultOpen: true,
    mobile: true,
    mobileOrder: 0
  }
]

export const JSON_FORM_PANELS = defineEditorPanels(JSON_FORM_PANEL_DESCRIPTORS, {
  namespace: 'jsonForm',
  category: 'Visual Editor'
})
