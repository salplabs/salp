import type { BedrockGeometry, IUVObj, Vec3 } from '@salplabs/model-viewer/core'
import type { BlockModelDefinition } from './blockModels'

/** Compose authored model parts without another geometry compiler. */
export function combineBlockModelParts(
  parts: readonly { model: BlockModelDefinition; offset?: Vec3 }[]
): BlockModelDefinition {
  const bones: NonNullable<BedrockGeometry['bones']> = []
  const materials: BlockModelDefinition['materials'] = {}
  for (const [index, { model, offset = [0, 0, 0] }] of parts.entries()) {
    const prefix = `part${index}:`
    const shift = (point: Vec3 | undefined) =>
      point?.map((value, axis) => value + offset[axis]!) as Vec3 | undefined
    for (const [slot, material] of Object.entries(model.materials))
      materials[`${prefix}${slot}`] = material
    for (const bone of model.geometry.bones ?? []) {
      bones.push({
        ...bone,
        name: `${prefix}${bone.name}`,
        parent: bone.parent ? `${prefix}${bone.parent}` : undefined,
        pivot: shift(bone.pivot),
        cubes: bone.cubes?.map(cube => ({
          ...cube,
          origin: shift(cube.origin),
          pivot: shift(cube.pivot),
          uv:
            cube.uv && !Array.isArray(cube.uv)
              ? (Object.fromEntries(
                  Object.entries(cube.uv).map(([face, uv]) => [
                    face,
                    { ...uv, material_instance: `${prefix}${uv.material_instance ?? '*'}` }
                  ])
                ) as IUVObj)
              : cube.uv
        }))
      })
    }
  }
  return { geometry: { ...parts[0]!.model.geometry, bones }, materials }
}
