import { For, Show, untrack } from 'solid-js'
import { Button, Icon, SegmentedControl, Select, ToggleButton } from '@salpland/ui'
import {
  createCurveGraph,
  type CurveGraphInput
} from '../../../app/features/shared/curveGraph/createCurveGraph'
import { CurveGraphView } from '../studio/CurveGraphView'
import type { ModelController } from './useModelRuntime'

const AXES = [
  { label: 'X', color: '#ef4444' },
  { label: 'Y', color: '#22c55e' },
  { label: 'Z', color: '#3b82f6' }
] as const
const CHANNELS = ['position', 'rotation', 'scale'] as const

export function ModelGraph(props: { api: ModelController }) {
  const graph = untrack(() => props.api.graph)
  const input: CurveGraphInput = {
    axes: AXES,
    get identity() {
      return JSON.stringify([graph.clipId, graph.bone, graph.channel])
    },
    get keys() {
      return graph.keys
    },
    get locked() {
      return graph.locked
    },
    get duration() {
      return graph.duration
    },
    get selectedTime() {
      return graph.selectedTime
    },
    get samples() {
      return graph.samples
    },
    get currentTime() {
      return graph.currentTime
    },
    selectKey: time => graph.selectKey(time),
    commitKey: change => graph.commitKey(change),
    commitHandle: (time, axis, side, offset) => graph.commitHandle(time, axis, side, offset),
    seek: time => graph.seek(time),
    // Rotations are whole degrees unless Alt is held.
    roundValue: (value, free) =>
      graph.channel === 'rotation' && !free ? Math.round(value) : Number(value.toFixed(2))
  }
  const view = createCurveGraph(input)
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-1 p-2">
      <div class="flex flex-wrap items-center gap-1.5 text-2xs">
        <span class="flex min-w-0 items-center gap-1 truncate font-medium text-[var(--salp-text-highlighted)]">
          <Icon name="bone" size="xs" class="shrink-0 text-[var(--salp-text-muted)]" />
          {graph.bone ?? 'No bone selected'}
        </span>
        <SegmentedControl
          label="Graph channel"
          value={graph.channel}
          options={CHANNELS.map(channel => ({
            value: channel,
            label: channel[0]!.toUpperCase() + channel.slice(1)
          }))}
          onValueChange={channel => graph.setChannel(channel)}
        />
        <Show when={view.selectedKey()}>
          {key => (
            <Select
              ariaLabel="Keyframe interpolation"
              size="xs"
              value={key().interpolation ?? 'linear'}
              disabled={graph.locked || !key().editable}
              options={[
                { value: 'linear', label: 'Linear' },
                { value: 'catmullrom', label: 'Smooth' },
                { value: 'bezier', label: 'Bézier' }
              ]}
              onValueChange={value => {
                if (value === 'linear' || value === 'catmullrom' || value === 'bezier')
                  graph.interpolate(key().time, value)
              }}
            />
          )}
        </Show>
        <Show when={view.selectedKey()?.bezier}>
          <Button
            label={view.selectedKey()?.bezier?.linked ? 'Unlink handles' : 'Link handles'}
            disabled={graph.locked}
            size="xs"
            variant="ghost"
            onClick={() => {
              const key = view.selectedKey()
              if (key?.bezier) graph.linkHandles(key.time, !key.bezier.linked)
            }}
          />
        </Show>
        <div class="ms-auto flex gap-1">
          <For each={AXES}>
            {(axis, index) => (
              <ToggleButton
                pressed={view.visible[0]()[index()] ?? false}
                label={`Show ${axis.label} curve`}
                size="xs"
                variant="ghost"
                class="font-mono font-semibold"
                style={{ color: view.visible[0]()[index()] ? axis.color : undefined }}
                onPressedChange={value => {
                  view.visible[1](
                    view.visible[0]().map((entry, i) => (i === index() ? value : entry)) as [
                      boolean,
                      boolean,
                      boolean
                    ]
                  )
                }}
              >
                {axis.label}
              </ToggleButton>
            )}
          </For>
        </div>
      </div>
      <CurveGraphView
        graph={input}
        view={view}
        ariaLabel={`${graph.channel} curves for ${graph.bone}`}
        empty={
          graph.bone ? undefined : (
            <p class="grid h-full place-items-center text-xs text-[var(--salp-text-muted)]">
              Select a bone to see its curves.
            </p>
          )
        }
      />
      <Show when={graph.status}>
        <p role="status" class="text-2xs text-[var(--salp-text-muted)]">
          {graph.status}
        </p>
      </Show>
    </div>
  )
}
