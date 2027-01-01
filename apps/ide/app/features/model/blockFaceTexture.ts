import {
  blockVisuals,
  readBlockVisual,
  resolveBlockMaterial,
  type BlockMaterialInstance,
  type BlockVisualKind
} from '@salplabs/editor-model'

/**
 * The material instances a block draws now as `kind` (placed, item or
 * embedded): its own, then each permutation whose condition holds, a later
 * one winning. An item or embedded look the file does not declare is the
 * placed one.
 */
export function activeBlockMaterials(
  document: unknown,
  kind: BlockVisualKind,
  holds: (condition: string | null) => boolean | null
): BlockMaterialInstance[] {
  const visuals = blockVisuals(document)
  const own = visuals.find(visual => visual.kind === kind && visual.permutation === null)
  const start = own?.declared ? own : visuals.find(visual => visual.id === 'placed')!
  let materials = readBlockVisual(start, document).materials
  for (const visual of visuals) {
    if (visual.permutation === null || visual.kind !== start.kind) continue
    if (holds(visual.condition) !== true) continue
    const next = readBlockVisual(visual, document).materials
    if (next.length) materials = next
  }
  return materials
}

/**
 * The terrain texture a block face draws: the instance the face names, else
 * the instance for its side, else `*`, following instances that reuse
 * another by name. Null when none sets a texture.
 */
export function blockFaceTexture(
  materials: readonly BlockMaterialInstance[],
  face: string,
  materialInstance: string | null
): string | null {
  const byKey = new Map(materials.map(instance => [instance.key, instance.alias ?? instance]))
  const key = [materialInstance, face, '*'].find(candidate => candidate && byKey.has(candidate))
  return key ? (resolveBlockMaterial<BlockMaterialInstance>(byKey, key)?.texture ?? null) : null
}
