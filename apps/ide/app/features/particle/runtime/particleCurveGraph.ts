import { createMemo, createSignal } from '@solidjs/signals'
import type { GraphKeyframe } from '@salplabs/editor-model'
import {
  addParticleGraphKey,
  convertParticleValue,
  linkParticleGraphKey,
  moveParticleGraphKey,
  particleComponentPointer,
  particleCurveTargets,
  particleGraphKeyFixed,
  particleGraphKeyLinked,
  particleTargetCurve,
  particleTargetCurveEdit,
  particleTargetSharedWith,
  removeParticleGraphKey,
  retypeParticleGraphCurve,
  sampleParticleGraphCurveAt,
  setParticleGraphSlope,
  withParticleGraphKeys,
  type ParticleGraphCurve,
  type ParticleGraphCurveType,
  type ParticleGraphKey
} from '@salplabs/editor-particle'
import {
  selectedCurveKeyIndex,
  type CurveGraphInput,
  type CurveGraphSamples
} from '~/features/shared/curveGraph/createCurveGraph'
import type { ParticleDocument } from './particleDocument'
import type { ParticleTraces } from './particleTraces'
import type { ParticleTransport } from './particleTransport'

const SIZE = particleComponentPointer('particle_appearance_billboard', 'size')
const TIMES = Array.from({ length: 129 }, (_, index) => index / 128)
const samplesOf = (curve: ParticleGraphCurve): CurveGraphSamples => ({
  times: TIMES,
  values: sampleParticleGraphCurveAt(curve, TIMES).map(value => [value])
})

/**
 * The graph editor: one value over 0–100 % of a particle's life. It edits the
 * curve behind the value, and gives a straight ramp a curve when it bends.
 */
export function createParticleCurveGraph(options: {
  document: ParticleDocument
  transport: ParticleTransport
  traces: ParticleTraces
  readOnly(): boolean
}) {
  const { document, transport, traces } = options
  const [open, writeOpen] = createSignal(false)
  const [chosen, setChosen] = createSignal<string | null>(null)
  const [selectedTime, setSelectedTime] = createSignal<number | null>(null)
  /** The key whose handles turn apart although their slopes are still equal. */
  const [parted, setParted] = createSignal<number | null>(null)

  const targets = createMemo(() => particleCurveTargets(document.normalized()))
  const target = createMemo(
    () => targets().find(entry => entry.id === chosen()) ?? targets()[0] ?? null
  )
  const curve = createMemo(() => {
    const current = target()
    return current && particleTargetCurve(document.normalized(), current)
  })
  const shared = createMemo(() => {
    const current = target()
    return current ? particleTargetSharedWith(document.normalized(), current) : 0
  })
  const indexAt = (time: number) => curve()?.keys.findIndex(key => key.time === time) ?? -1
  const selected = createMemo(() => {
    const index = selectedCurveKeyIndex(curve()?.keys ?? [], selectedTime())
    return index < 0 ? null : { index, key: curve()!.keys[index]! }
  })
  const linked = (key: ParticleGraphKey) => particleGraphKeyLinked(key) && parted() !== key.time
  const locked = () => options.readOnly() || !curve()

  function select(id: string) {
    setChosen(id)
    setSelectedTime(null)
    setParted(null)
  }
  /** Show the value a lane or a curve stands for, when it has a shape to edit. */
  function reveal(match: { lane?: string; curve?: string }) {
    const found = targets().find(entry =>
      match.curve ? entry.curve === match.curve : entry.label.toLowerCase().startsWith(match.lane!)
    )
    if (found) select(found.id)
    return !!found
  }

  /** Write a shape; the selection follows the key to where it went. */
  async function commit(next: ParticleGraphCurve, time: number | null = selectedTime()) {
    const current = target()
    if (!current || locked() || next === curve()) return false
    const written = await document.edit(
      particleTargetCurveEdit(document.normalized(), current, next)
    )
    if (written) setSelectedTime(time)
    return written
  }

  function commitKey(change: { from: number; to: number; value?: number }) {
    const index = indexAt(change.from)
    if (index < 0) return
    const next = moveParticleGraphKey(curve()!, index, {
      time: change.to === change.from ? undefined : change.to,
      value: change.value
    })
    if (parted() === change.from) setParted(next.keys[index]!.time)
    void commit(next, next.keys[index]!.time)
  }
  function removeKey(time: number) {
    const index = indexAt(time)
    if (index >= 0) void commit(removeParticleGraphKey(curve()!, index), null)
  }

  const keys = createMemo<GraphKeyframe[]>(() => {
    const current = curve()
    if (!current) return []
    return current.keys.map((key, index) => {
      // The game puts a handle a third of the way to the next key.
      const before = (key.time - (current.keys[index - 1]?.time ?? key.time)) / 3
      const after = ((current.keys[index + 1]?.time ?? key.time) - key.time) / 3
      return {
        time: key.time,
        value: [key.value, 0, 0],
        editable: true,
        ...(current.type === 'bezier'
          ? {
              interpolation: 'bezier' as const,
              bezier: {
                leftTime: [-before, 0, 0],
                leftValue: [-key.left * before, 0, 0],
                rightTime: [after, 0, 0],
                rightValue: [key.right * after, 0, 0],
                linked: linked(key)
              }
            }
          : {})
      }
    })
  })
  const samples = createMemo(() => (curve() ? samplesOf(curve()!) : null))

  const graph: CurveGraphInput = {
    axes: [{ label: 'Curve', color: 'var(--salp-accent)' }],
    get identity() {
      return `${target()?.id ?? ''}:${curve()?.type ?? ''}`
    },
    get keys() {
      return keys()
    },
    get locked() {
      return locked()
    },
    duration: 1,
    get selectedTime() {
      return selected()?.key.time ?? null
    },
    get samples() {
      return samples()
    },
    get currentTime() {
      const life = traces.life()
      return life && target()?.overLife ? transport.age() / life.lifetime : null
    },
    selectKey(time) {
      if (parted() !== time) setParted(null)
      setSelectedTime(time)
    },
    commitKey,
    commitHandle(time, _axis, side, offset) {
      const index = indexAt(time)
      if (index < 0 || !offset.time) return
      const key = curve()!.keys[index]!
      void commit(
        setParticleGraphSlope(curve()!, index, side, offset.value / offset.time, linked(key))
      )
    },
    seek(share) {
      const life = traces.life()
      if (life) void transport.seekAge(share * life.lifetime)
    },
    addKey(time) {
      const next = addParticleGraphKey(curve()!, Number(time.toFixed(2)))
      void commit(next, Number(time.toFixed(2)))
    },
    removeKey,
    fixedTime: key => {
      const index = indexAt(key.time)
      return index < 0 || particleGraphKeyFixed(curve()!, index)
    },
    fixedHandleTime: true,
    // Sizes and opacities need more than two decimals.
    roundValue: value => Number(value.toFixed(3)),
    resample(preview) {
      const current = curve()
      if (!current) return null
      return samplesOf(
        withParticleGraphKeys(
          current,
          preview.map(({ time, value, handles }) => {
            const slope = (side: 'left' | 'right') => {
              const at = handles?.[`${side}Time`][0] ?? 0
              return at ? handles![`${side}Value`][0] / at : 0
            }
            const [left, right] = [slope('left'), slope('right')]
            return { time, value: value[0] ?? 0, left, right }
          })
        )
      )
    }
  }

  return {
    open,
    writeOpen,
    targets,
    target,
    curve,
    shared,
    selected,
    linked,
    graph,
    select,
    reveal,
    commitKey,
    setType(type: ParticleGraphCurveType) {
      const current = curve()
      if (current) void commit(retypeParticleGraphCurve(current, type), null)
    },
    setLinked(value: boolean) {
      const pick = selected()
      if (!pick) return
      setParted(value ? null : pick.key.time)
      if (value && !particleGraphKeyLinked(pick.key))
        void commit(linkParticleGraphKey(curve()!, pick.index))
    },
    /** The usual first curve: a size that does not change yet. */
    sizeOverLife() {
      const read = [0, 1].map(axis => document.read(`${SIZE}/${axis}`, 0.2))
      const next = read.map(part => convertParticleValue(part.value, 'life', null, 0.2))
      select(`${SIZE}/0`)
      return document.writeValues(SIZE, next, [0.2, 0.2])
    }
  }
}
