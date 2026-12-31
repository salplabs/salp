import { StudioDelta } from '../../../app/features/texture/model/texturePixels'

/** Preserve opaque pixel buffers while copying reactive metadata into a renderer-neutral record. */
export function copyTextureRecord<T>(value: T): T {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return value
  // A revision reads its pixels through its own methods, so a plain copy loses them.
  if (value instanceof StudioDelta) return value
  if ('data' in value && 'width' in value && 'height' in value && ArrayBuffer.isView(value.data))
    return value
  if (Array.isArray(value)) return value.map(copyTextureRecord) as T
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, copyTextureRecord(item)])
  ) as T
}
