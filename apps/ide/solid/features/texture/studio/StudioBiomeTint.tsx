import { createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'
import { Alert, Checkbox, Combobox, Select, Switch, TooltipArea } from '@salplabs/ui'
import { tintCategoryLabel } from '../../biome'
import type { TextureStudio } from '../../../../app/features/texture/studio/createTextureStudio'

const CATEGORIES = ['grass', 'foliage', 'dry_foliage', 'water'] as const

/** Preview the texture under a Bedrock biome color; the pixels never change. */
export function StudioBiomeTint(props: { studio: TextureStudio }) {
  const biome = untrack(() => props.studio).biome
  const [query, setQuery] = createSignal('')
  // Project palettes are only searched for once someone looks at them.
  onSettled(() => void biome.refresh(true))
  const tints = () => biome.visibleBiomeTints()
  const selected = createMemo(() =>
    tints().find(tint => tint.id === biome.selectedBiomeTintId[0]())
  )
  return (
    <div class="flex min-h-0 flex-col gap-3 overflow-y-auto p-2 text-xs">
      <Switch
        label="Show tinted"
        description={
          biome.exact() ? 'As the game tints this material.' : 'Simulated for this block texture.'
        }
        checked={biome.biomeTintEnabled[0]()}
        disabled={!selected()}
        onCheckedChange={value => biome.biomeTintEnabled[1](value)}
      />
      <Combobox
        label="Biome"
        value={biome.selectedBiomeTintId[0]()}
        query={query()}
        onQueryChange={setQuery}
        options={tints().map(tint => ({
          value: tint.id,
          label: `${tint.biomeId} · ${tintCategoryLabel(tint.category)}`,
          description: tint.approximate ? 'Approximate vanilla color' : tint.sourcePath
        }))}
        size="xs"
        loading={biome.biomeTintLoading[0]()}
        disabled={biome.biomeTintLoading[0]() || !tints().length}
        placeholder="No biome tint found"
        onValueChange={value => {
          biome.selectedBiomeTintId[1](value)
          if (value) biome.biomeTintEnabled[1](true)
        }}
      />
      <Show when={!biome.exact()}>
        <Select
          label="Tint as"
          value={biome.biomeTintCategoryOverride[0]() ?? 'auto'}
          options={[
            { value: 'auto', label: 'Automatic' },
            ...CATEGORIES.map(category => ({ value: category, label: tintCategoryLabel(category) }))
          ]}
          description={
            biome.inferredBiomeTintCategory[0]()
              ? `Detected: ${tintCategoryLabel(biome.inferredBiomeTintCategory[0]()!)}`
              : undefined
          }
          size="xs"
          onValueChange={value =>
            biome.setBiomeTintCategoryOverride(
              CATEGORIES.find(category => category === value) ?? null
            )
          }
        />
      </Show>
      <Show when={biome.layerControls()}>
        <div class="flex flex-col gap-1.5">
          <span class="text-2xs font-semibold text-[var(--salp-text-muted)]">Tinted pixels</span>
          <Checkbox
            label="Opaque pixels"
            checked={biome.biomeTintLayerSelection[0]().normal}
            onCheckedChange={value =>
              biome.biomeTintLayerSelection[1]({
                ...biome.biomeTintLayerSelection[0](),
                normal: value
              })
            }
          />
          <Checkbox
            label="Translucent mask"
            checked={biome.biomeTintLayerSelection[0]().colorable}
            onCheckedChange={value =>
              biome.biomeTintLayerSelection[1]({
                ...biome.biomeTintLayerSelection[0](),
                colorable: value
              })
            }
          />
          <p class="text-3xs text-[var(--salp-text-muted)]">
            TGA textures mark the tinted part with alpha.
          </p>
        </div>
      </Show>
      <Show when={biome.biomeTintError[0]()}>
        <Alert tone="warning" title={biome.biomeTintError[0]() ?? ''} />
      </Show>
      <Show when={selected()}>
        {tint => (
          <div class="flex items-center gap-2 rounded border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)] p-2">
            <TooltipArea
              class="size-7 shrink-0 rounded border border-[var(--salp-border)]"
              style={{ background: tint().colorHex }}
              content={tint().colorHex}
            />
            <div class="min-w-0">
              <p class="truncate text-xs font-medium">{tint().biomeId}</p>
              <p class="truncate text-3xs text-[var(--salp-text-muted)]">
                {tint().approximate
                  ? tint().colorMap
                    ? `Approximated from the ${tint().colorMap} color map`
                    : 'Vanilla fallback color'
                  : tint().sourceKind === 'vanilla'
                    ? 'Vanilla biome color'
                    : tint().sourcePath}
              </p>
            </div>
          </div>
        )}
      </Show>
      <Show when={biome.biomeTintUsages[0]().length}>
        <p class="text-3xs text-[var(--salp-text-muted)]">
          {`Used by ${biome.biomeTintUsages[0]().length} tinted material references.`}
        </p>
      </Show>
    </div>
  )
}
