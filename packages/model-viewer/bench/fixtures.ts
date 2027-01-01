/**
 * Deterministic rigs and clips for the renderer benches and the browser
 * harness. Shapes follow vanilla entities: a bone tree a few levels deep,
 * rotated bones and cubes, mirrored and per-face UVs, and a few material
 * instances. Sizes span a mob (≈100 cubes), a detailed model (≈1k) and a
 * stress model (10k).
 */
import type { IGeoSchema } from '../src/schema/model'
import type { ISingleAnimation } from '../src/schema/animation'

type Vec3 = [number, number, number]

export type RigFixture = {
  name: string
  geometry: IGeoSchema
  bones: string[]
}

export const RIG_SIZES = { mob: 100, detailed: 1_000, stress: 10_000 } as const

/** A rig of `cubes` cubes on `cubes / cubesPerBone` bones in a 4-ary tree. */
export function rigFixture(cubes: number, cubesPerBone = 20): RigFixture {
  const boneCount = Math.max(1, Math.ceil(cubes / cubesPerBone))
  const bones = Array.from({ length: boneCount }, (_, bone) => `bone_${bone}`)
  return {
    name: `${cubes} cubes`,
    bones,
    geometry: {
      description: {
        identifier: `geometry.bench_${cubes}`,
        texture_width: 64,
        texture_height: 64
      },
      bones: bones.map((name, bone) => ({
        name,
        ...(bone ? { parent: bones[Math.floor((bone - 1) / 4)] } : {}),
        pivot: [bone % 16, bone / 16, 0] as Vec3,
        rotation: [bone % 3, 0, bone % 7] as Vec3,
        cubes: Array.from(
          { length: Math.min(cubesPerBone, cubes - bone * cubesPerBone) },
          (_, cube) =>
            cube % 5 === 0
              ? {
                  origin: [cube % 8, Math.floor(cube / 8), bone % 8] as Vec3,
                  size: [2, 1, 1] as Vec3,
                  rotation: [0, 15, 0] as Vec3,
                  uv: {
                    north: { uv: [0, 0], uv_size: [2, 1], material_instance: 'overlay' },
                    south: { uv: [2, 0], uv_size: [2, 1] },
                    east: { uv: [4, 0], uv_size: [1, 1] },
                    west: { uv: [5, 0], uv_size: [1, 1] },
                    up: { uv: [6, 0], uv_size: [2, 1] },
                    down: { uv: [8, 0], uv_size: [2, 1] }
                  }
                }
              : {
                  origin: [cube % 8, Math.floor(cube / 8), bone % 8] as Vec3,
                  size: [1, 1, 1] as Vec3,
                  uv: [cube % 16, Math.floor(cube / 16) % 16] as [number, number],
                  ...(cube % 7 === 0 ? { mirror: true } : {})
                }
        )
      }))
    } as IGeoSchema
  }
}

/**
 * Looping clips over every bone of `rig`: `molang` clips drive rotation with
 * expressions as walk cycles do, the rest sample keyframes.
 */
export function clipFixtures(
  rig: RigFixture,
  count: number,
  molang = Math.ceil(count / 2)
): Record<string, ISingleAnimation> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, clip) => {
      const bones = Object.fromEntries(
        rig.bones.map((name, bone) => [
          name,
          clip < molang
            ? {
                rotation: [
                  `math.sin(query.anim_time * ${90 + bone}) * 10`,
                  0,
                  `math.cos(query.anim_time * 45) * ${bone % 5}`
                ]
              }
            : {
                position: { '0.0': [0, 0, 0], '0.5': [0, 1, 0], '1.0': [0, 0, 0] },
                rotation: { '0.0': [0, 0, 0], '1.0': [0, 360, 0] }
              }
        ])
      )
      return [
        `animation.bench.clip_${clip}`,
        { loop: true, animation_length: 1, bones } as ISingleAnimation
      ]
    })
  )
}
