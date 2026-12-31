import { Show, untrack } from 'solid-js'
import { Menu, ToolbarButton, ToolbarToggleButton } from '@salplabs/ui'
import type { InkId } from '@salplabs/editor-texture/sprite'
import type { TextureStudio } from '../../../../app/features/texture/studio/createTextureStudio'

const BRUSH_TOOLS = new Set(['pencil', 'eraser', 'line', 'rectangle', 'ellipse'])
const BRUSH_SIZES = [1, 2, 3, 4, 5, 6, 8, 12, 16, 24, 32]
const TOLERANCES = [0, 8, 16, 32, 64, 96, 128, 255]
const INKS: { id: InkId; label: string; icon: string }[] = [
  { id: 'simple', label: 'Simple ink', icon: 'droplet' },
  { id: 'lockAlpha', label: 'Lock alpha', icon: 'lock' },
  { id: 'shading', label: 'Shading ink', icon: 'sun-moon' }
]

/**
 * The active tool's options, shown by the tool rail when that tool is picked:
 * the rail morphs into them, led by the tool, like the other studios' rails.
 */
export function StudioToolOptions(props: { studio: TextureStudio }) {
  const studio = untrack(() => props.studio)
  const settings = () => studio.settings()
  const tool = () => studio.tool()
  const brush = () => BRUSH_TOOLS.has(tool())
  const paints = () => brush() || tool() === 'bucket'
  const ink = () => INKS.find(entry => entry.id === settings().ink) ?? INKS[0]!
  return (
    <>
      <Show when={brush()}>
        <Menu
          ariaLabel="Brush size"
          placement="right-start"
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              size="sm"
              icon="circle-dot"
              label={`Brush size: ${settings().size} px`}
              tooltip={`${settings().size} px`}
            />
          )}
          groups={[
            BRUSH_SIZES.map(size => ({
              id: `size:${size}`,
              label: `${size} px`,
              checked: settings().size === size,
              onCheckedChange: () => studio.commands.setting('size', size)
            }))
          ]}
        />
        <ToolbarButton
          size="sm"
          icon={settings().shape === 'circle' ? 'circle' : 'square'}
          label={settings().shape === 'circle' ? 'Round brush' : 'Square brush'}
          tooltip={settings().shape === 'circle' ? 'Round' : 'Square'}
          onClick={() =>
            studio.commands.setting('shape', settings().shape === 'circle' ? 'square' : 'circle')
          }
        />
      </Show>
      <Show when={tool() === 'pencil'}>
        <ToolbarToggleButton
          size="sm"
          icon="spline"
          label="Pixel-perfect strokes"
          tooltip="Pixel perfect"
          pressed={settings().pixelPerfect}
          onPressedChange={value => studio.commands.setting('pixelPerfect', value)}
        />
      </Show>
      <Show when={tool() === 'rectangle' || tool() === 'ellipse'}>
        <ToolbarToggleButton
          size="sm"
          icon="shapes"
          label="Filled shapes"
          tooltip="Filled"
          pressed={settings().filled}
          onPressedChange={value => studio.commands.setting('filled', value)}
        />
      </Show>
      <Show when={paints() && tool() !== 'eraser'}>
        <Menu
          ariaLabel="Ink"
          placement="right-start"
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              size="sm"
              icon={ink().icon}
              label={`Ink: ${ink().label}`}
              tooltip={ink().label}
            />
          )}
          groups={[
            INKS.map(entry => ({
              id: entry.id,
              label: entry.label,
              iconName: entry.icon,
              description:
                entry.id === 'shading'
                  ? 'Steps a pixel to the next palette swatch; right button steps back.'
                  : entry.id === 'lockAlpha'
                    ? 'Paints only where pixels are already opaque.'
                    : undefined,
              checked: settings().ink === entry.id,
              onCheckedChange: () => studio.commands.setting('ink', entry.id)
            }))
          ]}
        />
      </Show>
      <Show when={tool() === 'bucket' || tool() === 'wand'}>
        <ToolbarToggleButton
          size="sm"
          icon="link"
          label="Contiguous fill"
          tooltip="Contiguous"
          pressed={settings().contiguous}
          onPressedChange={value => studio.commands.setting('contiguous', value)}
        />
        <Menu
          ariaLabel="Color tolerance"
          placement="right-start"
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              size="sm"
              icon="gauge"
              label={`Color tolerance: ${settings().tolerance}`}
              tooltip={`Tolerance ${settings().tolerance}`}
            />
          )}
          groups={[
            TOLERANCES.map(value => ({
              id: `tolerance:${value}`,
              label: value === 0 ? 'Exact color' : `Within ${value}`,
              checked: settings().tolerance === value,
              onCheckedChange: () => studio.commands.setting('tolerance', value)
            }))
          ]}
        />
      </Show>
      <Show when={paints()}>
        <ToolbarToggleButton
          size="sm"
          icon="grid-2x2"
          label="Dither"
          tooltip="Dither"
          pressed={settings().dither}
          onPressedChange={value => studio.commands.setting('dither', value)}
        />
        <ToolbarToggleButton
          size="sm"
          icon="flip-horizontal-2"
          label="Mirror across the vertical axis"
          tooltip="Mirror X"
          pressed={settings().mirrorX}
          onPressedChange={value => studio.commands.setting('mirrorX', value)}
        />
        <ToolbarToggleButton
          size="sm"
          icon="flip-vertical-2"
          label="Mirror across the horizontal axis"
          tooltip="Mirror Y"
          pressed={settings().mirrorY}
          onPressedChange={value => studio.commands.setting('mirrorY', value)}
        />
      </Show>
      <Show
        when={tool() === 'marquee' || tool() === 'wand' || tool() === 'move' || tool() === 'lasso'}
      >
        <ToolbarButton
          size="sm"
          icon="blend"
          label="Invert selection"
          tooltip="Invert"
          onClick={() => studio.commands.invertSelection()}
        />
        <ToolbarButton
          size="sm"
          icon="paint-bucket"
          label="Fill selection with the primary color"
          tooltip="Fill"
          disabled={!studio.selection()}
          onClick={() => studio.commands.fillSelection()}
        />
        <ToolbarButton
          size="sm"
          icon="trash-2"
          label="Delete selected pixels"
          tooltip="Delete"
          disabled={!studio.selection()}
          onClick={() => studio.commands.deleteSelection()}
        />
      </Show>
    </>
  )
}
