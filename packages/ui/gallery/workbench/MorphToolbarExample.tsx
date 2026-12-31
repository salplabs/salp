import { createSignal, For, Show } from 'solid-js'
import { Card, MorphToolbar, Slider, ToolbarButton, ToolbarToggleButton } from '@salplabs/ui'

const TOOLS = [
  { id: 'select', label: 'Select', icon: 'mouse-pointer-2', shortcut: 'v' },
  { id: 'draw', label: 'Draw', icon: 'pencil', shortcut: 'p' },
  { id: 'shapes', label: 'Shapes', icon: 'shapes', shortcut: 's' },
  { id: 'text', label: 'Text', icon: 'type', shortcut: 't' },
  { id: 'eraser', label: 'Eraser', icon: 'eraser', shortcut: 'e' }
]
const SHAPES = [
  { id: 'rectangle', label: 'Rectangle', icon: 'square' },
  { id: 'ellipse', label: 'Ellipse', icon: 'circle' },
  { id: 'line', label: 'Line', icon: 'minus' },
  { id: 'arrow', label: 'Arrow', icon: 'move-up-right' }
]
const COLORS = [
  { id: 'ink', label: 'Ink', class: 'text-[var(--salp-text-highlighted)]' },
  { id: 'accent', label: 'Accent', class: 'text-[var(--salp-accent)]' },
  { id: 'danger', label: 'Red', class: 'text-[var(--salp-danger)]' }
]

function Colors(props: { value: string; onChange: (value: string) => void }) {
  return (
    <For each={COLORS}>
      {color => (
        <ToolbarToggleButton
          size="sm"
          icon="circle"
          label={`${color.label} color`}
          tooltip={color.label}
          class={color.class}
          pressed={props.value === color.id}
          onPressedChange={() => props.onChange(color.id)}
        />
      )}
    </For>
  )
}

/** The studio rail's morph, laid out like a canvas toolbar: each tool opens into its own options. */
export function MorphToolbarExample() {
  const [tool, setTool] = createSignal('shapes')
  const [shape, setShape] = createSignal('rectangle')
  const [filled, setFilled] = createSignal(false)
  const [stroke, setStroke] = createSignal(2)
  const [size, setSize] = createSignal(24)
  const [bold, setBold] = createSignal(false)
  const [eraser, setEraser] = createSignal(30)
  const [color, setColor] = createSignal('accent')
  const [last, setLast] = createSignal('Choose a tool')
  return (
    <Card
      class="col-span-full"
      title="Morphing tool bar"
      description="Choosing a tool opens its options in place; the tool leads the bar and returns to every tool. Studios use the vertical rail."
    >
      <div
        role="region"
        aria-label="Canvas"
        tabindex={0}
        class="relative flex min-h-56 items-end justify-center rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-muted)] bg-[radial-gradient(var(--salp-divider-color)_1px,transparent_1px)] bg-[size:16px_16px] p-4"
      >
        <span role="status" class="absolute start-3 top-3 text-xs text-[var(--salp-text-muted)]">
          {last()}
        </span>
        <MorphToolbar
          ariaLabel="Canvas tools"
          tools={TOOLS}
          value={tool()}
          onValueChange={setTool}
          actions={
            <>
              <ToolbarButton
                size="sm"
                icon="undo-2"
                label="Undo"
                onClick={() => setLast('Undid')}
              />
              <ToolbarButton
                size="sm"
                icon="redo-2"
                label="Redo"
                onClick={() => setLast('Redid')}
              />
            </>
          }
        >
          <Show when={tool() === 'draw'}>
            <Slider
              ariaLabel="Stroke width"
              value={stroke()}
              min={1}
              max={8}
              size="xs"
              class="w-28 px-1"
              onValueChange={setStroke}
            />
            <Colors value={color()} onChange={setColor} />
          </Show>
          <Show when={tool() === 'shapes'}>
            <For each={SHAPES}>
              {item => (
                <ToolbarToggleButton
                  size="sm"
                  icon={item.icon}
                  label={item.label}
                  pressed={shape() === item.id}
                  onPressedChange={() => setShape(item.id)}
                />
              )}
            </For>
            <ToolbarToggleButton
              size="sm"
              icon="square-dashed"
              label="Outline"
              pressed={!filled()}
              onPressedChange={() => setFilled(false)}
            />
            <ToolbarToggleButton
              size="sm"
              icon="square"
              label="Filled"
              class="[&_svg]:fill-current"
              pressed={filled()}
              onPressedChange={() => setFilled(true)}
            />
            <Colors value={color()} onChange={setColor} />
          </Show>
          <Show when={tool() === 'text'}>
            <ToolbarButton
              size="sm"
              icon="minus"
              label="Smaller text"
              tooltip="Smaller"
              onClick={() => setSize(value => Math.max(8, value - 4))}
            />
            <span class="w-6 text-center text-xs tabular-nums">{size()}</span>
            <ToolbarButton
              size="sm"
              icon="plus"
              label="Larger text"
              tooltip="Larger"
              onClick={() => setSize(value => Math.min(96, value + 4))}
            />
            <ToolbarToggleButton
              size="sm"
              icon="bold"
              label="Bold"
              pressed={bold()}
              onPressedChange={setBold}
            />
            <Colors value={color()} onChange={setColor} />
          </Show>
          <Show when={tool() === 'eraser'}>
            <Slider
              ariaLabel="Eraser size"
              value={eraser()}
              min={4}
              max={64}
              size="xs"
              class="w-28 px-1"
              onValueChange={setEraser}
            />
            <span class="w-6 text-xs tabular-nums text-[var(--salp-text-muted)]">{eraser()}</span>
            <ToolbarButton
              size="sm"
              icon="trash-2"
              label="Clear canvas"
              tooltip="Clear"
              onClick={() => setLast('Cleared')}
            />
          </Show>
        </MorphToolbar>
      </div>
    </Card>
  )
}
