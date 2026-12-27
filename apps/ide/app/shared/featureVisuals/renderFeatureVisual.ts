/**
 * Draw a `FeatureVisual`, the layered index's answer to what shows a
 * feature. Every path in it is final (a project path or a `__vanilla__/`
 * resource path), so this side only reads the files a visual names and
 * draws them with the renderers the studios use: Model Studio's model, the
 * block browser's inventory icon, the structure renderer and plain textures.
 */
import type { FeatureVisual } from '@salpland/ide-runtime/protocol'
import { cropTextureRegion, particleTextureRegion } from './featureTextures'

export type { FeatureVisual }

/** Draws the model, block and structure visuals; owned by those features. */
type FeatureVisualDrawers = {
  /** Model Studio's renderer; null when the owner has no renderable model. */
  renderModel?(owner: Extract<FeatureVisual, { type: 'model' }>['owner']): Promise<ImageData | null>
  /** The block browser's inventory icon, as PNG bytes. */
  renderBlock?(block: { identifier: string; path?: string | null }): Promise<Uint8Array | null>
  /** An isometric view of `.mcstructure` bytes. */
  renderStructure?(bytes: Uint8Array): Promise<ImageData | null>
}

export type FeatureVisualRenderer = FeatureVisualDrawers & {
  /** Bytes of a path, read buffer → project → vanilla, or null when it does not exist. */
  readBytes(path: string): Promise<Uint8Array | null>
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
  encodePng(image: ImageData): Promise<Uint8Array>
  /** The shared JSONC parser, for a sprite's frame source. */
  parseJsonc(text: string): Promise<unknown>
}

/** The image at a texture path the index answered with, read as given. */
export async function readTexture(
  path: string | null | undefined,
  renderer: Pick<FeatureVisualRenderer, 'readBytes' | 'decode'>
): Promise<ImageData | null> {
  if (!path) return null
  const bytes = await renderer.readBytes(path)
  return bytes ? renderer.decode(path, bytes).catch(() => null) : null
}

async function readDefinition(path: string, renderer: FeatureVisualRenderer): Promise<unknown> {
  const bytes = await renderer.readBytes(path)
  return bytes ? renderer.parseJsonc(new TextDecoder().decode(bytes)).catch(() => null) : null
}

/** A sprite's image, cropped to its frame source's billboard when it has one. */
async function spriteImage(
  visual: Extract<FeatureVisual, { type: 'sprite' }>,
  renderer: FeatureVisualRenderer
): Promise<ImageData | null> {
  const definition =
    visual.texturePath && visual.frameSource ? readDefinition(visual.frameSource, renderer) : null
  // Awaited only once there is an image to crop, so a failure is not unhandled before.
  definition?.catch(() => {})
  const image = await readTexture(visual.texturePath, renderer)
  if (!image || !definition) return image
  return cropTextureRegion(image, particleTextureRegion(await definition))
}

/**
 * The pixels that show `visual`, or null when nothing can be drawn. A model
 * that cannot render (engine armor and boats, `texture_meshes`) shows its
 * item icon, never its UV sheet.
 */
export async function featureVisualImage(
  visual: FeatureVisual,
  renderer: FeatureVisualRenderer
): Promise<ImageData | null> {
  switch (visual.type) {
    case 'model': {
      const model = await renderer.renderModel?.(visual.owner).catch(() => null)
      return model ?? readTexture(visual.owner.iconTexturePath, renderer)
    }
    case 'sprite':
      return spriteImage(visual, renderer)
    case 'structure': {
      const bytes = await renderer.readBytes(visual.path)
      return bytes ? ((await renderer.renderStructure?.(bytes).catch(() => null)) ?? null) : null
    }
    default:
      return null
  }
}

/** PNG bytes that show `visual`, or null when nothing can be drawn. */
export async function renderFeatureVisual(
  visual: FeatureVisual,
  renderer: FeatureVisualRenderer
): Promise<Uint8Array | null> {
  if (visual.type === 'block')
    return (await renderer.renderBlock?.(visual).catch(() => null)) ?? null
  const image = await featureVisualImage(visual, renderer)
  return image ? renderer.encodePng(image) : null
}
