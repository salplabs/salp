import type { BlockModelDefinition, BlockModelMaterial } from './blockModels'
import type { BlockTextureStore } from './blockTextures'
import type { StudioBlock } from './studioTypes'
import { compileBedrockGeometry } from '@salpland/model-viewer/core'
import { bakeVoxelModel } from './voxelModelGeometry'
import { createVoxelGeometry } from './voxelGpuBuffers'
import { createVoxelAtlas } from './voxelAtlas'

/** The same compiler, voxel buffers, materials and shader as world/structure. */
export async function prepareBlockModelIcon(
  store: BlockTextureStore,
  block: StudioBlock,
  definition: BlockModelDefinition
) {
  const materials: BlockModelMaterial[] = []
  const buffers = bakeVoxelModel(
    { definition, geometry: compileBedrockGeometry(definition.geometry) },
    block,
    material => {
      if (!material) return 0
      let index = materials.indexOf(material)
      if (index < 0) index = materials.push(material) - 1
      return index + 1
    }
  )
  const textures = await Promise.all(
    materials.map(material => store.loadModel(material.texture, material.firstFrame))
  )
  return { buffers, materials, textures }
}

/** One lazy, serialized WebGL context per inventory, released on invalidation. */
export function createBlockModelIconRenderer(store: BlockTextureStore) {
  let pending = Promise.resolve<string | null>(null)
  let state: Awaited<ReturnType<typeof initialize>> | null = null
  let generation = 0

  async function initialize() {
    const three = await import('three')
    const canvas = document.createElement('canvas')
    const renderer = new three.WebGLRenderer({ canvas, alpha: true, antialias: true })
    renderer.setClearColor(0x000000, 0)
    renderer.outputColorSpace = three.SRGBColorSpace
    // Each icon needs only its own handful of sheets; reuse these layers.
    const atlas = createVoxelAtlas(three, 32)
    const scene = new three.Scene()
    const camera = new three.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000)
    return { three, canvas, renderer, atlas, scene, camera }
  }

  async function draw(
    block: StudioBlock,
    definition: BlockModelDefinition,
    size: number,
    requestedGeneration: number
  ) {
    const prepared = await prepareBlockModelIcon(store, block, definition)
    if (requestedGeneration !== generation || !prepared.buffers.indices.length) return null
    if (!state) {
      const initialized = await initialize()
      if (requestedGeneration !== generation) {
        initialized.atlas.dispose()
        initialized.renderer.dispose()
        initialized.renderer.forceContextLoss()
        return null
      }
      state = initialized
    }
    const { three, canvas, renderer, atlas, scene, camera } = state
    atlas.clear()
    for (const [index, material] of prepared.materials.entries()) {
      const id = atlas.material(String(index))
      const texture = prepared.textures[index]
      if (texture)
        atlas.resolveMaterial(
          id,
          texture.key,
          texture,
          texture.tint,
          material.renderMethod ?? 'opaque'
        )
      else atlas.markMissing(id)
    }
    atlas.flush()
    const geometry = createVoxelGeometry(prepared.buffers)
    const mesh = new three.Mesh(geometry, atlas.materials)
    scene.add(mesh)
    try {
      geometry.computeBoundingBox()
      const box = geometry.boundingBox!
      const center = box.getCenter(new three.Vector3())
      camera.position.copy(center).add(new three.Vector3(32, 26, 32))
      camera.lookAt(center)
      camera.updateMatrixWorld()
      // Fit projected corners, including tall signs and overhanging flowers.
      const projected = new three.Box3()
      for (const x of [box.min.x, box.max.x])
        for (const y of [box.min.y, box.max.y])
          for (const z of [box.min.z, box.max.z]) {
            projected.expandByPoint(
              new three.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse)
            )
          }
      const half =
        Math.max(projected.max.x - projected.min.x, projected.max.y - projected.min.y) * 0.56 || 8
      camera.left = -half
      camera.right = half
      camera.top = half
      camera.bottom = -half
      camera.updateProjectionMatrix()
      const ratio = typeof window === 'undefined' ? 1 : Math.min(2, window.devicePixelRatio || 1)
      renderer.setSize(
        Math.max(1, Math.round(size * ratio)),
        Math.max(1, Math.round(size * ratio)),
        false
      )
      renderer.render(scene, camera)
      return canvas.toDataURL()
    } finally {
      scene.remove(mesh)
      geometry.dispose()
    }
  }

  function clear() {
    generation++
    if (state) {
      state.atlas.dispose()
      state.renderer.dispose()
      state.renderer.forceContextLoss()
      state = null
    }
  }

  return {
    render(block: StudioBlock, definition: BlockModelDefinition, size: number) {
      const requestedGeneration = generation
      pending = pending
        .catch(() => null)
        .then(() =>
          requestedGeneration === generation
            ? draw(block, definition, size, requestedGeneration)
            : null
        )
      return pending
    },
    clear
  }
}
