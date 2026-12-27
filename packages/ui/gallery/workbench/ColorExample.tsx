import { createMemo, createSignal } from 'solid-js'
import { Card, ColorPicker, HueSlider, OpacitySlider, Switch } from '@salpland/ui'

export function ColorExample() {
  const [hue, setHue] = createSignal(24)
  const [opacity, setOpacity] = createSignal(75)
  const [disabled, setDisabled] = createSignal(false)
  const [custom, setCustom] = createSignal('#ea580c')
  const color = createMemo(() => `hsl(${hue()} 100% 50%)`)
  return (
    <Card
      title="Hue & opacity"
      description="Native keyboard and pointer sliders with color-aware tracks. Hue uses degrees; alpha uses percentages."
    >
      <div class="flex flex-col gap-5">
        <div class="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-4">
          <div class="space-y-3">
            <HueSlider
              label="Preview hue"
              value={hue()}
              onValueChange={setHue}
              disabled={disabled()}
            />
            <OpacitySlider
              label="Preview opacity"
              color={color()}
              value={opacity()}
              onValueChange={setOpacity}
              disabled={disabled()}
            />
            <output
              class="block text-xs tabular-nums text-[var(--salp-text-muted)]"
              aria-live="polite"
            >
              {Math.round(hue())}° · {opacity()}%
            </output>
          </div>
          <div class="flex h-40 gap-2">
            <HueSlider
              ariaLabel="Vertical preview hue"
              orientation="vertical"
              length="100%"
              class="w-5 shrink-0 py-0"
              value={hue()}
              onValueChange={setHue}
              disabled={disabled()}
            />
            <OpacitySlider
              ariaLabel="Vertical preview opacity"
              orientation="vertical"
              length="100%"
              class="w-5 shrink-0 py-0"
              color={color()}
              value={opacity()}
              onValueChange={setOpacity}
              disabled={disabled()}
            />
            <div
              class="min-w-0 flex-1 overflow-hidden rounded-md border border-[var(--salp-border)] bg-white [background-image:repeating-conic-gradient(#0002_0%_25%,transparent_0%_50%)] bg-size-[12px_12px]"
              role="img"
              aria-label={`Color preview, hue ${Math.round(hue())} degrees, opacity ${opacity()}%`}
            >
              <div
                class="h-full w-full"
                style={{ background: color(), opacity: opacity() / 100 }}
              />
            </div>
          </div>
        </div>
        <Switch label="Disable color sliders" checked={disabled()} onCheckedChange={setDisabled} />
        <ColorPicker label="Custom color" value={custom()} onValueChange={setCustom} />
        <OpacitySlider
          label="Custom color opacity"
          value={opacity()}
          color={custom()}
          onValueChange={setOpacity}
        />
      </div>
    </Card>
  )
}
