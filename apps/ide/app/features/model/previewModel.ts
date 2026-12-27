/**
 * The `model-viewer` model every still model preview draws: feature
 * thumbnails, feature visual views and the agent's model renders. Textures
 * come as pixels, so no preview fetches a file of its own.
 */
import { CanvasTexture, DataTexture, RGBAFormat, UnsignedByteType } from 'three'
import { Model } from '@salpland/model-viewer/three'
import type { IGeoSchema } from '@salpland/model-viewer/core'

/** The texture key the main texture draws under. */
export const MAIN_TEXTURE = 'preview:main'

export class PreviewModel extends Model {
  constructor(
    geometry: IGeoSchema,
    /** Pixels by texture key; {@link MAIN_TEXTURE} also stands in for missing keys. */
    private readonly textures: ReadonlyMap<string, ImageData>,
    attachable: { materials?: Record<string, string>; textures?: Record<string, string> } = {}
  ) {
    super(geometry, MAIN_TEXTURE, {
      materials: attachable.materials ?? {},
      textures: attachable.textures ?? {}
    })
  }
  protected override async loadTexture(url: string) {
    const pixels = this.textures.get(url) ?? this.textures.get(MAIN_TEXTURE)
    let texture
    if (pixels && typeof document !== 'undefined') {
      const canvas = document.createElement('canvas')
      canvas.width = pixels.width
      canvas.height = pixels.height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Canvas texture capture is unavailable.')
      context.putImageData(
        new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height),
        0,
        0
      )
      texture = new CanvasTexture(canvas)
    } else
      texture = new DataTexture(
        new Uint8Array([205, 215, 230, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType
      )
    // Like Model Studio: the entity shader samples raw sRGB values, so no decode.
    texture.flipY = true
    return this.configureTexture(texture)
  }
}
