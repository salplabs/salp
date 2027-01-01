import type { EditorPanelDescriptor } from '~/workbench/editorPanels/editorPanels'

type StudioPanelOptions = {
  /** Square block textures and flipbooks; only they animate in game. */
  canAnimate: boolean
  /** The texture has a texture set (normal, height, MER maps). */
  hasTextureSet: boolean
  /** A biome tint applies to this texture, exactly or simulated. */
  hasBiomeTint: boolean
}

/**
 * Texture Studio panels: the canvas in the centre, colors and layers on the
 * right, frames at the bottom for textures that can animate, and the
 * material and biome tint previews sharing a second column on the right.
 * Tool options live in the canvas tool rail; image actions are editor actions.
 */
export function studioPanelDescriptors(options: StudioPanelOptions): EditorPanelDescriptor[] {
  const descriptors: EditorPanelDescriptor[] = [
    {
      id: 'canvas',
      label: 'Canvas',
      icon: 'i-lucide-image',
      description: 'Paint the texture.',
      placement: 'center',
      defaultSize: 0,
      minSize: 0,
      maxSize: 0,
      action: false,
      mobile: true,
      mobileOrder: 0
    },
    {
      id: 'colors',
      label: 'Colors & layers',
      icon: 'i-lucide-palette',
      description: 'Pick colors, edit the palette and arrange layers.',
      placement: 'right',
      defaultSize: 264,
      minSize: 220,
      maxSize: 420,
      location: 'tab-action-bar',
      collapsible: true,
      defaultOpen: true,
      mobile: true,
      mobileOrder: 1
    },
    {
      id: 'material',
      label: 'Material',
      icon: 'i-lucide-boxes',
      description: 'Preview the texture set in 3D, pick the map to paint and edit the set.',
      placement: 'right',
      defaultSize: 300,
      minSize: 260,
      maxSize: 560,
      location: 'tab-action-bar',
      collapsible: true,
      exclusiveGroup: 'texture-preview',
      defaultOpen: options.hasTextureSet,
      // Without a set the panel only offers to create one; keep the canvas wide.
      empty: !options.hasTextureSet,
      mobile: true,
      mobileOrder: 3
    },
    {
      id: 'frames',
      label: 'Frames',
      icon: 'i-lucide-film',
      description: 'Flipbook frames, playback and onion skin.',
      placement: 'bottom',
      defaultSize: 96,
      minSize: 80,
      maxSize: 240,
      location: 'tab-action-bar',
      collapsible: true,
      defaultOpen: true,
      empty: !options.canAnimate,
      mobile: true,
      mobileOrder: 2
    }
  ]
  if (options.hasBiomeTint)
    descriptors.push({
      id: 'biomeTint',
      label: 'Biome tint',
      icon: 'i-lucide-leaf',
      description: 'Preview the texture with a biome color.',
      placement: 'right',
      defaultSize: 280,
      minSize: 240,
      maxSize: 480,
      location: 'tab-action-bar',
      collapsible: true,
      exclusiveGroup: 'texture-preview',
      defaultOpen: false,
      mobile: true,
      mobileOrder: 4
    })
  return descriptors
}
