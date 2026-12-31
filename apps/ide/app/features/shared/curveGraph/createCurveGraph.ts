import { untrack } from '@solidjs/signals'
import {
  createMemo as computed,
  onCleanup as onBeforeUnmount,
  onSettled as onMounted,
  createSignal as ref,
  createEffect
} from '@solidjs/signals'
import {
  graphValueRange,
  sampleBezierSegment,
  type BezierVec3,
  type GraphKeyframe
} from '@salplabs/editor-model'
import { studioGraphNudge } from '~/utils/studioInteractions'

export type CurveGraphSamples = {
  times: readonly number[]
  /** One value per axis, or `null` where the curve cannot be computed. */
  values: readonly (readonly number[] | null)[]
}
type CurveGraphAxis = { label: string; color: string }

/**
 * Keys over time that a graph draws and edits. A model channel has three axes;
 * a particle curve has one, and leaves the others 0.
 */
export type CurveGraphInput = {
  readonly axes: readonly CurveGraphAxis[]
  /** What is shown. A change ends any drag. */
  readonly identity: string
  readonly keys: readonly GraphKeyframe[]
  readonly locked: boolean
  readonly duration: number
  readonly selectedTime: number | null
  readonly samples: CurveGraphSamples | null
  /** `null` hides the playhead: this curve does not follow the clock. */
  readonly currentTime: number | null
  selectKey(time: number): void
  commitKey(change: { from: number; to: number; axis?: 0 | 1 | 2; value?: number }): void
  commitHandle(
    time: number,
    axis: 0 | 1 | 2,
    side: 'left' | 'right',
    offset: { time: number; value: number }
  ): void
  seek(time: number): void
  addKey?(time: number): void
  removeKey?(time: number): void
  /** The key only moves up and down. */
  fixedTime?(key: GraphKeyframe): boolean
  /** Handles only turn: the format places them itself. */
  readonly fixedHandleTime?: boolean
  /** Round a dragged value; two decimals by default. */
  roundValue?(value: number, free: boolean): number
  /** Compute the curve for keys that are being dragged. */
  resample?(keys: readonly CurveGraphPreviewKey[]): CurveGraphSamples | null
}
type CurveGraphPreviewKey = {
  time: number
  value: (number | null)[]
  handles: GraphKeyframe['bezier']
}
export type CurveGraph = ReturnType<typeof createCurveGraph>

/** A published time may be rounded. Only restore an approximate selection
 * when no exact key exists and just one key is close enough. */
export function selectedCurveKeyIndex(
  keys: readonly { time: number }[],
  time: number | null
): number {
  if (time === null) return -1
  const exact = keys.findIndex(key => key.time === time)
  if (exact >= 0) return exact
  let match = -1
  for (const [index, key] of keys.entries()) {
    if (Math.abs(key.time - time) >= 1e-6) continue
    if (match >= 0) return -1
    match = index
  }
  return match
}

export function createCurveGraph(graph: CurveGraphInput) {
  type Axis = 0 | 1 | 2
  type Side = 'left' | 'right'
  const PAD_X = 36
  const PAD_Y = 10
  const host = ref<HTMLElement | null>(null)
  const size = ref({ width: 600, height: 160 })
  const visible = ref<[boolean, boolean, boolean]>([true, true, true])
  type Capture = { element: Element; pointer: number }
  type Range = { min: number; max: number }
  const drag = ref<
    | (Capture & {
        from: number
        to: number
        axis: Axis | null
        editable: boolean
        fixedTime: boolean
        startX: number
        startY: number
        startValue: number
        value: number
        range: Range
        span: number
        width: number
      })
    | null
  >(null)
  const handleDrag = ref<
    | (Capture & {
        time: number
        axis: Axis
        side: Side
        startX: number
        startY: number
        startTime: number
        startValue: number
        offsetTime: number
        offsetValue: number
        range: Range
        span: number
        width: number
      })
    | null
  >(null)
  let observer: ResizeObserver | null = null
  onMounted(() =>
    untrack(() => {
      const hostValue1 = host[0]()
      if (!hostValue1 || typeof ResizeObserver === 'undefined') return
      observer = new ResizeObserver(([entry]) => {
        if (entry)
          size[1]({
            width: Math.max(120, entry.contentRect.width),
            height: Math.max(80, entry.contentRect.height)
          })
      })
      observer.observe(hostValue1)
    })
  )
  function release(capture: Capture | null) {
    if (capture?.element.hasPointerCapture?.(capture.pointer))
      capture.element.releasePointerCapture(capture.pointer)
  }
  function cancelDrag() {
    const key = drag[0]()
    const handle = handleDrag[0]()
    drag[1](null)
    handleDrag[1](null)
    release(key)
    release(handle)
  }
  createEffect(
    () => [graph.identity, graph.keys, graph.locked] as const,
    () => untrack(cancelDrag),
    { defer: true }
  )
  onBeforeUnmount(() => {
    observer?.disconnect()
    cancelDrag()
  })
  const span = computed(() => Math.max(graph.duration, 0.05))
  const selectedKey = computed(
    () => graph.keys[selectedCurveKeyIndex(graph.keys, graph.selectedTime)]
  )
  const liveRange = computed(() => {
    const values: Array<number | null> = []
    const shown = (axis: number) => axis < graph.axes.length && visible[0]()[axis]
    for (const sample of graph.samples?.values ?? [])
      sample?.forEach((value, axis) => {
        if (shown(axis)) values.push(value)
      })
    for (const key of graph.keys)
      key.value.forEach((value, axis) => {
        if (!shown(axis)) return
        values.push(value)
        if (key === selectedKey() && key.bezier && value !== null) {
          values.push(value + key.bezier.leftValue[axis]!, value + key.bezier.rightValue[axis]!)
        }
      })
    return graphValueRange(values)
  })
  const range = computed(() => drag[0]()?.range ?? handleDrag[0]()?.range ?? liveRange())
  function x(time: number) {
    return PAD_X + (time / span()) * (size[0]().width - PAD_X - 8)
  }
  function y(value: number) {
    const rangeValue2 = range()
    return (
      PAD_Y +
      (1 - (value - rangeValue2.min) / (rangeValue2.max - rangeValue2.min)) *
        (size[0]().height - PAD_Y * 2)
    )
  }
  function timeAtX(pixel: number) {
    const spanValue3 = span()
    return Math.min(
      spanValue3,
      Math.max(0, ((pixel - PAD_X) / (size[0]().width - PAD_X - 8)) * spanValue3)
    )
  }
  function displayTime(key: GraphKeyframe) {
    const dragValue4 = drag[0]()
    return dragValue4?.from === key.time ? dragValue4.to : key.time
  }
  function keyValue(key: GraphKeyframe, axis: Axis): number | null {
    const dragValue5 = drag[0]()
    return dragValue5?.from === key.time && dragValue5.axis === axis
      ? dragValue5.value
      : key.value[axis]
  }
  function handleOffset(key: GraphKeyframe, axis: Axis, side: Side) {
    const current = handleDrag[0]()
    if (current?.time === key.time && current.axis === axis) {
      const sign = current.side === side ? 1 : key.bezier?.linked ? -1 : 0
      if (sign) return { time: sign * current.offsetTime, value: sign * current.offsetValue }
    }
    return {
      time: key.bezier![side === 'left' ? 'leftTime' : 'rightTime'][axis],
      value: key.bezier![side === 'left' ? 'leftValue' : 'rightValue'][axis]
    }
  }
  function neighbor(key: GraphKeyframe, side: Side) {
    const index = graph.keys.indexOf(key)
    return graph.keys[index + (side === 'left' ? -1 : 1)]
  }
  function canShowHandle(key: GraphKeyframe, side: Side): boolean {
    const other = neighbor(key, side)
    return !!other?.editable && other.interpolation !== 'catmullrom'
  }
  function handleTime(key: GraphKeyframe, axis: Axis, side: Side) {
    const limit = neighbor(key, side)?.time ?? key.time
    const authored = key.time + handleOffset(key, axis, side).time
    return side === 'left'
      ? Math.max(limit, Math.min(key.time, authored))
      : Math.min(limit, Math.max(key.time, authored))
  }
  function handleValue(key: GraphKeyframe, axis: Axis, side: Side) {
    return key.value[axis]! + handleOffset(key, axis, side).value
  }
  const valueTicks = computed(() => {
    const rangeValue6 = range()
    const raw = (rangeValue6.max - rangeValue6.min) / 4
    const magnitude = 10 ** Math.floor(Math.log10(raw))
    const step =
      [1, 2, 5, 10].map(factor => factor * magnitude).find(candidate => candidate >= raw) ?? raw
    const ticks: number[] = []
    for (
      let value = Math.ceil(rangeValue6.min / step) * step;
      value <= rangeValue6.max;
      value += step
    )
      ticks.push(Number(value.toFixed(6)))
    return ticks
  })
  const timeTicks = computed(() => {
    const spanValue7 = span()
    const raw = spanValue7 / 6
    const magnitude = 10 ** Math.floor(Math.log10(raw))
    const step =
      [1, 2, 5, 10].map(factor => factor * magnitude).find(candidate => candidate >= raw) ?? raw
    const ticks: number[] = []
    for (let time = 0; time <= spanValue7 + 1e-9; time += step) ticks.push(Number(time.toFixed(4)))
    return ticks
  })
  const previewKeys = computed(() =>
    graph.keys
      .map(key => {
        const bezier = key.bezier
          ? {
              ...key.bezier,
              leftTime: [...key.bezier.leftTime] as BezierVec3,
              leftValue: [...key.bezier.leftValue] as BezierVec3,
              rightTime: [...key.bezier.rightTime] as BezierVec3,
              rightValue: [...key.bezier.rightValue] as BezierVec3
            }
          : undefined
        if (bezier)
          for (const axis of [0, 1, 2] as const)
            for (const side of ['left', 'right'] as const) {
              const offset = handleOffset(key, axis, side)
              bezier[side === 'left' ? 'leftTime' : 'rightTime'][axis] = offset.time
              bezier[side === 'left' ? 'leftValue' : 'rightValue'][axis] = offset.value
            }
        return {
          time: displayTime(key),
          value: [0, 1, 2].map(axis => keyValue(key, axis as Axis)),
          handles: bezier
        }
      })
      .sort((a, b) => a.time - b.time)
  )
  /** What the format computes for the keys as they are dragged, when it can. */
  const samples = computed(() =>
    (drag[0]() || handleDrag[0]()) && graph.resample ? graph.resample(previewKeys()) : graph.samples
  )
  const curves = computed(() =>
    graph.axes.map((_, axis) => {
      const shown = samples()
      if (!visible[0]()[axis] || !shown) return []
      const segments: string[] = []
      let current: string[] = []
      shown.times.forEach((time, index) => {
        let sample = shown.values[index]
        const previewKeysValue8 = previewKeys()
        const right = previewKeysValue8.findIndex(key => key.time >= time)
        const a = previewKeysValue8[right - 1]
        const b = previewKeysValue8[right]
        if (
          !graph.resample &&
          (handleDrag[0]() || drag[0]()) &&
          a &&
          b &&
          (a.handles || b.handles) &&
          a.value.every(value => value !== null) &&
          b.value.every(value => value !== null)
        ) {
          sample = sampleBezierSegment(
            { ...a, value: a.value as BezierVec3 },
            { ...b, value: b.value as BezierVec3 },
            time
          )
        }
        if (!sample) {
          if (current.length > 1) segments.push(current.join(' '))
          current = []
          return
        }
        current.push(`${x(time).toFixed(1)},${y(sample[axis] ?? 0).toFixed(1)}`)
      })
      if (current.length > 1) segments.push(current.join(' '))
      return segments
    })
  )
  function onGraphKeydown(event: KeyboardEvent, key: GraphKeyframe, axis: Axis | null) {
    if ((event.key === 'Delete' || event.key === 'Backspace') && graph.removeKey && !graph.locked) {
      event.preventDefault()
      event.stopPropagation()
      return graph.removeKey(key.time)
    }
    const nudge = studioGraphNudge(event)
    if (
      !nudge ||
      graph.locked ||
      (nudge.axis === 'time' && graph.fixedTime?.(key)) ||
      (nudge.axis === 'value' && (!key.editable || axis === null || key.value[axis] === null))
    )
      return
    event.preventDefault()
    event.stopPropagation()
    if (nudge.axis === 'time')
      graph.commitKey({
        from: key.time,
        to: Math.max(0, Math.min(graph.duration, key.time + nudge.delta))
      })
    else if (axis !== null && key.value[axis] !== null)
      graph.commitKey({
        from: key.time,
        to: key.time,
        axis,
        value: Number((key.value[axis]! + nudge.delta).toFixed(4))
      })
  }
  function onKeyPointerDown(event: PointerEvent, key: GraphKeyframe, axis: Axis | null) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    graph.selectKey(key.time)
    if (graph.locked) return
    cancelDrag()
    const element = event.currentTarget as Element
    element.setPointerCapture(event.pointerId)
    const value = axis === null ? 0 : (key.value[axis] ?? 0)
    drag[1]({
      element,
      pointer: event.pointerId,
      from: key.time,
      to: key.time,
      axis,
      editable: key.editable,
      fixedTime: graph.fixedTime?.(key) ?? false,
      startX: event.clientX,
      startY: event.clientY,
      startValue: value,
      value,
      range: { ...liveRange() },
      span: span(),
      width: size[0]().width
    })
  }
  function onKeyPointerMove(event: PointerEvent) {
    const previous = drag[0]()
    if (!previous || previous.pointer !== event.pointerId) return
    const current = { ...previous }
    const dx = event.clientX - current.startX
    const dy = event.clientY - current.startY
    const fine = event.shiftKey ? 0.1 : 1
    if (!event.altKey && !current.fixedTime && Math.abs(dx) >= 4)
      current.to = Math.min(
        current.span,
        Math.max(
          0,
          Number(
            (current.from + ((dx * current.span) / (current.width - PAD_X - 8)) * fine).toFixed(2)
          )
        )
      )
    if (
      current.axis !== null &&
      current.editable &&
      !event.ctrlKey &&
      !event.metaKey &&
      Math.abs(dy) >= 4
    ) {
      const next =
        current.startValue -
        ((dy * (current.range.max - current.range.min)) / (size[0]().height - PAD_Y * 2)) * fine
      current.value = graph.roundValue?.(next, event.altKey) ?? Number(next.toFixed(2))
    }
    drag[1](current)
  }
  function onKeyPointerUp(event: PointerEvent) {
    const current = drag[0]()
    if (!current || current.pointer !== event.pointerId) return
    drag[1](null)
    release(current)
    if (current.from !== current.to || current.startValue !== current.value)
      graph.commitKey({
        from: current.from,
        to: current.to,
        ...(current.axis !== null && current.editable
          ? { axis: current.axis, value: current.value }
          : {})
      })
  }
  function onHandlePointerDown(event: PointerEvent, key: GraphKeyframe, axis: Axis, side: Side) {
    if (event.button !== 0 || graph.locked) return
    event.preventDefault()
    event.stopPropagation()
    cancelDrag()
    const element = event.currentTarget as Element
    element.setPointerCapture(event.pointerId)
    const offset = handleOffset(key, axis, side)
    handleDrag[1]({
      element,
      pointer: event.pointerId,
      time: key.time,
      axis,
      side,
      startX: event.clientX,
      startY: event.clientY,
      startTime: offset.time,
      startValue: offset.value,
      offsetTime: offset.time,
      offsetValue: offset.value,
      range: { ...liveRange() },
      span: span(),
      width: size[0]().width
    })
  }
  function onHandlePointerMove(event: PointerEvent) {
    const previous = handleDrag[0]()
    if (!previous || previous.pointer !== event.pointerId) return
    const current = { ...previous }
    const key = graph.keys.find(key => key.time === current.time)!
    const duration = Math.abs((neighbor(key, current.side)?.time ?? key.time) - key.time)
    const time =
      current.startTime +
      ((event.clientX - current.startX) * current.span) / (current.width - PAD_X - 8)
    if (!graph.fixedHandleTime)
      current.offsetTime = Number(
        (current.side === 'left'
          ? Math.max(-duration, Math.min(0, time))
          : Math.min(duration, Math.max(0, time))
        ).toFixed(6)
      )
    current.offsetValue = Number(
      (
        current.startValue -
        (((event.clientY - current.startY) * (current.range.max - current.range.min)) /
          (size[0]().height - PAD_Y * 2)) *
          (event.shiftKey ? 0.1 : 1)
      ).toFixed(4)
    )
    handleDrag[1](current)
  }
  function onHandlePointerUp(event: PointerEvent) {
    const current = handleDrag[0]()
    if (!current || current.pointer !== event.pointerId) return
    handleDrag[1](null)
    release(current)
    if (current.startTime !== current.offsetTime || current.startValue !== current.offsetValue)
      graph.commitHandle(current.time, current.axis, current.side, {
        time: current.offsetTime,
        value: current.offsetValue
      })
  }
  function onBackgroundPointerDown(event: PointerEvent) {
    const hostValue9 = host[0]()
    if (event.button !== 0 || !hostValue9 || graph.currentTime === null) return
    graph.seek(Number(timeAtX(event.clientX - hostValue9.getBoundingClientRect().left).toFixed(2)))
  }
  /** Double-click adds a key on the curve. */
  function onBackgroundDoubleClick(event: MouseEvent) {
    const element = host[0]()
    if (graph.locked || !element) return
    graph.addKey?.(timeAtX(event.clientX - element.getBoundingClientRect().left))
  }
  return {
    PAD_X,
    host,
    size,
    visible,
    drag,
    cancelDrag,
    span,
    selectedKey,
    x,
    y,
    displayTime,
    keyValue,
    canShowHandle,
    handleTime,
    handleValue,
    valueTicks,
    timeTicks,
    curves,
    onGraphKeydown,
    onKeyPointerDown,
    onKeyPointerMove,
    onKeyPointerUp,
    onHandlePointerDown,
    onHandlePointerMove,
    onHandlePointerUp,
    onBackgroundPointerDown,
    onBackgroundDoubleClick
  }
}
