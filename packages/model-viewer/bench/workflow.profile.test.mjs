import { Session } from 'node:inspector'
import { writeFileSync } from 'node:fs'
import { it } from 'vite-plus/test'
import { DataTexture } from 'three'
import { Model } from '../lib/Model'

class PreviewModel extends Model {
  async loadTexture() {
    const pixels = new Uint8Array(64 * 64 * 4).fill(255)
    for (let index = 0; index < pixels.length; index += 32) pixels[index + 3] = 128
    const texture = new DataTexture(pixels, 64, 64)
    texture.needsUpdate = true
    return texture
  }
}
function fixture(count) {
  return {
    description: { identifier: 'geometry.workflow', texture_width: 64, texture_height: 64 },
    bones: Array.from({ length: Math.max(1, Math.ceil(count / 20)) }, (_, bone) => ({
      name: `bone_${bone}`,
      pivot: [bone % 16, bone / 16, 0],
      rotation: [bone % 3, 0, bone % 7],
      cubes: Array.from({ length: Math.min(20, count - bone * 20) }, (_, cube) => ({
        origin: [cube % 8, Math.floor(cube / 8), bone % 8],
        size: [1, 1, 1],
        uv: [cube % 16, Math.floor(cube / 16)]
      }))
    }))
  }
}
it.skipIf(!process.env.SALP_PREVIEW_PROFILE)(
  'profiles real preview edit workflows',
  async () => {
    const source = fixture(2000)
    const model = new PreviewModel(source, 'memory.png')
    await model.create()
    const session = new Session()
    session.connect()
    const post = (name, params = {}) =>
      new Promise((resolve, reject) =>
        session.post(name, params, (error, value) => (error ? reject(error) : resolve(value)))
      )
    await post('Profiler.enable')
    await post('Profiler.setSamplingInterval', { interval: 100 })
    const profiles = {}
    for (const kind of ['cube-geometry', 'cube-uv']) {
      await post('Profiler.start')
      const end = performance.now() + 1500
      let count = 0
      while (performance.now() < end) {
        const cube = source.bones[0].cubes[0]
        if (kind === 'cube-geometry') cube.origin[0] = (count % 64) / 8
        else cube.uv = [count % 64, 0]
        model.updateGeometry(source, [{ kind, bone: 'bone_0', cube: 0 }])
        model.getGroup().updateMatrixWorld(true)
        for (const bone of model.getBoneMap().values()) bone.updateMatrixWorld(true)
        count++
      }
      profiles[kind] = { count, profile: (await post('Profiler.stop')).profile }
    }
    session.disconnect()
    model.dispose()
    writeFileSync(process.env.SALP_PREVIEW_PROFILE, JSON.stringify(profiles))
  },
  120000
)
