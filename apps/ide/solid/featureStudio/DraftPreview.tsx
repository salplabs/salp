/**
 * The draft as it will look: the base's visual read with the draft's files
 * on top (the current plan's operations, so texture, geometry and block
 * edits show before anything is written), plus a size comparison for
 * entities whose scale or collision box changes.
 */
import { createMemo, Loading, Show } from 'solid-js'
import { MediaThumb, Skeleton, classes } from '@salpland/ui'
import type { FeatureVisual } from '@salpland/ide-runtime/protocol'
import type { FeatureInspection, FeaturePlanResult } from '~/shared/featurePlanning'
import { visualPaths } from '~/shared/preview/featureThumbnails'
import { FeatureVisualView } from '../featureVisual/FeatureVisualView'
import type { FeatureStudio } from './createFeatureStudio'
import { settingGroups } from './featureDraft'

type Files = Readonly<Record<string, string | Uint8Array>>

/** The plan's files keyed by the base file they replace, as the preview context names it. */
function draftOverrides(inspection: FeatureInspection, plan: FeaturePlanResult | null): Files {
  if (!plan?.ok) return {}
  const files: Record<string, string | Uint8Array> = {}
  for (const operation of plan.plan.operations) {
    if (!operation.source) continue
    const file = inspection.files.find(entry => entry.path === operation.source)
    if (!file) continue
    files[file.openPath] =
      operation.kind === 'binary'
        ? (operation.bytes ?? new Uint8Array())
        : (operation.content ?? '')
  }
  return files
}

const sameFiles = (a: Files, b: Files) => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key])
}

export function DraftPreview(props: {
  studio: FeatureStudio
  inspection: FeatureInspection
  /** The kind's icon, shown when the feature has nothing to draw. */
  icon: string
  class?: string
}) {
  const studio = props.studio
  const preview = createMemo(() => studio.commands().preview?.() ?? null)
  const definition = () =>
    props.inspection.files.find(file => file.path === props.inspection.base.path)?.openPath ??
    props.inspection.base.path
  /** The base's visual from the index; what the draft replaces is read on top. */
  const visual = createMemo<FeatureVisual | null>(() => {
    const context = preview()?.context
    const path = definition()
    if (!context?.requestFeatureVisual) return null
    return context.requestFeatureVisual(path).catch(() => ({ type: 'none' }) as const)
  })
  // Only files the visual reads: other edits (health, loot) leave the view as it is.
  const overrides = createMemo<Files>(
    () => {
      const shown = visual()
      const reads = new Set(shown ? visualPaths(shown) : [])
      const all = draftOverrides(props.inspection, studio.latestPlan())
      return Object.fromEntries(Object.entries(all).filter(([path]) => reads.has(path)))
    },
    { equals: sameFiles }
  )
  const name = () => studio.draft()?.name.trim() || props.inspection.base.displayName
  return (
    <div class={classes('flex flex-col gap-2', props.class)}>
      <Show when={preview()} fallback={<NoPreview icon={props.icon} />}>
        {current => (
          <Loading fallback={<Skeleton class="aspect-square w-full rounded-lg" />}>
            <Show when={visual()?.type !== 'none'} fallback={<NoPreview icon={props.icon} />}>
              <FeatureVisualView
                context={current().context}
                visual={visual()}
                overrides={overrides()}
                drawers={current().drawers}
                label={`Preview of ${name()}`}
                class="aspect-square w-full rounded-lg"
              />
            </Show>
          </Loading>
        )}
      </Show>
      <SizeComparison studio={studio} inspection={props.inspection} />
    </div>
  )
}

/** A feature without a model, block or sprite: its kind, small. */
function NoPreview(props: { icon: string }) {
  return (
    <div class="flex flex-col items-center gap-1">
      <MediaThumb icon={props.icon} iconSize={28} class="aspect-[4/3] w-full rounded-lg" />
      <span class="text-2xs text-[var(--salp-text-muted)]">Nothing to preview</span>
    </div>
  )
}

/** Player height, for scale. */
const PLAYER = { width: 0.6, height: 1.8 }

/** The copy's collision box beside the original's and a player, when either changes. */
function SizeComparison(props: { studio: FeatureStudio; inspection: FeatureInspection }) {
  const rows = createMemo(() => {
    const byId = new Map(
      settingGroups(props.inspection.settings, props.studio.draft() ?? { settings: {} })
        .flatMap(group => group.rows)
        .map(row => [row.setting.key, row] as const)
    )
    return {
      width: byId.get('collisionWidth'),
      height: byId.get('collisionHeight'),
      scale: byId.get('scale')
    }
  })
  const number = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
  const sizes = createMemo(() => {
    const { width, height, scale } = rows()
    if (!width && !height && !scale) return null
    const base = {
      width: number(width?.original, PLAYER.width),
      height: number(height?.original, PLAYER.height),
      scale: number(scale?.original, 1)
    }
    const draft = {
      width: number(width?.value, base.width),
      height: number(height?.value, base.height),
      scale: number(scale?.value, base.scale)
    }
    const changed =
      draft.width !== base.width || draft.height !== base.height || draft.scale !== base.scale
    return { base, draft, changed }
  })
  return (
    <Show when={sizes()?.changed && sizes()}>
      {size => {
        const span = () => Math.max(size().base.width, size().draft.width) + PLAYER.width + 1.2
        const tall = () => Math.max(size().base.height, size().draft.height, PLAYER.height) + 0.4
        const unit = () => 100 / Math.max(span(), tall())
        const x = (value: number) => value * unit()
        const ground = () => tall() * unit()
        const boxLeft = () => (PLAYER.width + 0.8) * unit()
        return (
          <figure class="flex flex-col gap-1 rounded-lg border border-[var(--salp-divider-color)] p-2">
            <svg
              viewBox={`0 0 ${span() * unit()} ${ground() + 2}`}
              class="h-24 w-full"
              role="img"
              aria-label={`Collision box ${size().draft.width} by ${size().draft.height} blocks, was ${size().base.width} by ${size().base.height}`}
            >
              <line
                x1="0"
                x2={span() * unit()}
                y1={ground()}
                y2={ground()}
                stroke="var(--salp-border)"
                stroke-width="0.6"
              />
              <rect
                x={x(0.2)}
                y={ground() - x(PLAYER.height)}
                width={x(PLAYER.width)}
                height={x(PLAYER.height)}
                rx="1"
                fill="var(--salp-surface-muted)"
                stroke="var(--salp-text-dimmed)"
                stroke-width="0.5"
              />
              <rect
                x={boxLeft()}
                y={ground() - x(size().base.height)}
                width={x(size().base.width)}
                height={x(size().base.height)}
                fill="none"
                stroke="var(--salp-text-muted)"
                stroke-width="0.6"
                stroke-dasharray="2 1.5"
              />
              <rect
                x={boxLeft()}
                y={ground() - x(size().draft.height)}
                width={x(size().draft.width)}
                height={x(size().draft.height)}
                fill="color-mix(in srgb, var(--salp-accent) 18%, transparent)"
                stroke="var(--salp-accent)"
                stroke-width="0.8"
              />
            </svg>
            <figcaption class="flex flex-wrap gap-x-3 text-[0.6875rem] text-[var(--salp-text-muted)]">
              <span>{`Box ${size().draft.width} × ${size().draft.height} (was ${size().base.width} × ${size().base.height})`}</span>
              <Show when={size().draft.scale !== size().base.scale}>
                <span>{`Scale ${size().draft.scale}× (was ${size().base.scale}×)`}</span>
              </Show>
              <span>Grey: a player</span>
            </figcaption>
          </figure>
        )
      }}
    </Show>
  )
}
