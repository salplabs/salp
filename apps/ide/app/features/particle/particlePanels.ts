import {
  defineEditorPanels,
  type EditorPanelDescriptor
} from '~/workbench/editorPanels/editorPanels'

/**
 * Particle Studio in Model Studio's positions and sizes: the stage in the
 * center, the Recipe where Model Studio has its Inspector, time at the bottom.
 * Both are open from the start: the effect is always the selection.
 */
export const PARTICLE_PANEL_DESCRIPTORS: readonly EditorPanelDescriptor[] = [
  {
    id: 'preview',
    label: 'Stage',
    icon: 'i-lucide-sparkles',
    description: 'The effect playing while you edit it.',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    action: false,
    mobile: true,
    mobileOrder: 0
  },
  {
    id: 'parts',
    label: 'Parts',
    icon: 'i-lucide-panel-left',
    description: 'The effects that play together: this one and those its events start.',
    placement: 'left',
    defaultSize: 260,
    minSize: 200,
    maxSize: 420,
    collapsible: true,
    // Once closed, a toggle on the studio's edge brings it back; the tab bar stays clear.
    location: 'activity-rail',
    action: false,
    mobile: true,
    mobileOrder: 3
  },
  {
    id: 'recipe',
    label: 'Recipe',
    icon: 'i-lucide-scroll-text',
    description: 'Everything the effect does, in the order a particle lives it.',
    placement: 'right',
    defaultSize: 300,
    minSize: 260,
    maxSize: 520,
    // Once closed, a toggle on the studio's edge brings it back; the tab bar stays clear.
    location: 'activity-rail',
    collapsible: true,
    defaultOpen: true,
    defaultKeybind: { key: 'i' },
    mobile: true,
    mobileOrder: 1
  },
  {
    id: 'timeline',
    label: 'Timeline',
    icon: 'i-lucide-timeline',
    description: 'The effect over time, and one particle from birth to death.',
    placement: 'bottom',
    defaultSize: 280,
    minSize: 160,
    maxSize: 720,
    // Once closed, a toggle on the studio's edge brings it back; the tab bar stays clear.
    location: 'activity-rail',
    collapsible: true,
    defaultOpen: true,
    defaultKeybind: { key: 't' },
    mobile: true,
    mobileOrder: 2
  }
]

/** The left stays empty until the effect starts others. */
export const particlePanelDescriptors = (linked: boolean) =>
  linked
    ? PARTICLE_PANEL_DESCRIPTORS
    : PARTICLE_PANEL_DESCRIPTORS.filter(panel => panel.id !== 'parts')

export const PARTICLE_PANELS = defineEditorPanels(PARTICLE_PANEL_DESCRIPTORS, {
  namespace: 'particle',
  category: 'Particle Studio'
})
