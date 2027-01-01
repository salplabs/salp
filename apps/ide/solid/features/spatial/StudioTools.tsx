import { createSignal, Show } from 'solid-js'
import {
  Button,
  Checkbox,
  Menu,
  Popover,
  NumberScrubField,
  Slider,
  ToolbarButton,
  ToolbarToggleButton,
  ViewportBar,
  ViewportBarDivider,
  ViewportBarLabel
} from '@salplabs/ui'
import { isDirectionalBlock } from '../../../app/features/voxel-studio/engine/blockFacing'
import type { SpatialRuntime } from './useSpatialRuntime'

type Choice<T extends string> = { value: T; label: string; icon: string }
const MODES: readonly Choice<'place' | 'paint' | 'erase'>[] = [
  { value: 'place', label: 'Place', icon: 'box' },
  { value: 'paint', label: 'Paint over', icon: 'paint-roller' },
  { value: 'erase', label: 'Erase', icon: 'eraser' }
]
const FACINGS: readonly Choice<'auto' | 'north' | 'east' | 'south' | 'west' | 'up' | 'down'>[] = [
  { value: 'auto', label: 'Auto facing', icon: 'compass' },
  { value: 'north', label: 'North', icon: 'arrow-up' },
  { value: 'east', label: 'East', icon: 'arrow-right' },
  { value: 'south', label: 'South', icon: 'arrow-down' },
  { value: 'west', label: 'West', icon: 'arrow-left' },
  { value: 'up', label: 'Up', icon: 'chevrons-up' },
  { value: 'down', label: 'Down', icon: 'chevrons-down' }
]
const BRUSH_SHAPES: readonly Choice<'sphere' | 'cube' | 'cylinder'>[] = [
  { value: 'sphere', label: 'Sphere', icon: 'circle' },
  { value: 'cube', label: 'Cube', icon: 'square' },
  { value: 'cylinder', label: 'Cylinder', icon: 'cylinder' }
]
const SHAPES: readonly Choice<'box' | 'walls' | 'sphere' | 'cylinder' | 'pyramid' | 'dome'>[] = [
  { value: 'box', label: 'Box', icon: 'box' },
  { value: 'walls', label: 'Walls', icon: 'brick-wall' },
  { value: 'sphere', label: 'Sphere', icon: 'circle' },
  { value: 'cylinder', label: 'Cylinder', icon: 'cylinder' },
  { value: 'pyramid', label: 'Pyramid', icon: 'triangle' },
  { value: 'dome', label: 'Dome', icon: 'cloud' }
]
const FILL_SPREAD: readonly Choice<'3d' | '2d'>[] = [
  { value: '3d', label: 'Connected 3D', icon: 'box' },
  { value: '2d', label: 'Same layer', icon: 'square' }
]

/** One rail button per option: its icon shows the current choice, the menu opens beside the rail. */
function ChoiceOption<T extends string>(props: {
  label: string
  value: T
  options: readonly Choice<T>[]
  onChange: (value: T) => void
}) {
  const current = () =>
    props.options.find(option => option.value === props.value) ?? props.options[0]!
  return (
    <Menu
      ariaLabel={props.label}
      placement="right-start"
      groups={[
        props.options.map(option => ({
          id: option.value,
          label: option.label,
          iconName: option.icon,
          checked: option.value === props.value,
          closeOnSelect: true,
          onCheckedChange: () => props.onChange(option.value)
        }))
      ]}
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          size="sm"
          icon={current().icon}
          label={`${props.label}: ${current().label}`}
          tooltip={current().label}
        />
      )}
    />
  )
}

function NumberOption(props: {
  label: string
  icon: string
  value: number
  display?: number
  min: number
  max: number
  step?: number
  slider?: boolean
  onChange: (value: number) => void
}) {
  const [open, setOpen] = createSignal(false)
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      title={props.label}
      placement="right-start"
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          size="sm"
          icon={props.icon}
          label={`${props.label}: ${props.display ?? props.value}`}
          tooltip={`${props.label} ${props.display ?? props.value}`}
        />
      )}
    >
      <Show
        when={props.slider}
        fallback={
          <NumberScrubField
            ariaLabel={props.label}
            value={props.value}
            min={props.min}
            max={props.max}
            step={props.step}
            size="sm"
            class="w-40"
            onValueChange={props.onChange}
          />
        }
      >
        <div class="flex w-48 items-center gap-2">
          <Slider
            ariaLabel={props.label}
            value={props.value}
            min={props.min}
            max={props.max}
            step={props.step}
            size="xs"
            class="flex-1"
            onValueChange={props.onChange}
          />
          <span class="w-6 text-right text-xs tabular-nums text-[var(--salp-text-muted)]">
            {props.display ?? props.value}
          </span>
        </div>
      </Show>
    </Popover>
  )
}

/** The active tool's options; the tool rail morphs into them behind the active tool like every studio. */
export function StudioToolOptions(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  const options = () => s.persisted.options
  return (
    <>
      <Show when={s.persisted.tool === 'pencil'}>
        <ChoiceOption
          label="Pencil mode"
          value={options().pencil.mode}
          options={MODES}
          onChange={value =>
            s.updatePersisted(draft => {
              draft.options.pencil.mode = value
            })
          }
        />
        <Show when={isDirectionalBlock(s.activeBlock()) && options().pencil.mode !== 'erase'}>
          <ChoiceOption
            label="Block facing"
            value={options().pencil.facing}
            options={FACINGS}
            onChange={value =>
              s.updatePersisted(draft => {
                draft.options.pencil.facing = value
              })
            }
          />
        </Show>
      </Show>
      <Show when={s.persisted.tool === 'brush'}>
        <ChoiceOption
          label="Brush mode"
          value={options().brush.mode}
          options={MODES}
          onChange={value =>
            s.updatePersisted(draft => {
              draft.options.brush.mode = value
            })
          }
        />
        <ChoiceOption
          label="Brush shape"
          value={options().brush.shape}
          options={BRUSH_SHAPES}
          onChange={value =>
            s.updatePersisted(draft => {
              draft.options.brush.shape = value
            })
          }
        />
        <NumberOption
          label="Size"
          icon="diameter"
          slider
          value={options().brush.radius}
          display={options().brush.radius * 2 + 1}
          min={0}
          max={16}
          onChange={value =>
            s.updatePersisted(draft => {
              draft.options.brush.radius = value
            })
          }
        />
      </Show>
      <Show when={s.persisted.tool === 'line'}>
        <NumberOption
          label="Thickness"
          icon="diameter"
          value={options().line.thickness}
          min={1}
          max={9}
          step={2}
          onChange={value =>
            s.updatePersisted(draft => {
              draft.options.line.thickness = value
            })
          }
        />
      </Show>
      <Show when={s.persisted.tool === 'shape'}>
        <ChoiceOption
          label="Shape"
          value={options().shape.kind}
          options={SHAPES}
          onChange={value =>
            s.updatePersisted(draft => {
              draft.options.shape.kind = value
            })
          }
        />
        <ToolbarToggleButton
          label="Hollow"
          icon="square-dashed"
          size="sm"
          pressed={options().shape.hollow || options().shape.kind === 'walls'}
          disabled={options().shape.kind === 'walls'}
          onPressedChange={value =>
            s.updatePersisted(draft => {
              draft.options.shape.hollow = value
            })
          }
        />
        <Show when={options().shape.hollow || options().shape.kind === 'walls'}>
          <NumberOption
            label="Wall"
            icon="diameter"
            value={options().shape.thickness}
            min={1}
            max={16}
            onChange={value =>
              s.updatePersisted(draft => {
                draft.options.shape.thickness = value
              })
            }
          />
        </Show>
      </Show>
      <Show when={s.persisted.tool === 'fill'}>
        <ChoiceOption
          label="Fill spread"
          value={options().fill.connected}
          options={FILL_SPREAD}
          onChange={value =>
            s.updatePersisted(draft => {
              draft.options.fill.connected = value
            })
          }
        />
        <ToolbarToggleButton
          label="Fill empty space"
          tooltip="Fill air"
          icon="wind"
          size="sm"
          pressed={options().fill.replaceAir}
          onPressedChange={value =>
            s.updatePersisted(draft => {
              draft.options.fill.replaceAir = value
            })
          }
        />
      </Show>
      <Show when={s.persisted.tool === 'select' && s.selectionSize() && s.editable()}>
        <ToolbarButton
          label="Fill selection"
          tooltip="Fill"
          icon="paint-bucket"
          size="sm"
          onClick={() => void s.selectionOps.fill()}
        />
        <ToolbarButton
          label="Delete blocks"
          tooltip="Delete"
          icon="trash-2"
          size="sm"
          onClick={() => void s.selectionOps.clear()}
        />
        <ToolbarButton label="Copy" icon="copy" size="sm" onClick={() => void s.copySelection()} />
        <ToolbarButton label="Move" icon="move" size="sm" onClick={() => void s.moveSelection()} />
        <ToolbarButton
          label="Duplicate"
          icon="copy-plus"
          size="sm"
          onClick={() => void s.duplicateSelection()}
        />
      </Show>
    </>
  )
}

/** Paste and move placement takes over the hotbar's spot until it is applied or cancelled. */
export function StudioPlacementBar(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  return (
    <ViewportBar ariaLabel="Placement" role="group" class="gap-1.5 px-1.5">
      <ViewportBarLabel icon="clipboard-paste">{s.placement()?.label ?? 'Place'}</ViewportBarLabel>
      <ViewportBarDivider />
      <ToolbarButton
        label="Rotate 90°"
        icon="rotate-cw"
        shortcuts={['R']}
        size="xs"
        onClick={() => s.transformPlacement('rotate')}
      />
      <ToolbarButton
        label="Mirror X"
        icon="flip-horizontal-2"
        shortcuts={['Shift', 'X']}
        size="xs"
        onClick={() => s.transformPlacement('mirrorX')}
      />
      <ToolbarButton
        label="Mirror Z"
        icon="flip-vertical-2"
        shortcuts={['Shift', 'Z']}
        size="xs"
        onClick={() => s.transformPlacement('mirrorZ')}
      />
      <Checkbox
        label="Include air"
        checked={s.persisted.options.paste.includeAir}
        onCheckedChange={value => {
          s.updatePersisted(draft => {
            draft.options.paste.includeAir = value
          })
        }}
        size="xs"
      />
      <ViewportBarDivider />
      <Button variant="ghost" size="xs" onClick={() => s.cancelPlacement()}>
        Cancel
      </Button>
      <Button size="xs" onClick={() => void s.commitPlacement()}>
        Apply
      </Button>
    </ViewportBar>
  )
}
