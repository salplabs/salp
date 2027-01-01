import { joinProjectPath, normalizeProjectPath } from '@salplabs/ide-runtime/browser'
import { textureReferenceForPath } from '~/workbench/creation/textureCreation'
import { PARTICLE_SPRITE_LAYOUT, type ParticleStudioSprite } from './particleStudioData'
import { decodeImageBytes, imageDataToPngBytes } from '~/shared/image/imageCodec'
import { makeImageData } from '@salplabs/asset-source/imageData'

const FRAME = PARTICLE_SPRITE_LAYOUT.frameSize
const ATLAS_WIDTH = FRAME * PARTICLE_SPRITE_LAYOUT.frameCount
const ATLAS_ROWS = PARTICLE_SPRITE_LAYOUT.atlasRows
const ATLAS_HEIGHT = FRAME * ATLAS_ROWS

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/**
 * Keep generated names stable per particle file and per sprite.
 * The path is intentionally based on the source path rather than the display
 * label or identifier so two files with the same identifier cannot collide.
 */
export function spriteTexturePathForParticle(
  particlePath: string,
  sprite: string,
  resourcePack = 'RP'
): string {
  const normalized = particlePath.replaceAll('\\', '/')
  const relative = normalized.match(/(?:^|\/)particles\/(.+)$/i)?.[1] ?? normalized
  const stem = relative.replace(/\.particle\.json$/i, '').replace(/\.json$/i, '')
  const particleName = slug(stem) || 'particle'
  const spriteName = slug(sprite) || 'sprite'
  return joinProjectPath(resourcePack, `textures/particle/${particleName}_${spriteName}.png`)
}

export function textureReferenceForProjectPath(path: string, resourcePack = 'RP'): string {
  return textureReferenceForPath(path, resourcePack)
}

/** Build selectable texture references from project file paths. */
export function textureCandidatesFromProjectFiles(
  files: readonly string[],
  resourcePack = 'RP'
): Array<{ label: string; value: string }> {
  const prefix = joinProjectPath(resourcePack, 'textures') + '/'
  const seen = new Set<string>()
  const candidates: Array<{ label: string; value: string }> = []
  for (const path of files) {
    const normalized = normalizeProjectPath(path)
    if (!normalized.startsWith(prefix) || !/\.(png|tga|jpe?g)$/i.test(normalized)) continue
    const value = textureReferenceForProjectPath(normalized, resourcePack)
    if (!value || seen.has(value)) continue
    seen.add(value)
    candidates.push({
      label: normalized.slice(prefix.length - 'textures/'.length),
      value
    })
  }
  return candidates.sort((left, right) => left.label.localeCompare(right.label))
}

/** Crop one animation row from the bundled particle atlas. */
async function atlasRowBytes(sourceUrl: string, atlasRow: number): Promise<Uint8Array> {
  if (atlasRow < 0 || atlasRow >= ATLAS_ROWS)
    throw new Error(`Sprite row ${atlasRow} is outside the built-in atlas.`)
  const response = await fetch(sourceUrl)
  if (!response.ok) throw new Error('Could not load the built-in particle atlas.')
  const atlas = await decodeImageBytes(sourceUrl, new Uint8Array(await response.arrayBuffer()))
  if (atlas.width !== ATLAS_WIDTH || atlas.height !== ATLAS_HEIGHT)
    throw new Error(`The built-in particle atlas must be ${ATLAS_WIDTH}×${ATLAS_HEIGHT}px.`)
  const data = new Uint8ClampedArray(ATLAS_WIDTH * FRAME * 4)
  const offset = atlasRow * FRAME * ATLAS_WIDTH * 4
  data.set(atlas.data.slice(offset, offset + data.length))
  return imageDataToPngBytes(makeImageData(ATLAS_WIDTH, FRAME, data))
}

/** Read and validate one of the built-in static particle textures. */
async function staticSpriteBytes(sourceUrl: string): Promise<Uint8Array> {
  const response = await fetch(sourceUrl)
  if (!response.ok) throw new Error('Could not load the built-in static particle texture.')
  const bytes = new Uint8Array(await response.arrayBuffer())
  const image = await decodeImageBytes(sourceUrl, bytes)
  if (image.width !== FRAME || image.height !== FRAME)
    throw new Error(`A static particle texture must be ${FRAME}×${FRAME}px.`)
  return bytes
}

/** PNG bytes for a bundled sprite as it is copied into a project. */
export function spriteTextureBytes(sprite: ParticleStudioSprite): Promise<Uint8Array> {
  return sprite.mode === 'animated'
    ? atlasRowBytes(sprite.assetUrl, sprite.atlasRow ?? 0)
    : staticSpriteBytes(sprite.assetUrl)
}
