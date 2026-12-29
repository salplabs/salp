/**
 * The renderer's CPU budgets, measured on
 * the public `Model` API so each phase of the rebuild is compared with the
 * same scenarios. GPU time, pick latency on screen and context counts are
 * measured by the browser harness in `playground/`.
 *
 * Budgets on a mid-range laptop:
 * - compile 10k cubes: 15 ms
 * - show a 1k-cube entity after its files are read: 50 ms
 * - toggle a bone's visibility or material, 10k cubes: 0.05 ms
 * - drag a cube, 10k cubes: 2 ms
 * - play a frame of 1k cubes with 4 passes and 8 clips: 1 ms CPU, 1 ms GPU
 * - pick under the pointer: within a frame, without synchronous GPU readback
 * - vertex data of 10k cubes: 1.5 MB
 * - 12 open studio tabs: one WebGL context
 *
 * Run with `pnpm -C packages/model-viewer bench`.
 */
import { describe, test } from 'vite-plus/test'
import { Box3, DataTexture, Raycaster, Vector3 } from 'three'
import { compileBedrockGeometry } from '../lib/core'
import { Model } from '../lib/Model'
import { clipFixtures, RIG_SIZES, rigFixture, type RigFixture } from './fixtures'

/** A model whose texture is in memory, so no loader or DOM is involved. */
class BenchModel extends Model {
  protected loadTexture() {
    const pixels = new Uint8Array(64 * 64 * 4).fill(255)
    // Some translucent texels, so translucency inference has work to do.
    for (let index = 3; index < pixels.length; index += 64) pixels[index] = 128
    const texture = new DataTexture(pixels, 64, 64)
    texture.needsUpdate = true
    return Promise.resolve(this.configureTexture(texture))
  }
}

async function loaded(rig: RigFixture) {
  const model = new BenchModel(structuredClone(rig.geometry), 'memory.png')
  await model.create()
  return model
}

for (const [size, cubes] of Object.entries(RIG_SIZES)) {
  const rig = rigFixture(cubes)

  describe(`${size} rig (${cubes} cubes)`, () => {
    test('compile', async ({ bench }) => {
      await bench(`compile ${cubes} cubes`, () => {
        compileBedrockGeometry(rig.geometry)
      }).run()
    })

    test('open', async ({ bench }) => {
      await bench(`open a ${cubes}-cube model`, async () => {
        ;(await loaded(rig)).dispose()
      }).run()
    })

    test('hide and show a bone', async ({ bench }) => {
      const model = await loaded(rig)
      const bone = rig.bones[Math.floor(rig.bones.length / 2)]!
      let hidden = false
      await bench(`toggle one bone's visibility, ${cubes} cubes`, () => {
        hidden = !hidden
        if (hidden) model.hideBone(bone)
        else model.showBone(bone)
      }).run()
      model.dispose()
    })

    test('change the body material', async ({ bench }) => {
      const model = await loaded(rig)
      let blend = false
      await bench(`switch the entity material, ${cubes} cubes`, () => {
        blend = !blend
        model.setEntityMaterial(blend ? 'entity_alphablend' : 'entity_alphatest')
      }).run()
      model.dispose()
    })

    test('drag a cube', async ({ bench }) => {
      const model = await loaded(rig)
      const source = structuredClone(rig.geometry)
      const bone = source.bones![0]!
      let step = 0
      await bench(`move one cube, ${cubes} cubes`, () => {
        bone.cubes![1]!.origin = [(step++ % 64) / 8, 0, 0]
        model.updateGeometry(source, [{ kind: 'cube-geometry', bone: bone.name!, cube: 1 }])
      }).run()
      model.dispose()
    })

    test('repaint a cube', async ({ bench }) => {
      const model = await loaded(rig)
      const source = structuredClone(rig.geometry)
      const bone = source.bones![0]!
      let step = 0
      await bench(`move one cube's UV, ${cubes} cubes`, () => {
        bone.cubes![1]!.uv = [step++ % 32, 0]
        model.updateGeometry(source, [{ kind: 'cube-uv', bone: bone.name!, cube: 1 }])
      }).run()
      model.dispose()
    })

    test('pick', async ({ bench }) => {
      const model = await loaded(rig)
      const group = model.getGroup()
      group.updateMatrixWorld(true)
      // Aim near the middle of the model, where a hover usually lands: the
      // first ray of a spiral around its center that hits a cube.
      const center = new Box3().setFromObject(group).getCenter(new Vector3())
      const raycaster = new Raycaster(new Vector3(), new Vector3(0, 0, 1))
      const hits = () => raycaster.intersectObject(group, true).some(hit => model.pick(hit))
      let step = 0
      do {
        const angle = step * 0.7
        raycaster.ray.origin.set(
          center.x + Math.cos(angle) * step * 0.25,
          center.y + Math.sin(angle) * step * 0.25,
          -1000
        )
      } while (!hits() && ++step < 200)
      if (step === 200) throw new Error('the bench ray misses the model')
      await bench(`nearest face pick, ${cubes} cubes`, () => {
        model.nearestFace(raycaster.ray, 0, Infinity)
      }).run()
      await bench(`raycast pick, ${cubes} cubes`, () => {
        for (const hit of raycaster.intersectObject(group, true)) if (model.pick(hit)) break
      }).run()
      model.dispose()
    })
  })
}

describe('playback', () => {
  // A detailed entity: 50 bones, 8 clips (half Molang-driven).
  const rig = rigFixture(RIG_SIZES.detailed)
  const clips = clipFixtures(rig, 8)

  test('tick', async ({ bench }) => {
    const model = await loaded(rig)
    for (const [id, clip] of Object.entries(clips)) {
      model.animator.addAnimation(id, clip)
      model.animator.setClipPlaying(id, true)
    }
    const group = model.getGroup()
    await bench('tick 50 bones x 8 clips + world matrices', () => {
      model.tick(1 / 60)
      group.updateMatrixWorld(true)
    }).run()
    model.dispose()
  })
})
