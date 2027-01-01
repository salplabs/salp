import { makeImageData } from '@salplabs/asset-source/imageData'
import { parseJsonc } from './jsonc'
import {
  regionLabel,
  type FaceRegion,
  type TextureOperation,
  type TextureToolkit,
  type ToolkitGeometry
} from './textureToolkit'
import { projectPath } from '../projectPaths'
import type { AgentWorkspace } from '../changes/workspace'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { escapeRegExp } from '@salplabs/json-source'

/** What the texture tools need from the IDE: the editor's image codec and a canvas to draw previews. */
export type AgentTextureHost = {
  /** Pixel operations and UV layout, contributed by the texture feature. */
  toolkit: TextureToolkit
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
  encode(path: string, image: ImageData): Promise<Uint8Array>
  /** Base64 PNG of the scene: nearest-neighbour, transparency checkerboard, optional grid and outlines. */
  render(scene: PreviewScene): Promise<string>
}

export type PreviewOverlay = {
  x: number
  y: number
  w: number
  h: number
  color: string
  label?: string
}

export type PreviewScene = {
  /** One image, or several for a contact sheet (each shown in a numbered cell). */
  tiles: { image: ImageData; label?: string }[]
  /** Screen pixels per texture pixel for a single image. */
  scale: number
  grid: boolean
  overlays?: PreviewOverlay[]
  /** Contact sheets: cell edge in screen pixels. */
  cell?: number
}

/** Longest preview side; large enough to read single pixels on 16–64 px textures. */
const PREVIEW_SIDE = 768
const MAX_PREVIEW_CHARS = 700_000
const IMAGE = /\.(?:png|tga)$/i

type Loaded = { image: ImageData; path: string }

function fail(output: string): ToolResult {
  return { ok: false, output }
}

async function hostOf(workspace: AgentWorkspace): Promise<AgentTextureHost | ToolResult> {
  return (await workspace.textures?.()) ?? fail('Texture tools are not available in this IDE.')
}

function previewScale(width: number, height: number, requested?: unknown): number {
  const auto = Math.max(1, Math.min(32, Math.floor(PREVIEW_SIDE / Math.max(width, height))))
  return typeof requested === 'number' && requested >= 1
    ? Math.min(Math.round(requested), auto)
    : auto
}

async function preview(host: AgentTextureHost, scene: PreviewScene): Promise<ToolResult['images']> {
  // Large textures or many tiles: shrink until the PNG fits the tool result budget.
  for (let attempt = 0; attempt < 4; attempt++) {
    const data = await host.render(scene)
    if (data.length <= MAX_PREVIEW_CHARS) return [{ mimeType: 'image/png', data }]
    scene = {
      ...scene,
      scale: Math.max(1, Math.floor(scene.scale / 2)),
      cell: scene.cell ? Math.max(32, Math.floor(scene.cell / 1.5)) : undefined,
      grid: false
    }
  }
  return []
}

async function savedTexturePreview(
  path: string,
  render: (() => Promise<ToolResult['images']>) | null
) {
  let images: ToolResult['images'] = []
  let previewError: string | undefined
  try {
    if (render) images = await render()
  } catch (error) {
    previewError = (error instanceof Error ? error.message : String(error)).slice(0, 8000)
  }
  const data: ToolResult['data'] = {
    version: 1,
    changedPaths: [path],
    checks: [
      {
        kind: 'preview',
        state: !render ? 'not_run' : images?.length ? 'passed' : 'unavailable',
        ...(previewError ? { message: previewError } : {})
      }
    ]
  }
  const notice = !render
    ? 'Preview omitted.'
    : !images?.length
      ? `Saved, but preview unavailable${previewError ? `: ${previewError}` : ' within image budget'}.`
      : ''
  return { images, data, notice }
}

async function loadImage(
  workspace: AgentWorkspace,
  host: AgentTextureHost,
  rawPath: unknown
): Promise<Loaded | ToolResult> {
  const path = typeof rawPath === 'string' ? projectPath(rawPath) : null
  if (!path) return fail('path must be a project-relative .png or .tga file.')
  if (!IMAGE.test(path)) return fail(`${path} is not a .png or .tga texture.`)
  const bytes = await workspace.readBytes?.(path)
  if (!bytes) return fail(`Texture not found: ${path}`)
  return { image: await host.decode(path, bytes), path }
}

type LoadedGeometry = { geometry: ToolkitGeometry; path: string; identifier: string }

/** A `.geo.json` path, or a geometry identifier found in the project's model files. */
async function loadGeometry(
  kit: TextureToolkit,
  workspace: AgentWorkspace,
  reference: unknown
): Promise<LoadedGeometry | string> {
  if (typeof reference !== 'string' || !reference.trim())
    return 'geometry must be a .geo.json path or an identifier like geometry.forest.firefly.'
  const wanted = reference.trim()
  const direct = /\.json$/i.test(wanted) ? projectPath(wanted) : null
  const paths = new Set<string>()
  if (direct) paths.add(direct)
  else {
    const hits = await workspace.search({
      pattern: escapeRegExp(wanted),
      caseSensitive: true,
      includeGlobs: ['**/*.json']
    })
    for (const hit of hits) if (/\.geo\.json$|(?:^|\/)models\//i.test(hit.path)) paths.add(hit.path)
  }
  for (const path of paths) {
    const text = await workspace.readText(path)
    if (text === null) {
      if (direct) return `Model not found: ${path}`
      continue
    }
    let geometries: ToolkitGeometry[]
    try {
      geometries = kit.parseGeometries(parseJsonc(text))
    } catch (error) {
      if (direct)
        return `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
      continue
    }
    const geometry = direct ? geometries[0] : geometries.find(entry => entry.identifier === wanted)
    if (geometry) return { geometry, path, identifier: geometry.identifier }
  }
  return direct
    ? `${direct} has no geometry.`
    : `No model file defines ${wanted}. Pass the .geo.json path instead.`
}

function textureSize(geometry: ToolkitGeometry): { width: number; height: number } {
  return { width: geometry.textureWidth ?? 64, height: geometry.textureHeight ?? 64 }
}

/** Faces in pixels of `image`, which may be an integer multiple (HD) of the geometry's texture size. */
function facesFor(
  geometry: ToolkitGeometry,
  image: { width: number; height: number }
): { faces: FaceRegion[]; note: string | null } {
  const size = textureSize(geometry)
  const scale = image.width / size.width
  const note =
    scale !== image.height / size.height || !Number.isInteger(scale)
      ? `The texture is ${image.width}×${image.height} but the geometry expects ${size.width}×${size.height} (or a whole multiple); faces may not line up.`
      : null
  return { faces: geometry.faces(Number.isInteger(scale) && scale > 0 ? scale : 1), note }
}

function overlays(
  kit: TextureToolkit,
  faces: readonly FaceRegion[],
  geometry: ToolkitGeometry,
  labels: boolean
): PreviewOverlay[] {
  const colors = kit.boneColors(
    geometry.bones.map(bone => bone.name),
    new Map()
  )
  const cubeCount = new Map(geometry.bones.map(bone => [bone.name, bone.cubes]))
  return faces.map(face => ({
    x: face.x,
    y: face.y,
    w: face.w,
    h: face.h,
    color: kit.rgbaHex(colors.get(face.bone) ?? [255, 255, 255, 255]),
    label: labels
      ? regionLabel(face, cubeCount.get(face.bone) ?? 1).replace(
          `/${face.face}`,
          `/${face.face.slice(0, 1).toUpperCase()}`
        )
      : undefined
  }))
}

export function describeLayout(faces: readonly FaceRegion[], geometry: ToolkitGeometry): string {
  const cubeCount = new Map(geometry.bones.map(bone => [bone.name, bone.cubes]))
  const lines: string[] = []
  const byBone = new Map<string, FaceRegion[]>()
  for (const face of faces) byBone.set(face.bone, [...(byBone.get(face.bone) ?? []), face])
  for (const [bone, entries] of byBone) {
    const parts = entries.map(face => {
      const prefix = (cubeCount.get(bone) ?? 1) > 1 ? `${face.cube}/` : ''
      const flips = [
        face.flipX ? 'mirrored left↔right' : '',
        face.flipY ? 'mirrored top↔bottom' : ''
      ]
        .filter(Boolean)
        .join(', ')
      return `${prefix}${face.face} ${face.x},${face.y} ${face.w}×${face.h}${flips ? ` (${flips} on the model)` : ''}`
    })
    lines.push(`${bone}: ${parts.join(' · ')}`)
  }
  return lines.join('\n')
}

function summarize(kit: TextureToolkit, image: ImageData): string {
  const colors = kit.colorHistogram(image, 12)
  const clear = kit.transparentShare(image)
  return [
    `${image.width}×${image.height}, ${kit.uniqueColorCount(image)} colors${clear > 0 ? `, ${Math.round(clear * 100)}% transparent` : ''}`,
    colors.length
      ? `Most used: ${colors.map(color => `${color.hex} (${color.count})`).join(', ')}`
      : 'Fully transparent.'
  ].join('\n')
}

function crop(image: ImageData, region: unknown): ImageData | string {
  if (region === undefined) return image
  const raw = region as Record<string, unknown> | null
  const x = Number(raw?.x)
  const y = Number(raw?.y)
  const w = Number(raw?.w)
  const h = Number(raw?.h)
  if (
    ![x, y, w, h].every(Number.isInteger) ||
    w <= 0 ||
    h <= 0 ||
    x < 0 ||
    y < 0 ||
    x + w > image.width ||
    y + h > image.height
  ) {
    return `region must be integers inside the ${image.width}×${image.height} texture.`
  }
  const out = new Uint8ClampedArray(w * h * 4)
  for (let row = 0; row < h; row++)
    out.set(
      image.data.subarray(((y + row) * image.width + x) * 4, ((y + row) * image.width + x + w) * 4),
      row * w * 4
    )
  return makeImageData(w, h, out)
}

function changedRegion(
  before: ImageData,
  after: ImageData
): { x: number; y: number; w: number; h: number } | null {
  let left = before.width,
    top = before.height,
    right = -1,
    bottom = -1
  for (let y = 0; y < before.height; y++)
    for (let x = 0; x < before.width; x++) {
      const offset = (y * before.width + x) * 4
      if (
        before.data[offset] !== after.data[offset] ||
        before.data[offset + 1] !== after.data[offset + 1] ||
        before.data[offset + 2] !== after.data[offset + 2] ||
        before.data[offset + 3] !== after.data[offset + 3]
      ) {
        left = Math.min(left, x)
        top = Math.min(top, y)
        right = Math.max(right, x)
        bottom = Math.max(bottom, y)
      }
    }
  return right < 0 ? null : { x: left, y: top, w: right - left + 1, h: bottom - top + 1 }
}

function paletteGrid(kit: TextureToolkit, image: ImageData): string {
  const ids = new Map<string, string>()
  const rows: string[] = []
  for (let y = 0; y < image.height; y++) {
    let row = ''
    for (let x = 0; x < image.width; x++) {
      const offset = (y * image.width + x) * 4
      const hex = kit.rgbaHex([
        image.data[offset]!,
        image.data[offset + 1]!,
        image.data[offset + 2]!,
        image.data[offset + 3]!
      ])
      let id = ids.get(hex)
      if (!id) {
        id = `c${ids.size}`
        ids.set(hex, id)
      }
      row += id + (x + 1 < image.width ? ' ' : '')
    }
    rows.push(row)
  }
  return `Palette: ${[...ids].map(([hex, id]) => `${id}=${hex}`).join(' ')}\n${rows.join('\n')}`
}

export async function viewTexture(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  let loaded: Loaded | ToolResult
  if (typeof input.vanilla === 'string') {
    if (!workspace.knowledge) return fail('Vanilla textures need the Bedrock knowledge service.')
    const response = await workspace.knowledge.request({
      type: 'vanillaImage',
      path: input.vanilla,
      edition: input.preview === true ? 'preview' : 'stable'
    })
    if (response.type !== 'vanillaImage') return fail('Unexpected answer for a vanilla texture.')
    loaded = {
      image: await host.decode(response.path, response.bytes),
      path: `vanilla ${response.path}`
    }
  } else {
    loaded = await loadImage(workspace, host, input.path)
  }
  if ('output' in loaded) return loaded
  const cropped = crop(loaded.image, input.region)
  if (typeof cropped === 'string') return fail(cropped)
  if (input.detail === 'grid') {
    if (!input.region || cropped.width * cropped.height > 4096)
      return fail(
        'Grid readback requires an explicit region of at most 4096 pixels. Split larger regions into tiles.'
      )
    return {
      ok: true,
      output: `${loaded.path}: ${cropped.width}×${cropped.height}, region=${JSON.stringify(input.region)}; rows increase Y, columns increase X.\n${paletteGrid(host.toolkit, cropped)}`
    }
  }
  if (input.detail === 'summary')
    return { ok: true, output: `${loaded.path}\n${summarize(host.toolkit, cropped)}` }
  let layout: { faces: FaceRegion[]; geometry: ToolkitGeometry; note: string | null } | null = null
  if (input.geometry !== undefined) {
    const geometry = await loadGeometry(host.toolkit, workspace, input.geometry)
    if (typeof geometry === 'string') return fail(geometry)
    layout = { ...facesFor(geometry.geometry, loaded.image), geometry: geometry.geometry }
  }
  const scale = previewScale(cropped.width, cropped.height, input.scale)
  const grid = input.grid === undefined ? scale >= 8 : input.grid === true
  const images = await preview(host, {
    tiles: [{ image: cropped }],
    scale,
    grid,
    overlays:
      layout && input.region === undefined
        ? overlays(host.toolkit, layout.faces, layout.geometry, true)
        : undefined
  })
  const text = [
    `${loaded.path}: ${summarize(host.toolkit, cropped)}`,
    `Preview at ${scale}× (each texture pixel is ${scale}×${scale} screen pixels${grid ? ', one grid cell per pixel' : ''}).`,
    layout?.note ?? '',
    layout ? `UV faces:\n${describeLayout(layout.faces, layout.geometry)}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  return { ok: true, output: text, images }
}

export async function editTexture(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  const path = typeof input.path === 'string' ? projectPath(input.path) : null
  if (!path || !/\.png$/i.test(path)) return fail('path must be a project-relative .png file.')
  if (!Array.isArray(input.operations) || !input.operations.length)
    return fail('operations must list at least one operation.')
  const policy = input.preview ?? 'auto'
  if (!['auto', 'none', 'region', 'full'].includes(String(policy)))
    return fail('preview must be auto, none, region or full.')
  if (
    input.preview_region !== undefined &&
    (!input.preview_region || typeof input.preview_region !== 'object')
  )
    return fail('preview_region must be a texture-pixel rectangle.')
  const palette = host.toolkit.parsePalette(input.palette)
  if (typeof palette === 'string') return fail(palette)
  const strict = input.strict_palette === true
  if (strict && !palette.size) return fail('strict_palette needs a palette.')

  const existing = (await workspace.readBytes?.(path))?.slice() ?? null
  let image: ImageData
  if (existing) {
    image = await host.decode(path, existing)
  } else {
    const create = input.create as Record<string, unknown> | undefined
    const width = Number(create?.width)
    const height = Number(create?.height)
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > 1024 ||
      height > 1024
    ) {
      return fail(
        `${path} does not exist. Pass create: { width, height } to start a new texture, or CreateModelTexture for a model.`
      )
    }
    image = host.toolkit.makeImage(width, height)
  }

  let faces: FaceRegion[] | null = null
  let geometry: ToolkitGeometry | null = null
  let note: string | null = null
  if (input.geometry !== undefined) {
    const loaded = await loadGeometry(host.toolkit, workspace, input.geometry)
    if (typeof loaded === 'string') return fail(loaded)
    geometry = loaded.geometry
    ;({ faces, note } = facesFor(geometry, image))
  }

  const sourceImage = image
  const outcome = host.toolkit.applyOperations({
    image,
    operations: input.operations as TextureOperation[],
    palette,
    strict,
    faces
  })
  if (typeof outcome === 'string') return fail(`${outcome}\nNothing was written.`)
  const changed = changedRegion(sourceImage, outcome.image)
  const requested =
    input.preview_region === undefined ? undefined : crop(outcome.image, input.preview_region)
  if (typeof requested === 'string') return fail(`${requested}\nNothing was written.`)
  if (policy === 'region' && !input.preview_region)
    return fail('preview_region is required when preview is region. Nothing was written.')
  if (existing && !changed)
    return {
      ok: true,
      output: `${path} already matches; nothing was written.`,
      data: {
        version: 1,
        checks: [{ kind: 'preview', state: 'not_run', message: 'No pixel changes.' }]
      }
    }
  const bytes = await host.encode(path, outcome.image)
  if (existing) {
    if (!workspace.writeImage) return fail('This IDE cannot overwrite textures.')
    await workspace.writeImage(path, bytes, existing)
  } else {
    await workspace.writeBytes(path, bytes)
  }
  const modest =
    changed &&
    changed.w * changed.h <=
      Math.max(4096, Math.floor((outcome.image.width * outcome.image.height) / 2))
  const selected =
    policy === 'full'
      ? outcome.image
      : policy === 'region'
        ? requested
        : policy === 'none'
          ? null
          : modest
            ? crop(outcome.image, changed)
            : outcome.image
  const { images, data, notice } = await savedTexturePreview(
    path,
    selected && typeof selected !== 'string'
      ? () =>
          preview(host, {
            tiles: [{ image: selected }],
            scale: previewScale(selected.width, selected.height),
            grid: previewScale(selected.width, selected.height) >= 8,
            overlays:
              selected === outcome.image && faces && geometry
                ? overlays(host.toolkit, faces, geometry, false)
                : undefined
          })
      : null
  )
  return {
    ok: true,
    output: [
      `${existing ? 'Edited' : 'Created'} ${path}: ${input.operations.length} operation${input.operations.length === 1 ? '' : 's'}, ${outcome.changed} pixel${outcome.changed === 1 ? '' : 's'} changed.`,
      summarize(host.toolkit, outcome.image),
      note ?? '',
      notice ||
        `Preview region: ${JSON.stringify(selected === outcome.image ? { x: 0, y: 0, w: outcome.image.width, h: outcome.image.height } : policy === 'region' ? input.preview_region : changed)} in texture pixels.`,
      changed ? `Changed bounds: ${JSON.stringify(changed)}.` : ''
    ]
      .filter(Boolean)
      .join('\n'),
    images,
    data
  }
}

export async function textureLayout(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  const loaded = await loadGeometry(host.toolkit, workspace, input.geometry)
  if (typeof loaded === 'string') return fail(loaded)
  const size = textureSize(loaded.geometry)
  let base: ImageData | null = null
  let texturePath: string | null = null
  if (input.texture !== undefined) {
    const texture = await loadImage(workspace, host, input.texture)
    if ('output' in texture) return texture
    base = texture.image
    texturePath = texture.path
  }
  const { faces, note } = facesFor(loaded.geometry, base ?? size)
  const shown =
    base ??
    host.toolkit.blockOutTexture(
      size.width,
      size.height,
      faces,
      host.toolkit.boneColors(
        loaded.geometry.bones.map(bone => bone.name),
        new Map()
      )
    )
  const scale = previewScale(shown.width, shown.height)
  const images = await preview(host, {
    tiles: [{ image: shown }],
    scale,
    grid: scale >= 12,
    overlays: overlays(host.toolkit, faces, loaded.geometry, true)
  })
  return {
    ok: true,
    output: [
      `${loaded.identifier} (${loaded.path}): texture ${size.width}×${size.height}${texturePath ? `, shown on ${texturePath} (${shown.width}×${shown.height})` : ', shown as a block-out by bone'}.`,
      note ?? '',
      'Face rectangles are x,y w×h in texture pixels. Paint one with EditTexture { geometry, operations: [{ op, face: "bone/face", … }] }; x and y in such an operation are relative to the face.',
      describeLayout(faces, loaded.geometry)
    ]
      .filter(Boolean)
      .join('\n'),
    images
  }
}

export async function createModelTexture(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  const path = typeof input.path === 'string' ? projectPath(input.path) : null
  if (!path || !/\.png$/i.test(path)) return fail('path must be a project-relative .png file.')
  if (await workspace.readBytes?.(path))
    return fail(`${path} already exists. Edit it with EditTexture, or pick a new path.`)
  const loaded = await loadGeometry(host.toolkit, workspace, input.geometry)
  if (typeof loaded === 'string') return fail(loaded)
  const multiple = input.resolution === undefined ? 1 : Number(input.resolution)
  if (![1, 2, 4].includes(multiple))
    return fail('resolution must be 1, 2 or 4 (texture pixels per UV unit).')
  const colors = host.toolkit.parsePalette(input.colors)
  if (typeof colors === 'string') return fail(colors)
  const size = textureSize(loaded.geometry)
  const faces = loaded.geometry.faces(multiple)
  const image = host.toolkit.blockOutTexture(
    size.width * multiple,
    size.height * multiple,
    faces,
    host.toolkit.boneColors(
      loaded.geometry.bones.map(bone => bone.name),
      colors
    )
  )
  await workspace.writeBytes(path, await host.encode(path, image))
  const scale = previewScale(image.width, image.height)
  const { images, data, notice } = await savedTexturePreview(path, () =>
    preview(host, {
      tiles: [{ image }],
      scale,
      grid: scale >= 12,
      overlays: overlays(host.toolkit, faces, loaded.geometry, true)
    })
  )
  return {
    ok: true,
    output: [
      `Created ${path} (${image.width}×${image.height}) for ${loaded.identifier}: every face is blocked out in its bone's color, up faces lighter and down faces darker so orientation is visible.`,
      'Paint it with EditTexture { path, geometry, operations } using face targets such as "head/north". Point the client entity or block at this texture so the model uses it.',
      notice,
      describeLayout(faces, loaded.geometry)
    ]
      .filter(Boolean)
      .join('\n'),
    images,
    data
  }
}

const REFERENCE_LIMIT = 24

export async function textureReferences(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const host = await hostOf(workspace)
  if ('output' in host) return host
  const folder = typeof input.folder === 'string' ? projectPath(input.folder) : null
  if (input.folder !== undefined && !folder) return fail('folder must stay inside the project.')
  const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : ''
  const limit = Math.min(REFERENCE_LIMIT, Math.max(1, Number(input.limit) || 12))
  const paths = (await workspace.listFiles())
    .filter(path => IMAGE.test(path) && /(?:^|\/)textures\//i.test(path))
    .filter(path => !folder || path === folder || path.startsWith(`${folder}/`))
    .filter(path => !query || path.toLowerCase().includes(query))
    .sort()
  if (!paths.length)
    return fail('No project textures match. Leave out folder and query to see all of them.')
  const shown = paths.slice(0, limit)
  const tiles: { image: ImageData; label: string }[] = []
  const lines: string[] = []
  for (const [index, path] of shown.entries()) {
    const bytes = await workspace.readBytes?.(path)
    if (!bytes) continue
    try {
      const image = await host.decode(path, bytes)
      tiles.push({ image, label: String(index + 1) })
      lines.push(
        `${index + 1}. ${path} — ${image.width}×${image.height}, ${host.toolkit
          .colorHistogram(image, 6)
          .map(color => color.hex)
          .join(' ')}`
      )
    } catch {
      lines.push(`${index + 1}. ${path} — could not be decoded`)
    }
  }
  const images = tiles.length ? await preview(host, { tiles, scale: 1, grid: false, cell: 96 }) : []
  return {
    ok: true,
    output: [
      `Project textures${folder ? ` in ${folder}` : ''}${query ? ` matching "${query}"` : ''}: ${paths.length}${paths.length > shown.length ? `, showing ${shown.length}` : ''}. Numbers match the cells in the image.`,
      ...lines,
      'Reuse their resolution and palette for a consistent style; ViewTexture shows one in detail.'
    ].join('\n'),
    images
  }
}
