import { Button, Card, Select } from '@salpland/ui'
import {
  ACCENT_PALETTES,
  NEUTRAL_PALETTES,
  type AccentPalette,
  type NeutralPalette,
  type WorkbenchTheme
} from './useWorkbenchTheme'

const label = (name: string) => name[0]!.toUpperCase() + name.slice(1)
const accents = ACCENT_PALETTES.map(value => ({ value, label: label(value) }))
const neutrals = NEUTRAL_PALETTES.map(value => ({ value, label: label(value) }))

export function ThemeControls(props: { theme: WorkbenchTheme }) {
  return (
    <section class="mx-auto mb-5 max-w-[88rem] px-6" aria-label="Theme preview">
      <Card
        title="Appearance"
        description="Preview shared components with different accent and neutral palettes."
      >
        <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-3 max-sm:grid-cols-1">
          <Select
            label="Accent palette"
            options={accents}
            value={props.theme.accent()}
            size="sm"
            onValueChange={value => {
              if (value && ACCENT_PALETTES.includes(value as AccentPalette))
                props.theme.setAccent(value as AccentPalette)
            }}
          />
          <Select
            label="Neutral palette"
            options={neutrals}
            value={props.theme.neutral()}
            size="sm"
            onValueChange={value => {
              if (value && NEUTRAL_PALETTES.includes(value as NeutralPalette))
                props.theme.setNeutral(value as NeutralPalette)
            }}
          />
          <Button variant="outline" size="sm" icon="rotate-ccw" onClick={props.theme.reset}>
            Reset appearance
          </Button>
        </div>
        <p class="mt-3 text-xs text-[var(--salp-text-muted)]">
          Defaults: Orange accent and Salp neutrals (taupe in light, graphite in dark). Changes
          apply to this preview and are restored when it closes.
        </p>
      </Card>
    </section>
  )
}
