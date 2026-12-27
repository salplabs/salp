import { createSignal, onCleanup, Show } from 'solid-js'
import {
  ColorPicker,
  InspectorSection,
  PropertyRow,
  SegmentedControl,
  ToggleButton
} from '@salpland/ui'
import { brushColor } from '../../../app/features/model/modelPaint'
import type { ModelPreviewController } from './useModelRuntime'

const SIZES = [1, 2, 4, 8]

/** Paint straight onto the model: what you see under the pointer is the texel the brush sets. */
export function ModelBrush(props: { preview: ModelPreviewController }) {
  const exposed = () => props.preview.exposed
  const [color, setColor] = createSignal('#ffffff')
  const [size, setSize] = createSignal(1)
  const active = () => exposed().brush() !== null
  const apply = (on: boolean, hex = color(), width = size()) =>
    exposed().setBrush(on ? { color: brushColor(hex), size: width } : null)
  // Leaving Paint puts the brush down, so the viewport selects and orbits again.
  onCleanup(() => exposed().setBrush(null))
  return (
    <Show when={exposed().canPaint()}>
      <InspectorSection
        label="Brush"
        icon="paintbrush"
        density="dense"
        collapsible
        description="Paint straight onto the model: the brush sets the texels under the pointer."
        actions={
          <ToggleButton
            label="Paint on model"
            icon="paintbrush"
            size="xs"
            pressed={active()}
            onPressedChange={on => apply(on)}
          />
        }
      >
        <ColorPicker
          label="Colour"
          value={color()}
          onValueChange={value => {
            setColor(value)
            if (active()) apply(true, value)
          }}
        />
        <PropertyRow label="Size">
          <SegmentedControl
            label="Brush size"
            value={String(size())}
            options={SIZES.map(value => ({ value: String(value), label: `${value}px` }))}
            onValueChange={value => {
              const width = Number(value) || 1
              setSize(width)
              if (active()) apply(true, color(), width)
            }}
          />
        </PropertyRow>
      </InspectorSection>
    </Show>
  )
}
