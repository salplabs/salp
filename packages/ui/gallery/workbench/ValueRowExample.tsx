import { createSignal } from 'solid-js'
import { Card, ColorField, NumberField, ValueGroup, ValueRow } from '@salpland/ui'

/** Editable values with changed markers, reset, an inline error and per-scope overrides. */
export function ValueRowExample() {
  const [health, setHealth] = createSignal(20)
  const [speed, setSpeed] = createSignal(0.25)
  const [baby, setBaby] = createSignal<number | null>(null)
  const [color, setColor] = createSignal('#8a5a2b')
  return (
    <Card
      title="Value rows"
      description="One control per value; overrides set it per scope and fall back to it."
    >
      <div class="flex flex-col gap-3">
        <ValueGroup title="Combat">
          <ValueRow
            label="Health"
            control={
              <NumberField
                class="w-32"
                size="sm"
                ariaLabel="Health"
                value={health()}
                min={1}
                onValueChange={value => value !== null && setHealth(value)}
              />
            }
            changed={health() !== 20}
            changedLabel="changed from 20"
            resetLabel="Reset Health to 20"
            onReset={() => setHealth(20)}
            error={health() > 1024 ? 'Health must be at most 1024.' : undefined}
          />
        </ValueGroup>
        <ValueGroup title="Movement">
          <ValueRow
            label="Movement speed"
            description="Differs between scopes"
            control={
              <NumberField
                class="w-32"
                size="sm"
                ariaLabel="Movement speed everywhere"
                value={speed()}
                step={0.05}
                onValueChange={value => value !== null && setSpeed(value)}
              />
            }
            changed={speed() !== 0.25 || baby() !== null}
            resetLabel="Reset Movement speed"
            onReset={() => {
              setSpeed(0.25)
              setBaby(null)
            }}
            overridesLabel={
              baby() === null ? 'Per scope · 2 scopes' : 'Per scope · 1 set on its own'
            }
            overrides={
              <ValueRow
                density="nested"
                label="minecraft:pig_baby"
                control={
                  <NumberField
                    class="w-32"
                    size="sm"
                    ariaLabel="Movement speed in minecraft:pig_baby"
                    value={baby() ?? speed()}
                    step={0.05}
                    onValueChange={value => setBaby(value)}
                  />
                }
                changed={baby() !== null}
                resetLabel="Use the everywhere value in minecraft:pig_baby"
                onReset={() => setBaby(null)}
              />
            }
          />
        </ValueGroup>
        <ValueGroup title="Appearance">
          <ValueRow
            label="Map color"
            control={
              <ColorField
                class="w-36"
                size="sm"
                ariaLabel="Map color"
                value={color()}
                onValueChange={setColor}
              />
            }
            changed={color() !== '#8a5a2b'}
            resetLabel="Reset Map color"
            onReset={() => setColor('#8a5a2b')}
          />
        </ValueGroup>
      </div>
    </Card>
  )
}
