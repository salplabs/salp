import type { BedrockGeometry, Vec3 } from '@salpland/model-viewer/core'
import type { WorldBlockLibrary } from '@salpland/ide-runtime/protocol'
import type { BlockModelDefinition } from './blockModels'
import type { Face, StudioBlock } from './studioTypes'
import { faceTextureFor, texturePathFor } from '~/features/shared/worldBlocks'
import { boxFaceUv } from '@salpland/pyrosome/blockUv'

/** `[minX, minY, minZ, maxX, maxY, maxZ]` in block sixteenths, as the Rust shapes use. */
export type ShapeBox = readonly [number, number, number, number, number, number]

const FACES: readonly Face[] = ['up', 'down', 'north', 'south', 'east', 'west']

/**
 * Bedrock geometry for shape boxes. Each face's material instance is its
 * direction, so the block's own face textures apply as on a placed block.
 */
function shapeBoxGeometry(boxes: readonly ShapeBox[]): BedrockGeometry {
  return {
    description: {
      identifier: 'geometry.salp.block_shape',
      texture_width: 16,
      texture_height: 16
    },
    bones: [
      {
        name: 'root',
        pivot: [0, 0, 0],
        cubes: boxes.map(box => ({
          // Geometry X runs opposite to block X about the block center.
          origin: [8 - box[3], box[1], box[2] - 8] as Vec3,
          size: [box[3] - box[0], box[4] - box[1], box[5] - box[2]] as Vec3,
          uv: Object.fromEntries(
            FACES.map(face => [face, { ...boxFaceUv(face, box), material_instance: face }])
          )
        }))
      }
    ]
  } as BedrockGeometry
}

/**
 * The inventory item of a box-shaped block (slab, stairs, wall, fence, pane,
 * carpet) from the library's Rust-derived inventory shapes, textured with
 * the block's own faces and variant states.
 */
export function inventoryShapeModel(
  block: StudioBlock,
  library: WorldBlockLibrary | null
): BlockModelDefinition | null {
  const boxes = library?.inventoryShapes?.[block.name]
  if (!library || !boxes?.length) return null
  const definition = library.blocks[block.name]
  const materials: BlockModelDefinition['materials'] = {}
  for (const face of FACES) {
    const alias = faceTextureFor(definition, face, block)?.alias
    const texture = alias ? texturePathFor(library, alias, block) : null
    if (texture)
      materials[face] = {
        texture,
        renderMethod: 'alpha_test',
        firstFrame: texture.startsWith('textures/blocks/')
      }
  }
  return Object.keys(materials).length ? { geometry: shapeBoxGeometry(boxes), materials } : null
}
