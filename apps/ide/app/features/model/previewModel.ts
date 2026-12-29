/**
 * The `model-viewer` model every still model preview draws: feature
 * thumbnails, feature visual views and the agent's model renders. Textures
 * come as pixels, so no preview fetches a file of its own.
 */
import { Model, paintTexture } from '@salpland/model-viewer/scene'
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
    return pixels
      ? paintTexture(pixels)
      : { image: { data: new Uint8Array([205, 215, 230, 255]), width: 1, height: 1 }, version: 0 }
  }
}
