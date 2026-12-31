import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import { TEXTURE_KEYBINDS } from './textureKeybinds'
import type { EditorAction, EditorActionGroup } from '~/workbench/editor/editorActions'
import {
  createEditorPanelActionGroup,
  type EditorPanelActionState
} from '~/workbench/panels/editorPanels'
import { studioPanelDescriptors } from './studio/studioPanels'
import type { TgaViewMode } from '@salplabs/editor-texture'

export type TextureActionState = {
  /** The studio's active tool (`pencil`, `marquee`, …). */
  tool: string
  hasSelection: boolean
  clipboardReady: boolean
  showGrid?: boolean
  tilePreview?: boolean
  hasAnimation?: boolean
  hasTextureSet?: boolean
  /** A biome tint applies to the texture, so its preview panel is offered. */
  hasBiomeTint?: boolean
  /** The TGA layer shown; absent for textures that are not TGA. */
  tgaView?: TgaViewMode | null
  panels?: EditorPanelActionState
}

const TGA_VIEWS: readonly (readonly [TgaViewMode, string, string])[] = [
  ['all', 'Show all TGA layers', 'i-lucide-layers-2'],
  ['normal', 'Show normal TGA layer', 'i-lucide-layers'],
  ['colorable', 'Show colorable TGA layer', 'i-lucide-paintbrush']
]

export function createTextureEditorActions(
  state: TextureActionState | null,
  image: EditorPaneHandle | null
): EditorActionGroup[] {
  /** `id` keeps the action ids (and their custom keybindings) from before the studio's tool names. */
  const tool = (
    id: string,
    name: string,
    title: string,
    icon: string,
    keybind: { key: string; shift?: boolean }
  ): EditorAction => ({
    id: `texture.tool.${id}`,
    title,
    icon,
    category: 'Texture Studio',
    defaultKeybind: keybind,
    control: 'toggle',
    // Paint tools live on the canvas tool rail; they stay commands with shortcuts.
    surfaces: { tabBar: false },
    pressed: () => state?.tool === name,
    run: image ? () => image.capabilities?.texture?.setTool?.(name) : undefined
  })

  const groups: EditorActionGroup[] = [
    {
      id: 'texture.tools',
      label: 'Texture Studio',
      actions: [
        tool('brush', 'pencil', 'Pencil', 'i-lucide-pencil', { key: 'b' }),
        tool('eraser', 'eraser', 'Eraser', 'i-lucide-eraser', { key: 'e' }),
        tool('bucket', 'bucket', 'Fill', 'i-lucide-paint-bucket', { key: 'g' }),
        tool('gradient', 'gradient', 'Gradient', 'i-lucide-blend', { key: 'g', shift: true }),
        tool('pipette', 'pick', 'Pick color', 'i-lucide-pipette', { key: 'i' }),
        tool('line', 'line', 'Line', 'i-lucide-minus', { key: 'l' }),
        tool('rectangle', 'rectangle', 'Rectangle', 'i-lucide-square', { key: 'u' }),
        tool('ellipse', 'ellipse', 'Ellipse', 'i-lucide-circle', { key: 'o' }),
        tool('select', 'marquee', 'Rectangle select', 'i-lucide-square-dashed', { key: 'm' }),
        tool('lasso', 'lasso', 'Lasso', 'i-lucide-lasso', { key: 'q' }),
        tool('wand', 'wand', 'Magic wand', 'i-lucide-wand-sparkles', { key: 'w' }),
        tool('move', 'move', 'Move', 'i-lucide-move', { key: 'v' })
      ]
    },
    {
      id: 'texture.selection',
      label: 'Texture Studio',
      actions: [
        {
          id: 'texture.copy',
          title: 'Copy selection',
          icon: 'i-lucide-copy',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: TEXTURE_KEYBINDS.copy,
          disabled: () => !state?.hasSelection,
          run: image
            ? () => {
                void image.capabilities?.texture?.copySelection?.()
              }
            : undefined
        },
        {
          id: 'texture.cut',
          title: 'Cut selection',
          icon: 'i-lucide-scissors',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: TEXTURE_KEYBINDS.cut,
          disabled: () => !state?.hasSelection,
          run: image
            ? () => {
                void image.capabilities?.texture?.cutSelection?.()
              }
            : undefined
        },
        {
          id: 'texture.paste',
          title: 'Paste selection',
          icon: 'i-lucide-clipboard-paste',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: TEXTURE_KEYBINDS.paste,
          disabled: () => !state?.clipboardReady,
          run: image
            ? () => {
                void image.capabilities?.texture?.pasteClipboard?.()
              }
            : undefined
        },
        {
          id: 'texture.selectAll',
          title: 'Select all',
          icon: 'i-lucide-square-dashed-mouse-pointer',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: TEXTURE_KEYBINDS.selectAll,
          run: image ? () => image.capabilities?.texture?.selectAll?.() : undefined
        },
        {
          id: 'texture.deselect',
          title: 'Deselect',
          icon: 'i-lucide-square-x',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: { key: 'd', primary: true },
          disabled: () => !state?.hasSelection,
          run: image ? () => image.capabilities?.texture?.deselect?.() : undefined
        },
        {
          id: 'texture.invertSelection',
          title: 'Invert selection',
          icon: 'i-lucide-square-split-horizontal',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: { key: 'i', primary: true, shift: true },
          run: image ? () => image.capabilities?.texture?.invertSelection?.() : undefined
        },
        {
          id: 'texture.deleteSelection',
          title: 'Delete selection',
          icon: 'i-lucide-trash-2',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: { key: 'delete' },
          disabled: () => !state?.hasSelection,
          run: image ? () => image.capabilities?.texture?.deleteSelection?.() : undefined
        },
        {
          id: 'texture.colorFilters',
          title: 'Color filters',
          icon: 'i-lucide-sliders-horizontal',
          category: 'Texture Studio',
          submenu: [
            {
              id: 'texture.colorFilters.actions',
              label: 'Color filters',
              actions: [
                {
                  id: 'texture.adjustHue',
                  title: 'Hue…',
                  icon: 'i-lucide-palette',
                  category: 'Texture Studio',
                  run: image
                    ? () => image.capabilities?.texture?.openAdjustmentDialog?.('hue')
                    : undefined
                },
                {
                  id: 'texture.adjustSaturation',
                  title: 'Saturation…',
                  icon: 'i-lucide-droplets',
                  category: 'Texture Studio',
                  run: image
                    ? () => image.capabilities?.texture?.openAdjustmentDialog?.('saturation')
                    : undefined
                },
                {
                  id: 'texture.adjustBrightness',
                  title: 'Brightness…',
                  icon: 'i-lucide-sun',
                  category: 'Texture Studio',
                  run: image
                    ? () => image.capabilities?.texture?.openAdjustmentDialog?.('brightness')
                    : undefined
                },
                {
                  id: 'texture.adjustContrast',
                  title: 'Contrast…',
                  icon: 'i-lucide-contrast',
                  category: 'Texture Studio',
                  run: image
                    ? () => image.capabilities?.texture?.openAdjustmentDialog?.('contrast')
                    : undefined
                }
              ]
            }
          ]
        },
        {
          id: 'texture.resizeCanvas',
          title: 'Resize canvas…',
          icon: 'i-lucide-crop',
          category: 'Texture Studio',
          run: image ? () => image.capabilities?.texture?.openResizeCanvasDialog?.() : undefined
        },
        {
          id: 'texture.flipHorizontal',
          title: 'Flip horizontal',
          icon: 'i-lucide-flip-horizontal',
          category: 'Texture Studio',
          run: image ? () => image.capabilities?.texture?.flip?.('horizontal') : undefined
        },
        {
          id: 'texture.flipVertical',
          title: 'Flip vertical',
          icon: 'i-lucide-flip-vertical',
          category: 'Texture Studio',
          run: image ? () => image.capabilities?.texture?.flip?.('vertical') : undefined
        },
        {
          id: 'texture.rotateClockwise',
          title: 'Rotate 90°',
          icon: 'i-lucide-rotate-cw',
          category: 'Texture Studio',
          run: image ? () => image.capabilities?.texture?.rotate?.(1) : undefined
        },
        {
          id: 'texture.rotateCounterClockwise',
          title: 'Rotate 90° counter-clockwise',
          icon: 'i-lucide-rotate-ccw',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          run: image ? () => image.capabilities?.texture?.rotate?.(3) : undefined
        },
        {
          id: 'texture.swapColors',
          title: 'Swap primary and secondary color',
          icon: 'i-lucide-arrow-left-right',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: TEXTURE_KEYBINDS.swapColors,
          run: image ? () => image.capabilities?.texture?.swapColors?.() : undefined
        },
        {
          id: 'texture.toggleGrid',
          control: 'toggle',
          pressed: () => state?.showGrid ?? true,
          title: 'Toggle pixel grid',
          icon: 'i-lucide-grid-3x3',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: { key: "'" },
          run: image ? () => image.capabilities?.texture?.toggleGrid?.() : undefined
        },
        {
          id: 'texture.toggleTilePreview',
          control: 'toggle',
          pressed: () => state?.tilePreview ?? false,
          title: 'Toggle tiled preview',
          icon: 'i-lucide-layout-grid',
          category: 'Texture Studio',
          surfaces: { tabBar: false },
          defaultKeybind: { key: 't' },
          run: image ? () => image.capabilities?.texture?.toggleTilePreview?.() : undefined
        }
      ]
    },
    ...(state?.tgaView
      ? [
          {
            id: 'texture.tgaView',
            label: 'Texture Studio',
            actions: TGA_VIEWS.map(([mode, title, icon]): EditorAction => ({
              id: `texture.tgaView.${mode}`,
              title,
              icon,
              category: 'Texture Studio',
              control: 'toggle',
              // The canvas view bar shows the layer picker.
              surfaces: { tabBar: false },
              pressed: () => state?.tgaView === mode,
              run: image ? () => image.capabilities?.texture?.setTgaView?.(mode) : undefined
            }))
          }
        ]
      : []),
    createEditorPanelActionGroup(
      studioPanelDescriptors({
        canAnimate: Boolean(state?.hasAnimation),
        hasTextureSet: Boolean(state?.hasTextureSet),
        hasBiomeTint: Boolean(state?.hasBiomeTint)
      }),
      state?.panels ?? null,
      {
        category: 'Texture Studio',
        namespace: 'texture',
        controller: image ? () => image.panels : undefined
      }
    )
  ]
  return groups
}
