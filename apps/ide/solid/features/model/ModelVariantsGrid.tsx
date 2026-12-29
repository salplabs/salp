import { createEffect, createSignal, Show } from 'solid-js'
import {
  CardGrid,
  LoadingState,
  MediaCard,
  MediaThumb,
  PanelHeading,
  ToolbarButton
} from '@salpland/ui'
import { variantAxes, variantCells } from '../../../app/features/model/variantAxes'
import type { ModelPreviewController } from './useModelRuntime'

const label = (query: string, value: number) =>
  query.startsWith('is_')
    ? `${value ? '' : 'not '}${query.slice(3).replace(/_/g, ' ')}`
    : `${query} ${value}`

type Variant = { key: string; values: Record<string, number>; image: HTMLCanvasElement | null }

const describe = (values: Record<string, number>) =>
  Object.entries(values)
    .map(([query, value]) => label(query, value))
    .join(' · ')

/**
 * Every variant at once, over the viewport: the entity drawn for each row of
 * its skins array and each side of its yes/no query. A card sets the
 * scenario to it.
 */
export function ModelVariantsGrid(props: {
  preview: ModelPreviewController
  onClose: () => void
  /** A variant was picked: show it as the game would. */
  onPick: () => void
}) {
  const exposed = () => props.preview.exposed
  const axes = () => variantAxes(exposed().entity())
  const [variants, setVariants] = createSignal<Variant[] | null>(null)
  createEffect(
    () => variantCells(axes()).flat(),
    cells => {
      let alive = true
      setVariants(null)
      void exposed()
        .captureVariants(cells, 192, () => alive)
        .then(images => {
          if (!alive) return
          setVariants(
            cells.map((values, index) => ({
              key: JSON.stringify(values),
              values,
              image: images[index] ?? null
            }))
          )
        })
      return () => {
        alive = false
      }
    }
  )
  return (
    <div
      role="dialog"
      aria-label="Variants"
      class="absolute inset-2 z-30 flex flex-col overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)]/95 shadow-lg backdrop-blur-md"
    >
      <PanelHeading
        icon="layout-grid"
        title="Variants"
        description="Every skin the entity can wear. Pick one to play it."
        actions={
          <ToolbarButton
            label="Close variants"
            tooltip="Close"
            icon="x"
            size="xs"
            onClick={props.onClose}
          />
        }
      />
      <div class="min-h-0 flex-1 overflow-y-auto p-3">
        <Show
          when={variants()}
          fallback={<LoadingState label="Drawing every variant" variant="fill" />}
        >
          {list => (
            <CardGrid
              ariaLabel="Variants"
              items={list()}
              itemKey={variant => variant.key}
              minCardWidth={160}
              cardTextHeight={36}
              itemDescription={variant => `Show ${describe(variant.values)}`}
              onActivate={variant => {
                exposed().setScenarioValues(
                  { ...exposed().scenarioValues(), ...variant.values },
                  exposed().scenarioTracks()
                )
                props.onPick()
                props.onClose()
              }}
            >
              {variant => (
                <MediaCard
                  media={
                    variant.image ? (
                      <div
                        data-slot="media"
                        aria-hidden="true"
                        class="size-full overflow-hidden rounded-md bg-[var(--salp-surface-muted)] [&>canvas]:size-full"
                      >
                        {variant.image}
                      </div>
                    ) : (
                      <MediaThumb icon="rabbit" />
                    )
                  }
                  title={describe(variant.values) || 'Default'}
                />
              )}
            </CardGrid>
          )}
        </Show>
      </div>
    </div>
  )
}
