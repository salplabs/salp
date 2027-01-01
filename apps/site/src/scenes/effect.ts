/** Particle effects in guides, played by Particle Studio's own runtime. */
import { ParticleRuntime, ParticleDrawList } from '@salplabs/particle-renderer'
import { Matrix4, Object3D, PerspectiveCamera, Vector3 } from '@salplabs/scene'

import type { BillboardSurface } from '@salplabs/pyrosome/billboards'
export type StageEffect = {
  /** The effect at each step, as whole particle files. The last one stays. */
  versions: Record<string, unknown>[]
  /** The texture's address. */
  texture: string
  /** The bone it rises from, `y` units from its pivot. */
  bone: string
  y: number
}

const PATH = 'effect'
/** Fixed, so everyone sees the same particles. */
const SEED = 7

export async function createEffect(
  { versions, texture, bone, y }: StageEffect,
  bones: ReadonlyMap<string, Object3D>
) {
  const owner = bones.get(bone)
  if (!owner) throw new Error(`The model has no bone ${bone}`)

  // Effects simulate in unscaled model space. Project back into the
  // shared depth buffer with the model's placement transform.
  const list = new ParticleDrawList()
  const matrix = new Float32Array(16)
  const camera = new PerspectiveCamera()
  const emitter = new Object3D()
  const toModel = new Matrix4()
  const place = new Matrix4()
  const size = new Vector3()

  const runtime = new ParticleRuntime({
    seed: SEED,
    assets: { resolveTexture: () => texture }
  })

  await runtime.loadEffect(
    { path: PATH, source: versions[0]! },
    { attachment: { transform: emitter }, playback: 'looping' }
  )
  let shown = 0
  let revision = 0

  /** Plays on and draws over the model. A new version takes over with the same particles. */
  return (
    renderer: BillboardSurface,
    view: PerspectiveCamera,
    body: Object3D,
    at: number,
    delta: number
  ) => {
    const version = Math.min(Math.floor(at), versions.length - 1)
    if (version !== shown) {
      shown = version
      const content = { source: versions[version]! }
      void runtime.particleUpdated({ kind: 'particle', path: PATH, revision: ++revision, content })
    }
    toModel.copy(body.matrixWorld).invert()
    place.multiplyMatrices(toModel, owner.matrixWorld)
    emitter.position.set(0, y, 0).applyMatrix4(place)
    toModel.multiply(view.matrixWorld).decompose(camera.position, camera.quaternion, camera.scale)
    // Cameras have no scale in three, so it goes into the projection. Depth then matches the model's.
    camera.projectionMatrix.copy(view.projectionMatrix).scale(size.setScalar(1 / camera.scale.x))
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    camera.scale.setScalar(1)
    camera.updateMatrixWorld()
    runtime.advance(delta, camera)
    place.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).toArray(matrix)
    list.render(renderer, runtime, matrix)
  }
}
