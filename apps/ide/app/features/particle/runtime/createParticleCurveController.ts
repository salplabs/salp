import { onCleanup } from '@solidjs/signals'
import {
  PARTICLE_CURVE_GRAPH_TOP,
  particleCurveGraphExtent,
  particleCurveGraphValueFromNormalized,
  particleCurveGraphY,
  particleCurveHandlePoint,
  particleCurveSlopeFromHandle,
  particleValueIdentity
} from '@salplabs/editor-particle'
import { studioGraphNudge, studioLiteralNumber } from '~/workbench/studio/studioInteractions'
import { PARTICLE_CURVE_TYPES } from '../particleStudioData'

type CurveRecord = Record<string, unknown>

type ParticleCurveProps = {
  modelValue: unknown
  sourcePath: string
  fieldKey: string
}

export function createParticleCurveController(
  props: ParticleCurveProps,
  emit: (name: 'commit' | 'gesture-start' | 'gesture-end', value?: Record<string, unknown>) => void
) {
  const curveTypeOptions = PARTICLE_CURVE_TYPES

  let dragCleanup: (() => void) | null = null

  function curves(): Array<{ name: string; value: CurveRecord }> {
    if (
      !props.modelValue ||
      typeof props.modelValue !== 'object' ||
      Array.isArray(props.modelValue)
    )
      return []
    return Object.entries(props.modelValue as Record<string, unknown>).map(([name, value]) => ({
      name,
      value:
        value && typeof value === 'object' && !Array.isArray(value) ? (value as CurveRecord) : {}
    }))
  }

  function commit(next: Array<{ name: string; value: CurveRecord }>) {
    const curvesByName: Record<string, unknown> = Object.create(null)
    for (const [index, entry] of next.entries()) {
      const requestedName = entry.name.trim() || `curve_${index + 1}`
      let name = requestedName
      let suffix = 2
      while (Object.hasOwn(curvesByName, name)) {
        name = `${requestedName}_${suffix++}`
      }
      curvesByName[name] = serializeCurveValue(entry.value)
    }
    emit('commit', curvesByName)
  }

  function curveIdentity(curve: { name: string; value: CurveRecord }): string {
    return curve.name
  }

  function nodeNumber(value: unknown): number {
    if (typeof value === 'number') return value
    if (typeof value === 'string') return Number(value) || 0
    if (Array.isArray(value)) return Number(value.at(-1)) || 0
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>
      return Number(record.value ?? record.left_value ?? record.right_value) || 0
    }
    return 0
  }

  function rawNodes(value: CurveRecord): unknown[] {
    if (Array.isArray(value.nodes)) return value.nodes
    if (!value.nodes || typeof value.nodes !== 'object') return []
    return Object.entries(value.nodes as Record<string, unknown>)
      .map(([time, node]) => ({
        time: Number(time),
        ...(node && typeof node === 'object' && !Array.isArray(node)
          ? (node as Record<string, unknown>)
          : { value: node })
      }))
      .sort((left, right) => Number(left.time) - Number(right.time))
  }

  function nodesForType(value: CurveRecord, type: string): unknown[] {
    const current = rawNodes(value)
    if (type === 'bezier_chain') {
      const first = nodeNumber(current[0])
      const last = nodeNumber(current.at(-1))
      return [
        { time: 0, left_value: first, right_value: first, left_slope: 0, right_slope: 0 },
        { time: 1, left_value: last, right_value: last, left_slope: 0, right_slope: 0 }
      ]
    }
    const values = current.map(nodeNumber)
    if (type === 'bezier')
      return [
        ...values.slice(0, 4),
        ...Array.from({ length: Math.max(0, 4 - values.length) }, () => 0)
      ].slice(0, 4)
    return values
  }

  function curveKey(value: number): string {
    return String(value)
  }

  function serializeCurveValue(value: CurveRecord): CurveRecord {
    if (value.type !== 'bezier_chain' || !Array.isArray(value.nodes)) return value
    const nodesByTime: Record<string, unknown> = {}
    for (const [index, node] of value.nodes.entries()) {
      const record: CurveRecord =
        node && typeof node === 'object' && !Array.isArray(node)
          ? { ...(node as CurveRecord) }
          : { value: node }
      const time = Number.isFinite(Number(record.time))
        ? Number(record.time)
        : value.nodes.length <= 1
          ? 0
          : index / (value.nodes.length - 1)
      Reflect.deleteProperty(record, 'time')
      nodesByTime[curveKey(time)] = record
    }
    return { ...value, nodes: nodesByTime }
  }

  function update(index: number, patch: CurveRecord, expectedName: string) {
    const next = curves()
    const current = next[index]
    if (!current || curveIdentity(current) !== expectedName) return
    const value = { ...current.value, ...patch }
    if (patch.type !== undefined && patch.type !== current.value.type) {
      value.nodes = nodesForType(current.value, String(patch.type))
    }
    next[index] = { ...current, value }
    commit(next)
  }

  function rename(index: number, name: string, expectedName: string) {
    const next = curves()
    const current = next[index]
    const normalizedName = name.trim()
    if (!current || curveIdentity(current) !== expectedName || !normalizedName) return
    if (next.some((entry, entryIndex) => entryIndex !== index && entry.name === normalizedName))
      return
    next[index] = { ...current, name: normalizedName }
    commit(next)
  }

  function add() {
    commit([
      ...curves(),
      { name: `curve_${curves().length + 1}`, value: { type: 'linear', nodes: [0, 1, 0] } }
    ])
  }

  function remove(index: number, expectedName: string) {
    const next = curves()
    if (index < 0 || index >= next.length || curveIdentity(next[index]!) !== expectedName) return
    commit(next.filter((_, entry) => entry !== index))
  }

  function nodes(value: CurveRecord): unknown[] {
    return rawNodes(value)
  }

  function updateNodeValue(
    curveIndex: number,
    nodeIndex: number,
    value: unknown,
    expectedName: string,
    expectedNode: string
  ) {
    const curve = curves()[curveIndex]
    if (!curve || curveIdentity(curve) !== expectedName) return
    const next = [...nodes(curve.value)]
    if (
      nodeIndex < 0 ||
      nodeIndex >= next.length ||
      particleValueIdentity(next[nodeIndex]) !== expectedNode
    )
      return
    next[nodeIndex] = value
    update(curveIndex, { nodes: next }, expectedName)
  }

  function updateDraggedNode(
    curveIndex: number,
    nodeIndex: number,
    value: number,
    expectedName: string
  ) {
    const curve = curves()[curveIndex]
    const currentNode = curve ? nodes(curve.value)[nodeIndex] : undefined
    if (!curve || curveIdentity(curve) !== expectedName || currentNode === undefined) return
    if (currentNode && typeof currentNode === 'object' && !Array.isArray(currentNode)) {
      const record = { ...(currentNode as CurveRecord) }
      if ('left_value' in record || 'right_value' in record) {
        record.left_value = value
        record.right_value = value
      } else {
        record.value = value
      }
      updateNodeValue(
        curveIndex,
        nodeIndex,
        record,
        expectedName,
        particleValueIdentity(currentNode)
      )
      return
    }
    updateNodeValue(curveIndex, nodeIndex, value, expectedName, particleValueIdentity(currentNode))
  }

  function bindPointerDrag(onMove: (event: PointerEvent) => void) {
    dragCleanup?.()
    emit('gesture-start')
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanup = null
      emit('gesture-end')
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanup = onUp
  }

  function editableNode(node: unknown): boolean {
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      const record = node as Record<string, unknown>
      return ['value', 'left_value', 'right_value']
        .filter(key => key in record)
        .every(key => studioLiteralNumber(record[key]) !== null)
    }
    return studioLiteralNumber(node) !== null
  }
  function onNodeKeydown(event: KeyboardEvent, curveIndex: number, nodeIndex: number) {
    const curve = curves()[curveIndex]
    const node = curve ? nodes(curve.value)[nodeIndex] : null
    if (!curve || !editableNode(node)) return
    const nudge = studioGraphNudge(event)
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      removeNode(curveIndex, nodeIndex, curve.name, particleValueIdentity(node))
    } else if (nudge?.axis === 'value') {
      event.preventDefault()
      updateDraggedNode(
        curveIndex,
        nodeIndex,
        Number((nodeNumber(node) + nudge.delta).toFixed(4)),
        curve.name
      )
    }
  }
  function startNodeDrag(curveIndex: number, nodeIndex: number, event: PointerEvent) {
    const target = event.currentTarget as SVGCircleElement | null
    const svg = target?.ownerSVGElement
    const curve = curves()[curveIndex]
    if (!svg || !curve || !editableNode(nodes(curve.value)[nodeIndex])) return
    event.preventDefault()
    const updateFromPointer = (clientY: number) => {
      const bounds = svg.getBoundingClientRect()
      if (!bounds.height) return
      const values = nodes(curve.value).map(nodeNumber)
      const extent = particleCurveGraphExtent(values)
      const normalized = Math.max(
        0,
        Math.min(
          1,
          (bounds.bottom - clientY - PARTICLE_CURVE_GRAPH_TOP) /
            Math.max(1, bounds.height - PARTICLE_CURVE_GRAPH_TOP * 2)
        )
      )
      const value = Math.max(
        -256,
        Math.min(256, particleCurveGraphValueFromNormalized(normalized, extent))
      )
      updateDraggedNode(curveIndex, nodeIndex, Number(value.toFixed(3)), curve.name)
    }
    bindPointerDrag(move => updateFromPointer(move.clientY))
    updateFromPointer(event.clientY)
  }

  function chainHandleMeta(node: unknown, side: 'left' | 'right', extent: number) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null
    const record = node as CurveRecord
    const time = Number(record.time)
    if (!Number.isFinite(time)) return null
    const value =
      side === 'left'
        ? Number(record.left_value ?? record.right_value ?? 0)
        : Number(record.right_value ?? record.left_value ?? 0)
    const slope = side === 'left' ? Number(record.left_slope ?? 0) : Number(record.right_slope ?? 0)
    return particleCurveHandlePoint(
      time,
      Number.isFinite(value) ? value : 0,
      Number.isFinite(slope) ? slope : 0,
      side,
      extent
    )
  }

  function chainHandles(
    node: unknown,
    extent: number
  ): Array<{ side: 'left' | 'right'; x: number; y: number }> {
    return (['left', 'right'] as const).flatMap(side => {
      const handle = chainHandleMeta(node, side, extent)
      return handle ? [{ side, x: handle.x, y: handle.y }] : []
    })
  }

  function startHandleDrag(
    curveIndex: number,
    nodeIndex: number,
    side: 'left' | 'right',
    event: PointerEvent
  ) {
    const target = event.currentTarget as SVGCircleElement | null
    const svg = target?.ownerSVGElement
    const curve = curves()[curveIndex]
    const node = curve ? nodes(curve.value)[nodeIndex] : undefined
    if (!svg || !curve || !node || typeof node !== 'object' || Array.isArray(node)) return
    event.preventDefault()
    event.stopPropagation()
    // The document can publish an earlier move or skip straight to a later
    // one. Only accept this drag's writes and the current published node.
    const expectedNodes = [particleValueIdentity(node)]
    const updateFromPointer = (clientX: number, clientY: number) => {
      const current = curves()[curveIndex]
      const currentNode = current ? nodes(current.value)[nodeIndex] : undefined
      if (
        !current ||
        curveIdentity(current) !== curve.name ||
        !currentNode ||
        typeof currentNode !== 'object' ||
        Array.isArray(currentNode)
      )
        return
      const expectedNode = particleValueIdentity(currentNode)
      const published = expectedNodes.indexOf(expectedNode)
      if (published < 0) return
      expectedNodes.splice(0, published)
      const bounds = svg.getBoundingClientRect()
      if (!bounds.width || !bounds.height) return
      const values = nodes(current.value).map(nodeNumber)
      const extent = particleCurveGraphExtent(values)
      const handleTime = (clientX - bounds.left) / bounds.width
      const normalized = Math.max(
        0,
        Math.min(
          1,
          (bounds.bottom - clientY - PARTICLE_CURVE_GRAPH_TOP) /
            Math.max(1, bounds.height - PARTICLE_CURVE_GRAPH_TOP * 2)
        )
      )
      const handleValue = particleCurveGraphValueFromNormalized(normalized, extent)
      const record = { ...(currentNode as CurveRecord) }
      const nodeTime = Number(record.time)
      const nodeValue =
        side === 'left'
          ? Number(record.left_value ?? record.right_value ?? 0)
          : Number(record.right_value ?? record.left_value ?? 0)
      if (!Number.isFinite(nodeTime)) return
      const slope = particleCurveSlopeFromHandle(
        nodeTime,
        Number.isFinite(nodeValue) ? nodeValue : 0,
        handleTime,
        handleValue
      )
      if (side === 'left') record.left_slope = Number(slope.toFixed(3))
      else record.right_slope = Number(slope.toFixed(3))
      const next = particleValueIdentity(record)
      if (next !== expectedNodes.at(-1)) expectedNodes.push(next)
      updateNodeValue(curveIndex, nodeIndex, record, curve.name, expectedNode)
    }
    bindPointerDrag(move => updateFromPointer(move.clientX, move.clientY))
    updateFromPointer(event.clientX, event.clientY)
  }

  function addNode(curveIndex: number) {
    const curve = curves()[curveIndex]
    if (!curve) return
    const currentNodes = nodes(curve.value)
    const times =
      curve.value.type === 'bezier_chain'
        ? currentNodes
            .map(node =>
              Number(
                node && typeof node === 'object' && !Array.isArray(node)
                  ? (node as CurveRecord).time
                  : NaN
              )
            )
            .filter(time => Number.isFinite(time))
            .sort((left, right) => left - right)
        : []
    let nextTime = 0.5
    let largestGap = 0
    for (let index = 1; index < times.length; index++) {
      const gap = times[index]! - times[index - 1]!
      if (gap > largestGap) {
        largestGap = gap
        nextTime = (times[index]! + times[index - 1]!) / 2
      }
    }
    const nextNode =
      curve.value.type === 'bezier_chain'
        ? {
            time: nextTime,
            left_value: 0,
            right_value: 0,
            left_slope: 0,
            right_slope: 0
          }
        : 0
    update(curveIndex, { nodes: [...currentNodes, nextNode] }, curve.name)
  }

  function removeNode(
    curveIndex: number,
    nodeIndex: number,
    expectedName: string,
    expectedNode: string
  ) {
    const curve = curves()[curveIndex]
    if (!curve || curveIdentity(curve) !== expectedName) return
    const currentNodes = nodes(curve.value)
    if (
      currentNodes.length <= 2 ||
      nodeIndex < 0 ||
      nodeIndex >= currentNodes.length ||
      particleValueIdentity(currentNodes[nodeIndex]) !== expectedNode
    )
      return
    update(
      curveIndex,
      { nodes: currentNodes.filter((_, entry) => entry !== nodeIndex) },
      expectedName
    )
  }

  function curvePoints(value: CurveRecord): string {
    const curveNodes = nodes(value)
    const values = curveNodes.map(nodeNumber)
    if (!values.length) return ''
    const extent = particleCurveGraphExtent(values)
    return values
      .map((entry, index) => {
        const x = nodeX(curveNodes[index], index, values.length)
        const y = particleCurveGraphY(entry, extent)
        return `${x.toFixed(2)},${y.toFixed(2)}`
      })
      .join(' ')
  }

  function curveExtent(value: CurveRecord): number {
    return particleCurveGraphExtent(nodes(value).map(nodeNumber))
  }

  function nodeX(value: unknown, index: number, total: number): number {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const time = Number((value as Record<string, unknown>).time)
      if (Number.isFinite(time)) return Math.max(0, Math.min(100, time * 100))
    }
    return total === 1 ? 50 : (index / Math.max(1, total - 1)) * 100
  }

  onCleanup(() => dragCleanup?.())

  return {
    curveTypeOptions,
    curves,
    nodeNumber,
    update,
    rename,
    add,
    remove,
    nodes,
    updateNodeValue,
    updateDraggedNode,
    onNodeKeydown,
    startNodeDrag,
    chainHandles,
    startHandleDrag,
    addNode,
    removeNode,
    curvePoints,
    curveExtent,
    nodeX
  }
}
