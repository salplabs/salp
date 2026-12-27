import type * as Three from 'three'
import type { VoxelGpuMesh, WorldBlockLibrary } from '@salpland/ide-runtime/protocol'
import { compileBedrockGeometry } from '@salpland/model-viewer/core'
import { createVoxelAtlas, type VoxelAtlas } from './voxelAtlas'
import type { BlockTextureStore } from './blockTextures'
import { blockKey, type Cell, type Face, type StudioBlock } from './studioTypes'
import type { Ray } from './voxelRaycast'
import { resolveBlockModel, type BlockModelMaterial } from './blockModels'
import {
  bakeVoxelModel,
  mergeBakedVoxelModels,
  modelPlacements,
  terrainQuads,
  type ModelPlacement
} from './voxelModelGeometry'
import {
  createVoxelGeometry,
  updateVoxelGeometry,
  type VoxelGeometryBuffers
} from './voxelGpuBuffers'
import { createVoxelTerrain } from './voxelTerrain'
import { ALL_FACES_CONNECTED } from './terrainVisibility'

export type RegionUpload = {
  key: string
  /** Block-space origin of the mesh. */
  origin: Cell
  mesh: VoxelGpuMesh
  palette: readonly StudioBlock[]
  /**
   * World render section `(region X, section Y, region Z)` and its face
   * connectivity: sections take part in occlusion culling. Coarse levels and
   * structures leave it out and are culled by the frustum alone.
   */
  section?: { x: number; y: number; z: number; visibility: number }
  /**
   * Distant terrain at a coarse level: cut-out faces (leaves) draw opaque,
   * filling see-through texels with the block's average color.
   */
  far?: boolean
  /**
   * Fade the section in, cross-fading out one it replaces: streaming level
   * changes set this so blocks never visibly jump between sizes. Edits leave
   * it unset and replace sections at once.
   */
  fade?: boolean
}

export type RendererStats = {
  fps: number
  drawCalls: number
  triangles: number
  regions: number
}

export type VoxelRenderer = Awaited<ReturnType<typeof createVoxelRenderer>>

type SceneAtmosphere = {
  /** Horizon color; the canvas background gradient should match. */
  fogColor: number
  fogNear: number
  fogFar: number
}

const MESH_SCALE = 1 / 16
const MODEL_INSTANCE_THRESHOLD = 8
const FACE_SLOTS: Record<Face, number> = { west: 0, east: 1, down: 2, up: 3, north: 4, south: 5 }

type ModelBuffers = ReturnType<typeof bakeVoxelModel>
type CachedBlockModel = { buffers: ModelBuffers; geometry?: Three.BufferGeometry }
type RegionEntry = {
  /** Model meshes; in the scene only while it has children. */
  group: Three.Group
  ownedGeometry: Three.BufferGeometry[]
  instances: Three.InstancedMesh[]
  modelBatches: Map<CachedBlockModel, Three.InstancedMesh>
  upload: RegionUpload
}

/**
 * Owns the WebGL renderer, both cameras, region meshes and overlay layers.
 * Rendering is on demand: callers request a frame after changing anything.
 */
export async function createVoxelRenderer(options: {
  canvas: HTMLCanvasElement
  textures: BlockTextureStore
  library?: () => WorldBlockLibrary | null
  onFrame?: (deltaSeconds: number) => boolean
  onStats?: (stats: RendererStats) => void
}) {
  const three = await import('three')
  const renderer = new three.WebGLRenderer({
    canvas: options.canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false
  })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.setClearColor(0x000000, 0)
  renderer.outputColorSpace = three.SRGBColorSpace
  const gl = renderer.getContext() as WebGL2RenderingContext
  const maxLayers =
    typeof gl.MAX_ARRAY_TEXTURE_LAYERS === 'number'
      ? Number(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS))
      : 256
  const atlas: VoxelAtlas = createVoxelAtlas(three, maxLayers)
  const voxelTerrain = createVoxelTerrain(three, renderer, atlas)

  const scene = new three.Scene()
  const perspective = new three.PerspectiveCamera(70, 1, 0.05, 6000)
  perspective.rotation.order = 'YXZ'
  const orthographic = new three.OrthographicCamera(-10, 10, 10, -10, -5000, 5000)
  orthographic.rotation.order = 'YXZ'
  let camera: Three.PerspectiveCamera | Three.OrthographicCamera = perspective

  const terrain = new three.Group()
  terrain.name = 'terrain'
  const overlays = new three.Group()
  overlays.name = 'overlays'
  terrain.add(...voxelTerrain.proxies)
  scene.add(terrain, overlays)
  // Overlay helpers light themselves; one hemisphere light keeps any
  // standard materials (entities) readable.
  scene.add(new three.HemisphereLight(0xffffff, 0x445566, 2.2))

  const regions = new Map<string, RegionEntry>()
  const compiledModels = new Map<string, CachedBlockModel | null>()
  /**
   * Atlas material of each block face, by block key: one lookup per palette
   * entry instead of building a key string per face group. -1 is unassigned.
   */
  const faceMaterials = new Map<string, Int32Array>()
  const pendingMaterials = new Set<number>()
  let materialGeneration = 0
  let frameRequested = false
  let animationHandle: number | null = null
  let atlasFlushTimer: ReturnType<typeof setTimeout> | null = null
  let lastFrame = 0
  let disposed = false
  let width = 1
  let height = 1
  const frameTimes: number[] = []

  function bindMaterial(id: number, block: StudioBlock, face: Face) {
    if (id <= 0 || atlas.isResolved(id) || pendingMaterials.has(id)) return
    pendingMaterials.add(id)
    const generation = materialGeneration
    void options.textures.load(block, face).then(
      loaded => {
        if (generation !== materialGeneration || disposed) return
        pendingMaterials.delete(id)
        if (disposed) return
        if (!loaded) {
          atlas.markMissing(id)
          return
        }
        atlas.resolveMaterial(id, loaded.key, loaded, loaded.tint)
        requestRender()
      },
      () => {
        // A failed request is not a missing texture: keep the fallback
        // color and bind again with the next region that draws this face.
        if (generation !== materialGeneration || disposed) return
        pendingMaterials.delete(id)
      }
    )
  }

  function modelMaterial(material: BlockModelMaterial | undefined): number {
    if (!material) return 0
    const id = atlas.material(
      `model:${material.firstFrame ? 'frame:' : ''}${material.texture}:${material.renderMethod ?? 'opaque'}`
    )
    if (id <= 0 || atlas.isResolved(id) || pendingMaterials.has(id)) return id
    pendingMaterials.add(id)
    const generation = materialGeneration
    void options.textures.loadModel(material.texture, material.firstFrame).then(
      loaded => {
        if (generation !== materialGeneration || disposed) return
        pendingMaterials.delete(id)
        if (loaded)
          atlas.resolveMaterial(
            id,
            loaded.key,
            loaded,
            loaded.tint,
            material.renderMethod ?? 'opaque'
          )
        else atlas.markMissing(id)
        requestRender()
      },
      () => {
        if (generation !== materialGeneration || disposed) return
        pendingMaterials.delete(id)
      }
    )
    return id
  }

  function createGeometry(buffers: ModelBuffers): Three.BufferGeometry {
    return createVoxelGeometry(buffers)
  }

  function cachedModel(block: StudioBlock, key: string): CachedBlockModel | null {
    if (!compiledModels.has(key)) {
      try {
        const definition = resolveBlockModel(block, options.library?.() ?? null)
        compiledModels.set(
          key,
          definition
            ? {
                buffers: bakeVoxelModel(
                  { definition, geometry: compileBedrockGeometry(definition.geometry) },
                  block,
                  modelMaterial
                )
              }
            : null
        )
      } catch {
        compiledModels.set(key, null)
      }
    }
    return compiledModels.get(key) ?? null
  }

  function buildRegion(upload: RegionUpload, previous?: RegionEntry): RegionEntry {
    const { mesh, palette } = upload
    const group = previous?.group ?? new three.Group()
    group.name = `${upload.key} models`
    group.position.set(upload.origin.x, upload.origin.y, upload.origin.z)
    group.scale.setScalar(MESH_SCALE)
    group.matrixAutoUpdate = false
    group.updateMatrix()
    const entry: RegionEntry = previous ?? {
      group,
      ownedGeometry: [],
      instances: [],
      modelBatches: new Map(),
      upload
    }
    entry.upload = upload
    const retainedBatches = new Set<CachedBlockModel>()
    function updateMesh(name: string, buffers: VoxelGeometryBuffers) {
      let drawable = group.getObjectByName(name) as Three.Mesh | undefined
      if (!buffers.indices.length) {
        drawable?.geometry.dispose()
        drawable?.removeFromParent()
        return
      }
      if (!drawable) {
        drawable = new three.Mesh(createVoxelGeometry(buffers, true), atlas.materials)
        drawable.name = name
        drawable.matrixAutoUpdate = false
        group.add(drawable)
      } else if (!updateVoxelGeometry(drawable.geometry, buffers)) {
        drawable.geometry.dispose()
        drawable.geometry = createVoxelGeometry(buffers, true, 1.25)
      }
    }
    const replaced = new Set<number>()
    // Each palette entry's key and face materials resolve once per upload.
    const paletteKeys: Array<string | undefined> = []
    const keyOf = (index: number) => (paletteKeys[index] ??= blockKey(palette[index]!))
    const paletteFaces: Array<Int32Array | undefined> = []
    // Runs are per palette entry, so each one resolves its model once.
    const batches = new Map<CachedBlockModel, ModelPlacement[]>()
    for (const placement of modelPlacements(mesh.modelInstances)) {
      const block = palette[placement.paletteIndex]
      if (!block) continue
      const model = cachedModel(block, keyOf(placement.paletteIndex))
      if (!model) continue
      replaced.add(placement.paletteIndex)
      // Invisible bones can intentionally produce an empty model. Its terrain
      // fallback still needs removing, but it needs no model draw call.
      if (!model.buffers.indices.length) continue
      const placements = batches.get(model)
      if (placements) placements.push(placement)
      else batches.set(model, [placement])
    }
    const { origin } = upload
    const meshBounds =
      replaced.size === 0 && mesh.bounds
        ? ([
            (mesh.bounds[0] - origin.x) * 16,
            (mesh.bounds[1] - origin.y) * 16,
            (mesh.bounds[2] - origin.z) * 16,
            (mesh.bounds[3] + 1 - origin.x) * 16,
            (mesh.bounds[4] + 1 - origin.y) * 16,
            (mesh.bounds[5] + 1 - origin.z) * 16
          ] as const)
        : undefined
    const terrainBuffers = terrainQuads(
      mesh,
      replaced,
      (paletteIndex, direction, color) => {
        const block = palette[paletteIndex]
        if (!block) return 0
        let faces = paletteFaces[paletteIndex]
        if (!faces) {
          const key = keyOf(paletteIndex)
          faces = faceMaterials.get(key)
          if (!faces) faceMaterials.set(key, (faces = new Int32Array(6).fill(-1)))
          paletteFaces[paletteIndex] = faces
        }
        const face = FACE_SLOTS[direction]
        let id = faces[face]!
        if (id < 0) faces[face] = id = atlas.material(`${keyOf(paletteIndex)}#${direction}`)
        atlas.setFallbackColor(id, color)
        bindMaterial(id, block, direction)
        return id
      },
      meshBounds
    )
    const visibility = upload.section?.visibility ?? ALL_FACES_CONNECTED
    if (terrainBuffers.bounds || (upload.section && visibility !== ALL_FACES_CONNECTED)) {
      const b = terrainBuffers.bounds ?? [0, 0, 0, 0, 0, 0]
      voxelTerrain.set(
        upload.key,
        {
          origin,
          quads: terrainBuffers.quads,
          solid: terrainBuffers.solid,
          cutout: terrainBuffers.cutout,
          bounds: [
            origin.x + b[0] * MESH_SCALE,
            origin.y + b[1] * MESH_SCALE,
            origin.z + b[2] * MESH_SCALE,
            origin.x + b[3] * MESH_SCALE,
            origin.y + b[4] * MESH_SCALE,
            origin.z + b[5] * MESH_SCALE
          ],
          cell: upload.section,
          far: upload.far === true
        },
        { fade: upload.fade === true }
      )
    } else voxelTerrain.remove(upload.key, { fade: upload.fade === true })
    const rarePlacements: ModelPlacement[] = []
    const rareModels = new Map<number, ModelBuffers>()
    for (const [model, placements] of batches) {
      const count = placements.reduce((sum, placement) => sum + placement.cells.length / 3, 0)
      if (count < MODEL_INSTANCE_THRESHOLD) {
        for (const placement of placements) {
          rarePlacements.push(placement)
          rareModels.set(placement.paletteIndex, model.buffers)
        }
        continue
      }
      model.geometry ??= createGeometry(model.buffers)
      retainedBatches.add(model)
      let instanced = entry.modelBatches.get(model)
      if (instanced && instanced.instanceMatrix.count < count) {
        instanced.removeFromParent()
        instanced.dispose()
        instanced = undefined
      }
      const newBuffer = !instanced
      if (!instanced) {
        instanced = new three.InstancedMesh(
          model.geometry,
          atlas.materials,
          entry.modelBatches.has(model) ? Math.ceil(count * 1.25) : count
        )
        instanced.name = 'voxel-model-instances'
        instanced.matrixAutoUpdate = false
        instanced.instanceMatrix.setUsage(three.DynamicDrawUsage)
        entry.modelBatches.set(model, instanced)
        group.add(instanced)
      }
      instanced.count = count
      let firstChanged = Infinity,
        lastChanged = -1
      let minX = Infinity,
        minY = Infinity,
        minZ = Infinity
      let maxX = -Infinity,
        maxY = -Infinity,
        maxZ = -Infinity
      const values = instanced.instanceMatrix.array
      let index = 0
      for (const { cells } of placements) {
        for (let cell = 0; cell < cells.length; cell += 3, index++) {
          const x = cells[cell]! * 16,
            y = cells[cell + 1]! * 16,
            z = cells[cell + 2]! * 16
          const offset = index * 16 + 12
          if (values[offset] !== x || values[offset + 1] !== y || values[offset + 2] !== z) {
            values[offset] = x
            values[offset + 1] = y
            values[offset + 2] = z
            firstChanged = Math.min(firstChanged, offset)
            lastChanged = offset + 2
          }
          minX = Math.min(minX, x)
          maxX = Math.max(maxX, x)
          minY = Math.min(minY, y)
          maxY = Math.max(maxY, y)
          minZ = Math.min(minZ, z)
          maxZ = Math.max(maxZ, z)
        }
      }
      if (lastChanged >= firstChanged) {
        // Three uploads new buffers in full and leaves updateRanges intact.
        // Ranges are useful only after that first allocation.
        if (!newBuffer)
          instanced.instanceMatrix.addUpdateRange(firstChanged, lastChanged - firstChanged + 1)
        instanced.instanceMatrix.needsUpdate = true
      }
      // Translation-only instances need just one pass over their coordinates;
      // avoid transforming the complete model bounds once per instance.
      const bounds = model.geometry.boundingBox!
      instanced.boundingBox = new three.Box3(
        new three.Vector3(bounds.min.x + minX, bounds.min.y + minY, bounds.min.z + minZ),
        new three.Vector3(bounds.max.x + maxX, bounds.max.y + maxY, bounds.max.z + maxZ)
      )
      instanced.boundingSphere = instanced.boundingBox.getBoundingSphere(new three.Sphere())
    }
    // Many state variants with only a few occurrences would otherwise create
    // a draw call each. Merge their cached, already transformed vertices once.
    updateMesh('voxel-models', mergeBakedVoxelModels(rarePlacements, rareModels))
    for (const [model, instanced] of entry.modelBatches) {
      if (retainedBatches.has(model)) continue
      instanced.removeFromParent()
      instanced.dispose()
      entry.modelBatches.delete(model)
    }
    entry.instances = [...entry.modelBatches.values()]
    entry.ownedGeometry = group.children
      .filter(child => !(child instanceof three.InstancedMesh))
      .map(child => (child as Three.Mesh).geometry)
    // Terrain-only regions add no scene objects.
    if (group.children.length && !group.parent) terrain.add(group)
    else if (!group.children.length) group.removeFromParent()
    return entry
  }

  function disposeRegion(entry: RegionEntry, fade = false) {
    entry.group.removeFromParent()
    voxelTerrain.remove(entry.upload.key, { fade })
    for (const geometry of entry.ownedGeometry) geometry.dispose()
    for (const instance of entry.instances) instance.dispose()
  }

  function clearModelCache() {
    for (const model of compiledModels.values()) model?.geometry?.dispose()
    compiledModels.clear()
  }

  /** Insert or replace one region without expanding its packed terrain data. */
  function setRegion(upload: RegionUpload) {
    const previous = regions.get(upload.key)
    // Empty sections still occlude when they are solid.
    const occludes =
      upload.section !== undefined && upload.section.visibility !== ALL_FACES_CONNECTED
    if (upload.mesh.quads.length === 0 && !upload.mesh.modelInstances?.cells.length && !occludes) {
      if (previous) removeRegion(upload.key, { fade: upload.fade })
      return
    }
    regions.set(upload.key, buildRegion(upload, previous))
    requestRender()
  }

  /** Remove a region; with `fade` its terrain fades out instead of vanishing. */
  function removeRegion(key: string, options: { fade?: boolean } = {}) {
    const entry = regions.get(key)
    if (!entry) return
    disposeRegion(entry, options.fade === true)
    regions.delete(key)
    requestRender()
  }

  function clearRegions() {
    for (const key of [...regions.keys()]) removeRegion(key)
  }

  /** Rebind atlas IDs and cached model buffers after pack assets reload. */
  function refreshMaterials() {
    materialGeneration++
    pendingMaterials.clear()
    const uploads = [...regions.values()].map(entry => entry.upload)
    clearRegions()
    clearModelCache()
    atlas.clear()
    faceMaterials.clear()
    for (const upload of uploads) setRegion(upload)
    requestRender()
  }

  function regionKeys(): string[] {
    return [...regions.keys()]
  }

  function setAtmosphere(atmosphere: SceneAtmosphere) {
    atlas.setFog(atmosphere.fogColor, atmosphere.fogNear, atmosphere.fogFar)
    requestRender()
  }

  function setOrthographic(enabled: boolean) {
    const next = enabled ? orthographic : perspective
    if (next === camera) return
    camera = next
    resize(width, height)
  }

  function resize(nextWidth: number, nextHeight: number) {
    width = Math.max(1, nextWidth)
    height = Math.max(1, nextHeight)
    renderer.setSize(width, height, false)
    perspective.aspect = width / height
    perspective.updateProjectionMatrix()
    const halfHeight = (orthographic.top - orthographic.bottom) / 2 || 10
    orthographic.left = (-halfHeight * width) / height
    orthographic.right = (halfHeight * width) / height
    orthographic.top = halfHeight
    orthographic.bottom = -halfHeight
    orthographic.updateProjectionMatrix()
    requestRender()
  }

  /** World-space ray through a client-space point. */
  function screenRay(clientX: number, clientY: number): Ray {
    const rect = options.canvas.getBoundingClientRect()
    const ndc = new three.Vector2(
      ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
    )
    camera.updateMatrixWorld()
    const near = new three.Vector3(ndc.x, ndc.y, -1).unproject(camera)
    const far = new three.Vector3(ndc.x, ndc.y, 1).unproject(camera)
    const direction = far.clone().sub(near).normalize()
    if ((camera as Three.OrthographicCamera).isOrthographicCamera) {
      // Orthographic near planes sit far behind the camera; start rays at
      // the camera plane so picking distances stay small.
      near.addScaledVector(direction, camera.position.clone().sub(near).dot(direction))
    }
    return {
      origin: { x: near.x, y: near.y, z: near.z },
      direction: { x: direction.x, y: direction.y, z: direction.z }
    }
  }

  /** Client-space position of a world point, or null behind the camera. */
  function project(point: Cell): { x: number; y: number } | null {
    const rect = options.canvas.getBoundingClientRect()
    const vector = new three.Vector3(point.x, point.y, point.z).project(camera)
    if (vector.z > 1) return null
    return {
      x: rect.left + ((vector.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - vector.y) / 2) * rect.height
    }
  }

  function renderFrame(now: number) {
    animationHandle = null
    if (disposed) return
    const delta = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 0
    lastFrame = now
    const continuous = options.onFrame?.(delta) ?? false
    if (atlas.flush(now)) {
      if (!atlasFlushTimer) {
        atlasFlushTimer = setTimeout(() => {
          atlasFlushTimer = null
          requestRender()
        }, 250)
      }
    } else if (atlasFlushTimer) {
      clearTimeout(atlasFlushTimer)
      atlasFlushTimer = null
    }
    renderer.render(scene, camera)
    frameTimes.push(now)
    while (frameTimes.length && now - frameTimes[0]! > 1000) frameTimes.shift()
    const terrainStats = voxelTerrain.stats()
    options.onStats?.({
      fps: frameTimes.length,
      // Each terrain proxy counts as one empty Three draw.
      drawCalls: renderer.info.render.calls - 2 + terrainStats.drawCalls,
      triangles: renderer.info.render.triangles + terrainStats.quads * 2,
      regions: regions.size
    })
    frameRequested = false
    // Fades advance per frame, so they keep frames coming until done.
    if (continuous || voxelTerrain.animating()) requestRender()
    else lastFrame = 0
  }

  function requestRender() {
    if (disposed || frameRequested) return
    frameRequested = true
    animationHandle = requestAnimationFrame(renderFrame)
  }

  function dispose() {
    disposed = true
    if (animationHandle !== null) cancelAnimationFrame(animationHandle)
    if (atlasFlushTimer !== null) clearTimeout(atlasFlushTimer)
    atlasFlushTimer = null
    clearRegions()
    clearModelCache()
    pendingMaterials.clear()
    overlays.traverse(object => {
      const drawable = object as Three.Mesh
      drawable.geometry?.dispose()
      const material = drawable.material
      for (const entry of Array.isArray(material) ? material : material ? [material] : [])
        entry.dispose()
    })
    voxelTerrain.dispose()
    atlas.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
  }

  return {
    three,
    renderer,
    scene,
    overlays,
    terrain,
    perspective,
    orthographic,
    get camera() {
      return camera
    },
    get size() {
      return { width, height }
    },
    setRegion,
    removeRegion,
    clearRegions,
    refreshMaterials,
    regionKeys,
    setAtmosphere,
    setOrthographic,
    resize,
    screenRay,
    project,
    requestRender,
    dispose
  }
}
