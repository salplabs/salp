import type { CompiledBedrockGeometry } from '../core/types'

/**
 * What a ray needs to find triangles, keyed by element and face instead of
 * index-buffer position, so a material change that reorders the index buffer
 * leaves it untouched. Elements are grouped by bone (CSR); their bind-pose
 * AABBs are read from the compiled geometry, which edits keep current in
 * place. Only {@link faceTriangleStart} follows the draw order, and the
 * material ranges rewrite it as they lay faces out.
 */
export type ElementRayIndex = {
  /** The geometry whose element bounds and face rows the ray reads. */
  compiled: Pick<CompiledBedrockGeometry, 'elements' | 'faces' | 'uvs'>
  boneCount: number
  /** CSR offsets per bone into `boneElements` (length `boneCount + 1`). */
  boneStart: Int32Array
  /** Only needed for external geometry supplied out of compiler order. */
  boneElements: Int32Array | null
  /** Omitted when every quad retains its two triangles in compiler order. */
  faceTriangleStart: Uint32Array | undefined
}

export function buildElementRayIndex(
  compiled: Pick<CompiledBedrockGeometry, 'elements' | 'faces' | 'uvs'>,
  boneCount: number,
  faceTriangleStart: Uint32Array | undefined
): ElementRayIndex {
  const { elements } = compiled
  const count = Math.max(1, boneCount)
  const boneStart = new Int32Array(count + 1)
  let ordered = true,
    previous = -1
  for (let element = 0; element < elements.count; element++) {
    const bone = elements.bone[element]!
    if (bone < previous || bone >= count) ordered = false
    previous = bone
    if (bone < count) boneStart[bone + 1]!++
  }
  for (let bone = 0; bone < count; bone++) boneStart[bone + 1]! += boneStart[bone]!
  if (ordered)
    return { compiled, boneCount: count, boneStart, boneElements: null, faceTriangleStart }
  const cursor = boneStart.slice(0, count)
  const boneElements = new Int32Array(boneStart[count]!)
  for (let element = 0; element < elements.count; element++) {
    const bone = elements.bone[element]!
    if (bone < count) boneElements[cursor[bone]!++] = element
  }
  return { compiled, boneCount: count, boneStart, boneElements, faceTriangleStart }
}
