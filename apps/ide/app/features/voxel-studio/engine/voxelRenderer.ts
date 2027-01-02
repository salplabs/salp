import { openWorld, type BlockShape, type BlockBatch } from '@salplabs/pyrosome/world'
import { frameLoop } from '@salplabs/pyrosome/orbit'
import { GuideList, reopen } from '@salplabs/model-viewer/scene'
import type * as Three from '@salplabs/scene'
import type { VoxelGpuMesh, WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import { compileBedrockGeometry } from '@salplabs/model-viewer/core'
import { createVoxelAtlas, type VoxelAtlas } from './voxelAtlas'
import { missingTexture, type MissingAsset } from '~/workbench/preview/missingAssets'
import type { BlockTextureStore } from './blockTextures'
import { blockKey, type Cell, type Face, type StudioBlock } from './studioTypes'
import type { Ray } from './voxelRaycast'
import { resolveBlockModel, type BlockModelMaterial } from './blockModels'
import {
  bakeVoxelModel,
  mergeBakedVoxelModels,
  ModelRuns,
  regionModel,
  MODEL_INSTANCE_THRESHOLD,
  terrainQuads,
  type RegionModel
} from './voxelModelGeometry'
import type { BlockBounds } from './voxelGpuBuffers'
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
const FACE_SLOTS: Record<Face, number> = { west: 0, east: 1, down: 2, up: 3, north: 4, south: 5 }

type CachedBlockModel = RegionModel & {
  materials: Set<number>
  shape?: BlockShape
  users: number
}
type ModelDraw = {
  gpu: BlockBatch
  shape: BlockShape
  slot: number
  sparseBytes?: number
  depth: number
  box: Three.Box3
  opaque: number
  blended: number
  count: number
}
type ModelBatch = ModelDraw & { cells: Int16Array<ArrayBuffer> }
function backToFront(a: ModelDraw, b: ModelDraw) {
  return b.depth - a.depth
}
type RegionModels = {
  origin: Cell
  sparse?: ModelDraw
  modelBatches: Map<CachedBlockModel, ModelBatch>
}
type RegionEntry = { models?: RegionModels; upload: RegionUpload; materials?: Uint16Array }

/**
 * Owns the Pyrosome world pass, both cameras, region meshes and overlay layers.
 * Rendering is on demand: callers request a frame after changing anything.
 */
export async function createVoxelRenderer(options: {
  canvas: HTMLCanvasElement
  textures: BlockTextureStore
  library?: () => WorldBlockLibrary | null
  isShown?: () => boolean
  onFrame?: (deltaSeconds: number) => boolean
  onStats?: (stats: RendererStats) => void
  /** A placeholder first appears, or its last region disappears. */
  onMissing?: (asset: MissingAsset | null, material: number) => void
  /** The view stays empty, because its GPU went away and did not come back. */
  onLost?: () => void
}) {
  // openWorld can signal loss while the scene module is still loading. Do not
  // touch terrain or frame state until a live pass has been installed.
  let disposed = false
  let recovering = true
  let interrupted = false
  const [three, initial] = await Promise.all([
    import('~/workbench/preview/scenePrimitives'),
    openWorld(options.canvas, lost)
  ])
  let pass = initial
  if (interrupted) {
    initial.dispose()
    // The renderer is not exposed yet, so opening cannot be cancelled.
    pass = (await reopen(openReplacement, () => false))!
  }
  recovering = false
  const guides = new GuideList()
  const atlas: VoxelAtlas = createVoxelAtlas(three, pass.maxLayers)
  let voxelTerrain = createVoxelTerrain(three, pass, atlas)
  const perspective = new three.PerspectiveCamera(70, 1, 0.05, 6000)
  perspective.rotation.order = 'YXZ'
  const orthographic = new three.OrthographicCamera(-10, 10, 10, -10, -5000, 5000)
  orthographic.rotation.order = 'YXZ'
  let camera: Three.PerspectiveCamera | Three.OrthographicCamera = perspective

  const overlays = new three.Group()
  overlays.name = 'overlays'
  const draws: ModelDraw[] = []
  const regions = new Map<string, RegionEntry>()
  const translucent: ModelDraw[] = []
  const center = new three.Vector3()
  let calls = 0,
    triangles = 0
  function drawModel(mesh: ModelDraw, blend: boolean) {
    const length = blend ? mesh.blended : mesh.opaque
    if (!length) return
    mesh.gpu.draw(blend ? mesh.opaque : 0, length, mesh.count, blend)
    calls++
    triangles += (length / 3) * mesh.count
  }
  const runs = new ModelRuns<CachedBlockModel>()
  const compiledModels = new Map<string, CachedBlockModel | null>()
  /**
   * Atlas material of each block face, by block key: one lookup per palette
   * entry instead of building a key string per face group. -1 is unassigned.
   */
  const faceMaterials = new Map<string, Int32Array>()
  let materialGeneration = 0
  const frames = frameLoop(renderFrame)
  let atlasFlushTimer: ReturnType<typeof setTimeout> | null = null
  let width = 1
  let height = 1
  const size = { width, height }
  // The HUD only samples a few times per second. Keep an exact rolling
  // count without shifting an array or publishing Solid state every frame.
  let frameTimes = new Float64Array(128)
  let frameHead = 0,
    frameCount = 0,
    lastStats = -Infinity

  // A load can finish after the region that asked for it is gone. Keep its
  // result with the material and show it only while some region uses it.
  const placeholders: MissingAsset[] = []
  const users: number[] = []
  const materials: number[] = []
  function markMissing(id: number, asset?: MissingAsset | null) {
    atlas.markMissing(id)
    if (!asset) return
    placeholders[id] = asset
    if (users[id]) options.onMissing?.(asset, id)
  }
  function releaseMaterials(entry: RegionEntry) {
    if (!entry.materials) return
    for (const id of entry.materials)
      if (--users[id]! === 0 && placeholders[id]) options.onMissing?.(null, id)
  }

  function bindMaterial(id: number, block: StudioBlock, face: Face) {
    if (!atlas.beginLoad(id)) return
    const generation = materialGeneration
    void options.textures.load(block, face).then(
      loaded => {
        if (generation !== materialGeneration || disposed) return
        if (!loaded) {
          markMissing(id, options.onMissing && options.textures.missing(block, face))
          return
        }
        atlas.resolveMaterial(id, loaded.key, loaded, loaded.tint)
        requestRender()
      },
      () => {
        // A failed request is not a missing texture: keep the fallback
        // color and bind again with the next region that draws this face.
        if (generation !== materialGeneration || disposed) return
        atlas.retryLoad(id)
      }
    )
  }

  function modelMaterial(material: BlockModelMaterial | undefined): number {
    if (!material) return 0
    const id = atlas.material(
      `model:${material.firstFrame ? 'frame:' : ''}${material.texture}:${material.renderMethod ?? 'opaque'}`
    )
    if (!atlas.beginLoad(id)) return id
    const generation = materialGeneration
    void options.textures.loadModel(material.texture, material.firstFrame).then(
      loaded => {
        if (generation !== materialGeneration || disposed) return
        if (loaded)
          atlas.resolveMaterial(
            id,
            loaded.key,
            loaded,
            loaded.tint,
            material.renderMethod ?? 'opaque'
          )
        else markMissing(id, missingTexture(material.texture))
        requestRender()
      },
      () => {
        if (generation !== materialGeneration || disposed) return
        atlas.retryLoad(id)
      }
    )
    return id
  }

  // Dense active slots. Removal moves just the last draw and fixes its index.
  function createDraw(
    shape: BlockShape,
    origin: Cell,
    capacity: number,
    b: RegionModel['buffers']
  ) {
    const draw = {
      shape,
      gpu: shape.instances(origin.x, origin.y, origin.z, capacity),
      slot: draws.length,
      depth: 0,
      box: new three.Box3(),
      opaque: b.opaqueCount,
      blended: b.blendedCount,
      count: 1
    }
    draws.push(draw)
    return draw
  }
  function bounds(
    box: Three.Box3,
    origin: Cell,
    b: BlockBounds,
    dx = 0,
    dy = 0,
    dz = 0,
    x = 0,
    y = 0,
    z = 0
  ) {
    box.min.set(
      origin.x + dx + b[0] * MESH_SCALE,
      origin.y + dy + b[1] * MESH_SCALE,
      origin.z + dz + b[2] * MESH_SCALE
    )
    box.max.set(
      origin.x + x + b[3] * MESH_SCALE,
      origin.y + y + b[4] * MESH_SCALE,
      origin.z + z + b[5] * MESH_SCALE
    )
  }
  function createBatch(model: CachedBlockModel, capacity: number, origin: Cell): ModelBatch {
    if (!model.shape) {
      model.shape = pass.shape()
      model.shape.update(model.buffers.vertices, model.buffers.indices)
    }
    model.users++
    const batch = createDraw(model.shape, origin, capacity, model.buffers) as ModelBatch
    batch.cells = new Int16Array(capacity * 3)
    return batch
  }
  function releaseDraw(draw: ModelDraw) {
    const last = draws.pop()!
    if (last !== draw) draws[(last.slot = draw.slot)] = last
    draw.gpu.dispose()
  }
  function releaseBatch(model: CachedBlockModel, batch: ModelBatch) {
    releaseDraw(batch)
    if (!--model.users) {
      batch.shape.dispose()
      model.shape = undefined
    }
  }
  function releaseSparse(draw: ModelDraw) {
    releaseDraw(draw)
    draw.shape.dispose()
  }
  function releaseModels(models: RegionModels) {
    for (const [model, batch] of models.modelBatches) releaseBatch(model, batch)
    if (models.sparse) releaseSparse(models.sparse)
  }
  function cachedModel(block: StudioBlock, key: string): CachedBlockModel | null {
    const found = compiledModels.get(key)
    if (found !== undefined) return found
    try {
      const definition = resolveBlockModel(block, options.library?.() ?? null)
      if (definition) {
        const baked = bakeVoxelModel(
          { definition, geometry: compileBedrockGeometry(definition.geometry) },
          block,
          modelMaterial
        )
        compiledModels.set(key, {
          users: 0,
          materials: new Set(baked.slots),
          ...regionModel(baked)
        })
      } else compiledModels.set(key, null)
    } catch {
      compiledModels.set(key, null)
    }
    return compiledModels.get(key) ?? null
  }

  function buildRegion(upload: RegionUpload, previous?: RegionEntry): RegionEntry {
    const { mesh, palette } = upload
    const entry: RegionEntry = previous ?? { upload }
    const prev = entry.models?.origin
    if (
      entry.models &&
      prev &&
      (prev.x !== upload.origin.x || prev.y !== upload.origin.y || prev.z !== upload.origin.z)
    ) {
      releaseModels(entry.models)
      entry.models = undefined
    }
    entry.upload = upload
    // Each palette entry's key and face materials resolve once per upload.
    const paletteKeys: Array<string | undefined> = []
    const keyOf = (index: number) => (paletteKeys[index] ??= blockKey(palette[index]!))
    const paletteFaces: Array<Int32Array | undefined> = []
    const instances = mesh.modelInstances
    runs.reset(instances ? instances.runs.length / 2 : 0)
    if (instances) {
      const data = instances.runs
      for (let i = 0, start = 0; i < data.length; i += 2) {
        const id = data[i]!,
          count = data[i + 1]!
        const block = palette[id]
        if (block) {
          const model = cachedModel(block, keyOf(id))
          if (model) runs.add(model, id, start, count)
        }
        start += count * 3
      }
    }
    materials.length = 0
    for (const model of runs.models) for (const id of model.materials) materials.push(id)
    const { origin } = upload
    const meshBounds =
      runs.size === 0 && mesh.bounds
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
      runs,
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
        materials.push(id)
        bindMaterial(id, block, direction)
        return id
      },
      meshBounds
    )
    if (options.onMissing) {
      for (const id of materials) {
        users[id] = (users[id] ?? 0) + 1
        if (users[id] === 1 && placeholders[id]) options.onMissing(placeholders[id], id)
      }
      releaseMaterials(entry)
      entry.materials = new Uint16Array(materials)
    }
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
    if (!instances || !runs.models.length) {
      if (entry.models) {
        releaseModels(entry.models)
        entry.models = undefined
      }
      return entry
    }
    const models: RegionModels = (entry.models ??= { origin, modelBatches: new Map() })
    const { modelBatches } = models
    for (const batch of modelBatches.values()) batch.count = 0
    const cells = instances.cells
    for (const model of runs.models) {
      const count = model.count
      if (count < MODEL_INSTANCE_THRESHOLD) continue
      let batch = modelBatches.get(model)
      const newBuffer = !batch || batch.cells.length < count * 3
      if (!batch || newBuffer) {
        const next = createBatch(model, batch ? Math.ceil(count * 1.25) : count, origin)
        if (batch) releaseBatch(model, batch)
        batch = next
        modelBatches.set(model, batch)
      }
      batch.count = count
      runs.writeCells(model, cells, batch.cells)
      const { firstChanged, lastChanged, minX, minY, minZ, maxX, maxY, maxZ } = runs
      if (newBuffer || lastChanged >= firstChanged) {
        batch.gpu.update(
          batch.cells,
          newBuffer ? 0 : firstChanged,
          newBuffer ? count * 3 : lastChanged + 1
        )
      }
      bounds(batch.box, origin, model.buffers.bounds, minX, minY, minZ, maxX, maxY, maxZ)
    }
    if (runs.sparse) {
      const b = mergeBakedVoxelModels(runs, cells)
      const draw: ModelDraw = (models.sparse ??= createDraw(pass.shape(), origin, 0, b))
      draw.sparseBytes = b.vertices.byteLength + b.indices.byteLength
      draw.shape.update(b.vertices, b.indices)
      draw.opaque = b.opaqueCount
      draw.blended = b.blendedCount
      bounds(draw.box, origin, b.bounds)
    } else if (models.sparse) {
      releaseSparse(models.sparse)
      models.sparse = undefined
    }
    for (const [model, batch] of modelBatches) {
      if (batch.count) continue
      releaseBatch(model, batch)
      modelBatches.delete(model)
    }
    return entry
  }

  function disposeRegion(entry: RegionEntry, fade = false) {
    if (entry.models) releaseModels(entry.models)
    voxelTerrain.remove(entry.upload.key, { fade })
  }

  // Region uploads and the decoded atlas are CPU-owned. While a replacement
  // device opens, apply edits to this same map and upload only its latest state.
  function lost(event?: Event) {
    if (disposed) return
    event?.preventDefault()
    if (recovering) {
      interrupted = true
      return
    }
    recovering = true
    frames.rest()
    for (const entry of regions.values()) {
      if (entry.models) releaseModels(entry.models)
      entry.models = undefined
    }
    voxelTerrain.dispose()
    guides.dispose()
    pass.dispose()
    if (event) options.canvas.addEventListener('webglcontextrestored', restore, { once: true })
    else restore()
  }
  async function openReplacement() {
    interrupted = false
    const next = await openWorld(options.canvas, lost)
    if (!interrupted) return next
    next.dispose()
    throw new Error('World graphics device lost while opening.')
  }
  function restore() {
    void reopen(openReplacement, () => disposed)
      .then(next => {
        if (!next) return
        if (disposed) {
          next.dispose()
          return
        }
        pass = next
        voxelTerrain = createVoxelTerrain(three, pass, atlas)
        recovering = false
        for (const entry of regions.values()) buildRegion(entry.upload, entry)
        requestRender()
      })
      .catch(error => {
        console.error('Could not restore the world viewport', error)
        options.onLost?.()
      })
  }

  function clearModelCache() {
    runs.reset(0)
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
    if (recovering) {
      if (previous) releaseMaterials(previous)
      regions.set(upload.key, { upload })
      return
    }
    regions.set(upload.key, buildRegion(upload, previous))
    requestRender()
  }

  /** Remove a region; with `fade` its terrain fades out instead of vanishing. */
  function removeRegion(key: string, options: { fade?: boolean } = {}) {
    const entry = regions.get(key)
    if (!entry) return
    releaseMaterials(entry)
    if (!recovering) disposeRegion(entry, options.fade === true)
    regions.delete(key)
    requestRender()
  }

  function clearRegions() {
    for (const key of [...regions.keys()]) removeRegion(key)
  }

  /** Rebind atlas IDs and cached model buffers after pack assets reload. */
  function refreshMaterials() {
    materialGeneration++
    const uploads = [...regions.values()].map(entry => entry.upload)
    clearRegions()
    clearModelCache()
    atlas.clear()
    placeholders.length = users.length = 0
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
    size.width = width
    size.height = height
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const w = Math.floor(width * ratio),
      h = Math.floor(height * ratio)
    const resized = options.canvas.width !== w || options.canvas.height !== h
    if (resized) {
      options.canvas.width = w
      options.canvas.height = h
    }
    perspective.aspect = width / height
    perspective.updateProjectionMatrix()
    const halfHeight = (orthographic.top - orthographic.bottom) / 2 || 10
    orthographic.left = (-halfHeight * width) / height
    orthographic.right = (halfHeight * width) / height
    orthographic.top = halfHeight
    orthographic.bottom = -halfHeight
    orthographic.updateProjectionMatrix()
    // Resizing clears the canvas, so draw before this frame is shown.
    if (options.isShown?.() === false) return
    if (resized && !recovering) frames.drawImmediately()
    else requestRender()
  }

  const near = new three.Vector3(),
    direction = new three.Vector3(),
    scratch = new three.Vector3()
  /** World-space ray through a client point. Navigation keeps two rays across a zoom. */
  function screenRay(clientX: number, clientY: number): Ray {
    const rect = options.canvas.getBoundingClientRect()
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1
    const y = 1 - ((clientY - rect.top) / Math.max(1, rect.height)) * 2
    camera.updateMatrixWorld()
    near.set(x, y, -1).unproject(camera)
    direction.set(x, y, 1).unproject(camera).sub(near).normalize()
    if (camera === orthographic)
      near.addScaledVector(direction, scratch.subVectors(camera.position, near).dot(direction))
    return {
      origin: { x: near.x, y: near.y, z: near.z },
      direction: { x: direction.x, y: direction.y, z: direction.z }
    }
  }

  /** Read layout once and project all the selection handles in one pass. */
  function nearestHandle(
    handles: readonly Three.Object3D[],
    clientX: number,
    clientY: number,
    radius: number
  ) {
    const rect = options.canvas.getBoundingClientRect()
    camera.updateMatrixWorld()
    let closest = radius * radius
    let best: Three.Object3D | undefined
    for (const handle of handles) {
      scratch.copy(handle.position).project(camera)
      if (scratch.z > 1) continue
      const dx = rect.left + (scratch.x + 1) * 0.5 * rect.width - clientX
      const dy = rect.top + (1 - scratch.y) * 0.5 * rect.height - clientY
      const d = dx * dx + dy * dy
      if (d < closest) {
        best = handle
        closest = d
      }
    }
    return best
  }

  function renderFrame(delta: number, now: number) {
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
    voxelTerrain.begin(camera)
    voxelTerrain.draw(false)
    overlays.updateMatrixWorld()
    calls = triangles = 0
    for (let i = 0; i < draws.length; i++) {
      const draw = draws[i]!
      if (!voxelTerrain.frustum.intersectsBox(draw.box)) continue
      drawModel(draw, false)
      if (draw.blended) {
        draw.depth = -draw.box.getCenter(center).applyMatrix4(camera.matrixWorldInverse).z
        translucent.push(draw)
      }
    }
    voxelTerrain.draw(true)
    if (translucent.length) {
      translucent.sort(backToFront)
      for (const mesh of translucent) drawModel(mesh, true)
      translucent.length = 0
    }
    guides.collect(overlays)
    guides.draw(pass, voxelTerrain.viewProjection)
    pass.end()
    const active = continuous || voxelTerrain.animating()
    if (options.onStats) {
      while (frameCount && now - frameTimes[frameHead]! > 1000) {
        frameHead = (frameHead + 1) & (frameTimes.length - 1)
        frameCount--
      }
      if (frameCount === frameTimes.length) {
        const next = new Float64Array(frameCount * 2)
        for (let i = 0; i < frameCount; i++)
          next[i] = frameTimes[(i + frameHead) & (frameCount - 1)]!
        frameTimes = next
        frameHead = 0
      }
      frameTimes[(frameHead + frameCount) & (frameTimes.length - 1)] = now
      frameCount++
      if (!active || now - lastStats >= 200) {
        lastStats = now
        const terrainStats = voxelTerrain.stats()
        options.onStats({
          fps: frameCount,
          drawCalls: calls + guides.calls + terrainStats.drawCalls,
          triangles: triangles + guides.triangles + terrainStats.quads * 2,
          regions: regions.size
        })
      }
    }
    // Fades advance per frame, so they keep frames coming until done.
    return active
  }

  function requestRender() {
    if (!recovering && options.isShown?.() !== false) frames.request()
  }

  /** Release frame targets before measuring what remains. */
  function park() {
    frames.rest()
    if (!recovering) pass.rest?.()
    let bytes = voxelTerrain.heldBytes() + atlas.heldBytes() + guides.heldBytes()
    for (const model of compiledModels.values()) {
      if (!model) continue
      const { vertices, indices } = model.buffers
      bytes += (vertices.byteLength + indices.byteLength) * (model.shape ? 2 : 1)
    }
    for (const { upload, materials, models } of regions.values()) {
      const { quads, modelInstances } = upload.mesh
      bytes += quads.byteLength + (materials?.byteLength ?? 0)
      if (modelInstances) bytes += modelInstances.cells.byteLength + modelInstances.runs.byteLength
      if (!models) continue
      bytes += models.sparse?.sparseBytes ?? 0
      for (const batch of models.modelBatches.values()) bytes += batch.cells.byteLength * 2
    }
    return bytes
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (recovering) options.canvas.removeEventListener('webglcontextrestored', restore)
    frames.dispose()
    if (atlasFlushTimer !== null) clearTimeout(atlasFlushTimer)
    atlasFlushTimer = null
    clearRegions()
    clearModelCache()
    overlays.traverse(object => {
      const drawable = object as Three.Mesh
      drawable.geometry?.dispose()
      const material = drawable.material
      for (const entry of Array.isArray(material) ? material : material ? [material] : [])
        entry.dispose()
    })
    if (!recovering) {
      voxelTerrain.dispose()
      guides.dispose()
      pass.dispose()
    }
    atlas.dispose()
  }

  return {
    three,
    overlays,
    perspective,
    orthographic,
    get camera() {
      return camera
    },
    size,
    setRegion,
    removeRegion,
    clearRegions,
    refreshMaterials,
    regionKeys,
    setAtmosphere,
    setOrthographic,
    resize,
    screenRay,
    nearestHandle,
    requestRender,
    park,
    dispose
  }
}
