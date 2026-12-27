import { createSignal, type Accessor } from '@solidjs/signals'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salpland/particle-renderer/core'
import type { ParticleEffectInstance, ParticlePath } from '@salpland/particle-renderer/three'
import type { Line, Vector3 } from 'three'
import type { ThreeModule } from './particlePreviewContracts'

type Scene = InstanceType<ThreeModule['Scene']>
type Camera = InstanceType<ThreeModule['Camera']>
type Particle = ParticleEffectInstance['particles'][number]

/** How close, in pixels, a press has to be to the center of a particle smaller than this. */
const PICK_DISTANCE = 18

/** The picked particle as the stage shows it: a square around it and a card beside it. */
export type ParticleMarker = {
  x: number
  y: number
  /** Half the square's side, in pixels. */
  extent: number
  age: number
  lifetime: number
  /** Blocks per second. */
  speed: number
  size: [number, number]
}

/** Picks particles on the stage, follows the picked one and draws its path. */
export function createParticlePicking(bindings: {
  three(): ThreeModule | null
  scene(): Scene | null
  camera(): Camera | null
  host: Accessor<HTMLElement | null>
  /** The instance whose particles can be picked. */
  effect(): ParticleEffectInstance | null
  picked(): number | null
  path(): ParticlePath | null
}) {
  const marker = createSignal<ParticleMarker | null>(null)
  let shown: ParticleMarker | null = null
  let line: Line | null = null
  let drawn: ParticlePath | null = null
  let scratch: Vector3 | null = null

  const particles = () => bindings.effect()?.particles ?? []

  function project(position: Vector3) {
    const three = bindings.three()
    const camera = bindings.camera()
    const host = bindings.host()
    if (!three || !camera || !host) return null
    scratch ??= new three.Vector3()
    scratch.copy(position).project(camera)
    if (scratch.z < -1 || scratch.z > 1) return null
    return {
      x: ((scratch.x + 1) / 2) * host.clientWidth,
      y: ((1 - scratch.y) / 2) * host.clientHeight
    }
  }

  /** How far, in pixels, a particle drawn at `at` reaches: its size to every side of its center. */
  function extentAt(particle: Particle, at: { x: number; y: number }) {
    const three = bindings.three()
    const camera = bindings.camera()
    if (!three || !camera) return 0
    const edge = project(
      new three.Vector3(1, 0, 0)
        .applyQuaternion(camera.quaternion)
        .multiplyScalar(Math.max(particle.size.x, particle.size.y))
        .add(particle.worldPosition)
    )
    return edge ? Math.hypot(edge.x - at.x, edge.y - at.y) : 0
  }

  /** The id of the particle under a press, nearest center first, or `null`. */
  function pickAt(event: PointerEvent): number | null {
    const rect = bindings.host()?.getBoundingClientRect()
    if (!rect) return null
    let best: number | null = null
    let distance = Infinity
    for (const particle of particles()) {
      const at = project(particle.worldPosition)
      if (!at) continue
      const away = Math.hypot(at.x - (event.clientX - rect.left), at.y - (event.clientY - rect.top))
      if (away > distance || away > Math.max(PICK_DISTANCE, extentAt(particle, at))) continue
      distance = away
      best = particle.id
    }
    return best
  }

  function syncPath() {
    const path = bindings.picked() === null ? null : bindings.path()
    if (path === drawn) return
    drawn = path
    line?.removeFromParent()
    line?.geometry.dispose()
    ;(line?.material as { dispose(): void } | undefined)?.dispose()
    line = null
    const three = bindings.three()
    const scene = bindings.scene()
    if (!path || path.points.length < 2 || !three || !scene) return
    line = new three.Line(
      new three.BufferGeometry().setFromPoints(
        path.points.map(point => new three.Vector3().fromArray(point.position))
      ),
      new three.LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.7,
        depthTest: false
      })
    )
    line.renderOrder = 9
    line.frustumCulled = false
    scene.add(line)
  }

  function publish(next: ParticleMarker | null) {
    if (
      shown === next ||
      (shown &&
        next &&
        Math.abs(shown.x - next.x) < 0.5 &&
        Math.abs(shown.y - next.y) < 0.5 &&
        Math.abs(shown.age - next.age) < 0.005 &&
        Math.abs(shown.extent - next.extent) < 0.5)
    )
      return
    shown = next
    marker[1](next)
  }

  /** Runs after every simulated frame. */
  function follow() {
    syncPath()
    const id = bindings.picked()
    if (id === null) return publish(null)
    const particle = particles().find(entry => entry.id === id)
    const at = particle && project(particle.worldPosition)
    if (!particle || !at) return publish(null)
    publish({
      ...at,
      extent: Math.max(6, extentAt(particle, at)),
      age: particle.age,
      lifetime: particle.lifetime,
      speed: particle.worldVelocity.length() / BEDROCK_MODEL_UNITS_PER_BLOCK,
      size: [
        particle.size.x / BEDROCK_MODEL_UNITS_PER_BLOCK,
        particle.size.y / BEDROCK_MODEL_UNITS_PER_BLOCK
      ]
    })
  }

  /** The stage's scene is going away; the next frame draws into the new one. */
  function reset() {
    line = null
    drawn = null
  }

  return { marker: marker[0], pickAt, follow, reset }
}
