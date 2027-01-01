import { createSignal, type Accessor } from '@solidjs/signals'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salplabs/particle-renderer/core'
import type { ParticleEffectInstance, ParticlePath } from '@salplabs/particle-renderer'
import type { Line, Matrix4 } from '@salplabs/scene'
import type { ThreeModule } from './particlePreviewContracts'

type Scene = InstanceType<ThreeModule['Scene']>
type Camera = InstanceType<ThreeModule['Camera']>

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
  const [marker, setMarker] = createSignal<ParticleMarker | null>(null)
  let shown: ParticleMarker | null = null
  let line: Line | null = null
  let drawn: ParticlePath | null = null
  let clip: Matrix4 | undefined
  let halfWidth = 0,
    halfHeight = 0,
    scale = 0
  let px = 0,
    py = 0,
    extent = 0
  let pointerX = 0,
    pointerY = 0,
    best: number | null = null,
    nearest = Infinity

  function prepare(host: HTMLElement) {
    const three = bindings.three(),
      camera = bindings.camera()
    if (!three || !camera) return false
    clip ??= new three.Matrix4()
    clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    halfWidth = host.clientWidth * 0.5
    halfHeight = host.clientHeight * 0.5
    scale = Math.abs(camera.projectionMatrix.elements[0] * halfWidth)
    return true
  }
  // The right vector in camera space changes clip X only. Its projected
  // length shares the center's W, so a second projection is unnecessary.
  function project(x: number, y: number, z: number, radius: number) {
    const m = clip!.elements
    const w = m[3] * x + m[7] * y + m[11] * z + m[15]
    if (w <= 0 || Math.abs(m[2] * x + m[6] * y + m[10] * z + m[14]) > w) return false
    const inv = 1 / w
    px = (1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) * inv) * halfWidth
    py = (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) * inv) * halfHeight
    extent = radius * scale * inv
    return true
  }
  function consider(id: number, x: number, y: number, z: number, radius: number) {
    if (!project(x, y, z, radius)) return
    const dx = px - pointerX,
      dy = py - pointerY
    const d = dx * dx + dy * dy
    if (d > nearest || d > Math.max(PICK_DISTANCE * PICK_DISTANCE, extent * extent)) return
    nearest = d
    best = id
  }
  function pickAt(event: PointerEvent): number | null {
    const host = bindings.host(),
      effect = bindings.effect()
    if (!host || !effect || !prepare(host)) return null
    const rect = host.getBoundingClientRect()
    pointerX = event.clientX - rect.left
    pointerY = event.clientY - rect.top
    best = null
    nearest = Infinity
    effect.visitParticleBounds(consider)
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
    const coords = new Float32Array(path.points.length * 3)
    for (let i = 0; i < path.points.length; i++) coords.set(path.points[i]!.position, i * 3)
    line = new three.Line(
      new three.BufferGeometry().setAttribute('position', new three.BufferAttribute(coords, 3)),
      new three.LineBasicMaterial({
        // Readable on the light and the dark theme.
        color: 0x94a3b8,
        transparent: true,
        opacity: 0.95,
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
    setMarker(next)
  }

  /** Runs after every simulated frame. */
  function follow() {
    syncPath()
    const id = bindings.picked()
    if (id === null) return publish(null)
    const particle = bindings.effect()?.inspectParticle(id)
    const host = bindings.host()
    if (!particle || !host || !prepare(host)) return publish(null)
    const { x, y, z } = particle.worldPosition
    if (!project(x, y, z, Math.max(particle.size.x, particle.size.y))) return publish(null)
    publish({
      x: px,
      y: py,
      extent: Math.max(6, extent),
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

  return { marker, pickAt, follow, reset }
}
