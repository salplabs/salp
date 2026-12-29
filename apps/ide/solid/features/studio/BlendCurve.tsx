import { createMemo, createSignal, For, untrack } from 'solid-js'
import { Button, NumberScrubField, ToolbarButton } from '@salpland/ui'
import type { GraphKeyframe, TimedChange } from '@salpland/editor-model'
import {
  createCurveGraph,
  type CurveGraphInput
} from '../../../app/features/shared/curveGraph/createCurveGraph'
import { CurveGraphView } from './CurveGraphView'

/** Bedrock evaluates the outgoing state's weight linearly between these points. */
export function BlendCurve(props: {
  name: string
  curve: Record<string, number>
  locked: boolean
  edit: (change: TimedChange<number>) => void
  linear: (seconds: number) => void
}) {
  const stamps = createMemo(() => Object.keys(props.curve).sort((a, b) => Number(a) - Number(b)))
  const keys = createMemo<GraphKeyframe[]>(() =>
    stamps().map(stamp => ({
      time: Number(stamp),
      value: [props.curve[stamp]!, 0, 0],
      editable: true
    }))
  )
  const [selected, select] = createSignal<number | null>(() => (props.name, null))
  const stampOf = (time: number) => stamps().find(key => Number(key) === time)
  const end = () => keys().at(-1)?.time ?? 0
  const samples = (points: readonly { time: number; value: (number | null)[] }[]) => ({
    times: points.map(p => p.time),
    values: points.map(p => [p.value[0]!])
  })
  function add(time: number) {
    if (stampOf(time) !== undefined || props.locked) return
    const right = keys().findIndex(key => key.time > time)
    const a = keys()[right - 1],
      b = keys()[right]
    const value =
      a && b
        ? a.value[0]! + ((b.value[0]! - a.value[0]!) * (time - a.time)) / (b.time - a.time)
        : (b?.value[0] ?? 0)
    props.edit({ kind: 'add', time: String(time), value })
    select(time)
  }
  const graph: CurveGraphInput = {
    axes: [{ label: 'Weight', color: 'var(--salp-accent)' }],
    get identity() {
      return props.name
    },
    get keys() {
      return keys()
    },
    get locked() {
      return props.locked
    },
    get duration() {
      return Math.max(0.1, end())
    },
    get selectedTime() {
      return selected()
    },
    get samples() {
      return samples(keys())
    },
    currentTime: null,
    selectKey: select,
    seek: select,
    commitHandle() {},
    resample: samples,
    commitKey({ from, to, value }) {
      const stamp = stampOf(from)
      if (stamp === undefined || props.locked) return
      props.edit({ kind: 'edit', from: stamp, time: from === to ? stamp : String(to), value })
      select(to)
    },
    addKey: add,
    removeKey(time) {
      const from = stampOf(time)
      if (from !== undefined && !props.locked) props.edit({ kind: 'remove', from })
    }
  }
  const view = untrack(() => createCurveGraph(graph))
  return (
    <section aria-label="Blend curve" class="flex flex-col gap-2">
      <div class="flex items-center gap-1">
        <span class="flex-1 text-xs font-medium">Blend out</span>
        <Button
          size="xs"
          icon="plus"
          label="Add point"
          onClick={() => add(Number((end() + 0.1).toFixed(6)))}
        />
        <Button size="xs" label="Use linear blend" onClick={() => props.linear(end())} />
      </div>
      <div class="flex h-44">
        <CurveGraphView graph={graph} view={view} ariaLabel="Outgoing weight over time" />
      </div>
      <div class="grid grid-cols-2 gap-1 pe-7 text-2xs text-[var(--salp-text-muted)]">
        <span>Time (s)</span>
        <span>Outgoing weight</span>
      </div>
      <For each={stamps()}>
        {stamp => (
          <div class="flex items-center gap-1">
            <NumberScrubField
              size="xs"
              ariaLabel={'Time at ' + stamp}
              value={Number(stamp)}
              min={0}
              step={0.05}
              digits={4}
              unit="s"
              onValueChange={to => graph.commitKey({ from: Number(stamp), to })}
            />
            <NumberScrubField
              size="xs"
              ariaLabel={'Weight at ' + stamp}
              value={props.curve[stamp]!}
              step={0.05}
              digits={4}
              onValueChange={value =>
                graph.commitKey({ from: Number(stamp), to: Number(stamp), value })
              }
            />
            <ToolbarButton
              size="xs"
              label={'Remove point at ' + stamp}
              tooltip="Remove point"
              icon="trash-2"
              onClick={() => graph.removeKey?.(Number(stamp))}
            />
          </div>
        )}
      </For>
    </section>
  )
}
