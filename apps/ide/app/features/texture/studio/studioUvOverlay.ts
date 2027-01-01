import { createMemo, createSignal, untrack } from '@solidjs/signals'
import {
  geometryEntryFromValue,
  parseGeometryDocument,
  type EditableGeometry
} from '@salplabs/editor-model'
import type { PixelRect } from '@salplabs/editor-texture'
import { loadGeometryParents } from '~/features/model/geometryParents'
import { missingGeometries, type MissingAsset } from '~/workbench/preview/missingAssets'
import type { ImageEditContext } from '~/workbench/preview/previewContext'
import { geometryFaceTexels, type GeometryFace } from '../geometryFaces'

/** A geometry that draws the texture, and the faces it draws with it. */
type UvModel = {
  id: string
  label: string
  faces: readonly GeometryFace[]
  /**
   * The texture size its UVs measure; a larger image is an HD texture. Null
   * where the geometry declares none: its UVs then measure the image itself.
   */
  textureSize: readonly [number | null, number | null]
}

/** A face's outline on the canvas, in the image's own pixels. */
type UvRegion = PixelRect & { label: string }

type Json = Record<string, unknown>
const record = (value: unknown): Json | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
const shortName = (key: string) => key.slice(key.lastIndexOf(':') + 1).toLowerCase()

/**
 * Whether a block draws a face with one of the terrain atlas `keys`, in any
 * of its permutations. A face names a material instance, else its own side
 * or `*` picks one, and an instance may name another.
 */
export function blockFaceFilter(
  document: unknown,
  keys: readonly string[]
): (face: Pick<GeometryFace, 'face' | 'materialInstance'>) => boolean {
  const wanted = new Set(keys.map(shortName))
  const block = record(record(document)?.['minecraft:block'])
  const components = [
    block?.components,
    ...(Array.isArray(block?.permutations) ? block.permutations : []).map(
      permutation => record(permutation)?.components
    )
  ]
  const looks = components
    .map(entry => record(record(entry)?.['minecraft:material_instances']))
    .filter(look => look !== null)
  const draws = (look: Json, name: string): boolean | null => {
    let instance: unknown = look[name]
    for (let hops = 0; typeof instance === 'string' && hops < 8; hops++) instance = look[instance]
    const texture = record(instance)?.texture
    return typeof texture === 'string' ? wanted.has(shortName(texture)) : null
  }
  return ({ face, materialInstance }) =>
    looks.some(
      look =>
        (materialInstance ? draws(look, materialInstance) : null) ??
        draws(look, face) ??
        draws(look, '*') ??
        false
    )
}

/**
 * Every geometry that draws the texture at `path`, from the entities, attachables and blocks using
 * it. Once it is no longer current, it finds nothing. Geometries no file has go on the `absent` list.
 */
export async function loadUvModels(
  context: ImageEditContext,
  path: string,
  isCurrent = () => true,
  absent: MissingAsset[] = []
): Promise<UvModel[]> {
  const { requestModelAssets, requestLightningFind, readText, parseJsonc } = context
  if (!requestModelAssets || !requestLightningFind || !readText || !parseJsonc) return []
  const assets = await requestModelAssets(path)
  if (!isCurrent()) return []
  const query = { readText, requestLightningFind, parseJsonc }
  const documents = new Map<string, Promise<unknown>>()
  const read = (file: string) => {
    let document = documents.get(file)
    if (!document)
      documents.set(
        file,
        (document = readText(file)
          .then(text => parseJsonc(text))
          .catch(() => null))
      )
    return document
  }
  // Several owners often share one geometry; its faces come from all of them.
  const drawn = new Map<
    string,
    { identifier: string; path: string; owners: typeof assets.owners }
  >()
  for (const owner of assets.owners) {
    absent.push(...missingGeometries(owner))
    for (const { identifier, path: file } of owner.geometries) {
      if (!file) continue
      const key = `${file}#${identifier}`
      const entry = drawn.get(key)
      if (entry) entry.owners.push(owner)
      else drawn.set(key, { identifier, path: file, owners: [owner] })
    }
  }
  const models = await Promise.all(
    [...drawn].map(async ([id, entry]): Promise<UvModel | null> => {
      const document = await read(entry.path)
      if (!isCurrent()) return null
      const geometry = await readGeometry(query, document, entry.identifier)
      if (!geometry) return null
      const filters = await Promise.all(
        entry.owners.map(async owner =>
          owner.kind === 'block'
            ? blockFaceFilter(await read(owner.path), assets.seedIdentifiers)
            : () => true
        )
      )
      const faces = geometryFaceTexels(geometry).filter(face => filters.some(draws => draws(face)))
      if (!faces.length) return null
      const { texture_width: width, texture_height: height } = geometry.description
      return {
        id,
        label: entry.identifier.replace(/^geometry\./, ''),
        faces,
        textureSize: [width || null, height || null]
      }
    })
  )
  return models.filter(model => !!model)
}

async function readGeometry(
  query: Parameters<typeof loadGeometryParents>[0],
  document: unknown,
  identifier: string
): Promise<EditableGeometry | null> {
  if (!document) return null
  // A legacy child draws its parent's bones too.
  const parent = await loadGeometryParents(query, document)
  const entry = geometryEntryFromValue(document, identifier, { parent })
  return entry
    ? (parseGeometryDocument({ format_version: '1.12.0', 'minecraft:geometry': [entry] })
        ?.geometries[0] ?? null)
    : null
}

/** A model's faces on an image of `size`. Faces sharing texels are outlined once and name each other. */
export function uvRegions(
  model: UvModel,
  size: { width: number; height: number }
): readonly UvRegion[] {
  const scaleX = size.width / (model.textureSize[0] ?? size.width)
  const scaleY = size.height / (model.textureSize[1] ?? size.height)
  const regions = new Map<string, UvRegion>()
  for (const face of model.faces) {
    const rect = {
      x: face.x * scaleX,
      y: face.y * scaleY,
      width: face.width * scaleX,
      height: face.height * scaleY
    }
    const key = `${rect.x},${rect.y},${rect.width},${rect.height}`
    const label = `${face.bone} ${face.face}`
    const shared = regions.get(key)
    if (!shared) regions.set(key, { ...rect, label })
    else if (!shared.label.split(', ').includes(label)) shared.label += `, ${label}`
  }
  return [...regions.values()]
}

/**
 * The UVs of the model that draws the open texture, over the canvas. Which
 * models use it comes from the project index; where several do, one is picked.
 */
export function createStudioUvOverlay(options: {
  path(): string
  context(): ImageEditContext | null
  size(): { width: number; height: number } | null
}) {
  const [models, setModels] = createSignal<readonly UvModel[]>([])
  const [missing, setMissing] = createSignal<readonly MissingAsset[]>([])
  const [picked, setPicked] = createSignal<string | null>(null)
  const [visible, setVisible] = createSignal(true)
  const model = createMemo(
    () => models().find(entry => entry.id === picked()) ?? models()[0] ?? null
  )
  const regions = createMemo<readonly UvRegion[]>(() => {
    const shown = model()
    const size = options.size()
    return shown && size && visible() ? uvRegions(shown, size) : []
  })
  let request = 0

  return {
    models,
    /** The geometries that would show where the texture goes, while none can be read. */
    missing: () => (models().length ? [] : missing()),
    model,
    pick: (id: string) => {
      setPicked(id)
    },
    visible,
    setVisible: (next: boolean) => {
      setVisible(next)
    },
    regions,
    /** The smallest face under a texel, for the readout. */
    labelAt(x: number, y: number): string | null {
      let found: UvRegion | null = null
      for (const region of regions()) {
        const inside =
          x + 0.5 >= region.x &&
          y + 0.5 >= region.y &&
          x + 0.5 < region.x + region.width &&
          y + 0.5 < region.y + region.height
        if (inside && (!found || region.width * region.height < found.width * found.height))
          found = region
      }
      return found?.label ?? null
    },
    /**
     * Find the models again, after the texture, the index or a definition changed. False when a
     * newer call took over.
     */
    async refresh() {
      const current = ++request
      const isCurrent = () => current === request
      const context = untrack(options.context)
      const absent: MissingAsset[] = []
      const found = context
        ? await loadUvModels(context, untrack(options.path), isCurrent, absent).catch(() => [])
        : []
      if (!isCurrent()) return false
      setModels(found)
      setMissing(absent)
      return true
    },
    dispose() {
      request++
    }
  }
}
