import { createSignal } from 'solid-js'
import {
  NumberScrubField,
  Card,
  GradientEditor,
  NumberField,
  StringListEditor,
  TextField,
  type GradientStop
} from '@salpland/ui'

const AXES = [
  ['X', '#e5484d'],
  ['Y', '#46a758'],
  ['Z', '#3e63dd']
] as const

export function ValueEditorsExample() {
  const [count, setCount] = createSignal<number | null>(12)
  const [origin, setOrigin] = createSignal([0, 1.5, -2])
  const [identifier, setIdentifier] = createSignal('salp:firefly')
  const [commands, setCommands] = createSignal(['say Hello', 'effect @s glowing 5'])
  const [stops, setStops] = createSignal<GradientStop[]>([
    { id: 'a', position: 0, color: '#ffd166' },
    { id: 'b', position: 0.55, color: '#ef6f3c' },
    { id: 'c', position: 1, color: '#5b2a86' }
  ])
  return (
    <Card
      title="Numbers, lists & gradients"
      description="Value editors for inspectors: steppers, draggable axes, ordered lists and color ramps."
    >
      <div class="grid gap-5 sm:grid-cols-2">
        <TextField
          label="Identifier"
          size="sm"
          value={identifier()}
          onValueChange={setIdentifier}
          description="Namespaced, lowercase."
        />
        <NumberField
          label="Spawn count"
          size="sm"
          min={0}
          max={64}
          value={count()}
          onValueChange={setCount}
        />
        <div class="space-y-1.5 sm:col-span-2">
          <p class="text-ui font-medium text-[var(--salp-text-highlighted)]">Origin</p>
          <div class="grid grid-cols-3 gap-2">
            {AXES.map(([axis, color], index) => (
              <NumberScrubField
                ariaLabel={`Origin ${axis}`}
                axis={axis}
                color={color}
                step={0.1}
                digits={2}
                value={origin()[index]!}
                onValueChange={value =>
                  setOrigin(previous => previous.map((entry, at) => (at === index ? value : entry)))
                }
              />
            ))}
          </div>
        </div>
        <div class="space-y-1.5 sm:col-span-2">
          <p class="text-ui font-medium text-[var(--salp-text-highlighted)]">Color over lifetime</p>
          <GradientEditor
            ariaLabel="Particle color"
            stops={stops()}
            onChange={setStops}
            range={2}
            rangeUnit="s"
          />
        </div>
        <div class="space-y-1.5 sm:col-span-2">
          <p class="text-ui font-medium text-[var(--salp-text-highlighted)]">Commands</p>
          <StringListEditor
            itemLabel="Command"
            prefix="/"
            monospace
            value={commands()}
            onValueChange={setCommands}
            addLabel="Add command"
          />
        </div>
      </div>
    </Card>
  )
}
