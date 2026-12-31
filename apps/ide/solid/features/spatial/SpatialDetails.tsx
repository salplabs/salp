import { action, createEffect, createOptimistic, createSignal, For, Show, untrack } from 'solid-js'
import { Alert, Button, InspectorSection, VectorField } from '@salplabs/ui'
import type { StructureResource } from '../../../app/features/structure/structureResource'
import type { WorldPreviewResource } from '../../../app/features/world/worldResource'
import type { SpatialRuntime } from './useSpatialRuntime'

const generatorLabel = (value: number | null | undefined) =>
  value == null
    ? '—'
    : value === 5
      ? 'Void'
      : value === 2
        ? 'Superflat'
        : value === 1
          ? 'Overworld'
          : `Generator ${value}`
function Facts(props: { entries: readonly (readonly [string, unknown])[] }) {
  return (
    <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      <For each={props.entries}>
        {entry => (
          <>
            <dt class="text-[var(--salp-text-muted)]">{entry[0]}</dt>
            <dd class="min-w-0 truncate tabular-nums text-[var(--salp-text)]">
              {String(entry[1] ?? '—')}
            </dd>
          </>
        )}
      </For>
    </dl>
  )
}
export function SpatialDetails(props: { runtime: SpatialRuntime }) {
  const r = props.runtime
  return (
    <Show when={r.kind === 'world'} fallback={<StructureDetails runtime={r} />}>
      <InspectorSection density="dense" collapsible icon="globe" label="World">
        <Facts
          entries={(() => {
            const state = (r.resource() as WorldPreviewResource | undefined)?.value.value
            const metadata = state?.metadata
            return [
              [
                'Name',
                metadata?.levelNameFile ??
                  metadata?.levelDatName ??
                  state?.sessionName ??
                  r.props.path.split('/').filter(Boolean).pop()
              ],
              ['Generator', generatorLabel(metadata?.generator)],
              ['Seed', metadata?.randomSeed],
              ['Storage', metadata?.storageVersion],
              ['Chunk columns', state?.descriptor.columnCount ?? 0],
              [
                'Loaded regions',
                'stats' in r.source
                  ? `${r.source.stats().regions} (+${r.source.stats().loading} loading)`
                  : 0
              ],
              ['Distant regions', 'stats' in r.source ? r.source.stats().coarse : 0],
              ['View distance', `${r.props.worldRenderDistance} chunks`],
              ['Far distance', `${r.props.worldFarDistance ?? 0} chunks`]
            ]
          })()}
        />
      </InspectorSection>
      <InspectorSection
        label="Changes"
        icon="rotate-ccw"
        density="dense"
        collapsible
        description="Edits stay staged in this session until you save the world. Reverting discards every staged edit."
      >
        <Button
          size="xs"
          variant="soft"
          icon="rotate-ccw"
          disabled={!r.resource()?.dirty.value || r.studio.busy[0]()}
          onClick={() => void r.revert()}
        >
          Revert staged edits
        </Button>
      </InspectorSection>
    </Show>
  )
}
function StructureDetails(props: { runtime: SpatialRuntime }) {
  const r = props.runtime
  const resource = () => r.resource() as StructureResource | undefined
  const size = () => resource()?.value.value?.preview.size
  const initialSize = untrack(size)
  const [dimensions, setDimensions] = createSignal([
    initialSize?.x ?? 1,
    initialSize?.y ?? 1,
    initialSize?.z ?? 1
  ])
  const [resizing, setResizing] = createOptimistic(false),
    [error, setError] = createSignal<string | null>(null)
  let previousSize = ''
  createEffect(
    () => {
      const current = size()
      return {
        resizing: resizing(),
        dimensions: current ? [current.x, current.y, current.z] : null
      }
    },
    snapshot => {
      const key = snapshot.dimensions?.join(':') ?? ''
      if (snapshot.resizing || key === previousSize) return
      previousSize = key
      if (snapshot.dimensions) setDimensions(snapshot.dimensions)
    }
  )
  const resize = action(function* () {
    if (resizing() || !r.studio.editable() || !resource()) return
    const [x, y, z] = dimensions().map(Math.round) as [number, number, number]
    if (
      ![x, y, z].every(value => Number.isInteger(value) && value >= 1 && value <= 256) ||
      x * y * z > 2_000_000
    ) {
      setError('Use 1–256 blocks per axis and at most 2,000,000 blocks in total.')
      return
    }
    setError(null)
    setResizing(true)
    try {
      yield resource()!.resize({ x, y, z })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setResizing(false)
    }
  })
  return (
    <>
      <InspectorSection density="dense" collapsible icon="info" label="Contents">
        <Facts
          entries={[
            ['Block types', resource()?.value.value?.preview.palette.length ?? 0],
            ['Entities', resource()?.value.value?.preview.entities?.length ?? 0]
          ]}
        />
        <Button
          size="xs"
          variant="soft"
          icon="scan"
          class="w-full"
          onClick={() => r.studio.selectAll()}
        >
          Select everything
        </Button>
      </InspectorSection>
      <InspectorSection
        label="Size"
        icon="ruler"
        density="dense"
        collapsible
        description="Shrinking removes blocks outside the new size. Undo restores them."
      >
        <VectorField
          label="Width / Height / Depth"
          value={dimensions()}
          onValueChange={setDimensions}
          min={1}
          max={256}
          step={1}
          disabled={!r.studio.editable() || resizing()}
        />
        <Button
          size="xs"
          loading={resizing()}
          disabled={!r.studio.editable()}
          onClick={() => void resize()}
        >
          Apply size
        </Button>
        <Show when={error()}>
          <Alert tone="danger" title="Cannot resize structure" description={error()!} />
        </Show>
      </InspectorSection>
      <Show when={resource()?.value.value?.diagnostics?.length}>
        <InspectorSection density="dense" collapsible icon="triangle-alert" label="Diagnostics">
          <For each={resource()?.value.value?.diagnostics}>
            {diagnostic => (
              <p class="text-xs text-[var(--salp-warning)]">{`${diagnostic.path}: ${diagnostic.message}`}</p>
            )}
          </For>
        </InspectorSection>
      </Show>
    </>
  )
}
