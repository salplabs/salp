/**
 * The `model-viewer` model every still model preview draws: feature
 * thumbnails, feature visual views and the agent's model renders. Textures
 * come as pixels, so no preview fetches a file of its own.
 */
import { DataTexture, RGBAFormat, UnsignedByteType } from 'three'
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
    super(
      geometry,
      MAIN_TEXTURE,
      {
        materials: attachable.materials ?? {},
        textures: attachable.textures ?? {}
      },
      'off'
    )
  }
  protected override async loadTexture(url: string) {
    const pixels = this.textures.get(url) ?? this.textures.get(MAIN_TEXTURE)
    // Borrow the immutable decoded bytes, including the offset of a
    // sub-image. A canvas round trip also loses RGB at transparent texels.
    const texture = new DataTexture(
      pixels
        ? new Uint8Array(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength)
        : new Uint8Array([205, 215, 230, 255]),
      pixels?.width ?? 1,
      pixels?.height ?? 1,
      RGBAFormat,
      UnsignedByteType
    )
    // Like Model Studio: the entity shader samples raw sRGB values, so no decode.
    texture.flipY = true
    return this.configureTexture(texture)
  }
}
