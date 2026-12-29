import { describe, test } from 'vite-plus/test'
import { compileBedrockGeometry } from '../lib/core'
import { compileBoneModifier, sampleCompiledChannel } from '../lib/Animations/interpolate'
import { BedrockModelInstance } from '../lib/scene'
import type { IGeoSchema } from '../lib/Schema/Model'

const cubes = Array.from({ length: 250 }, (_, index) => ({
  origin: [index % 16, Math.floor(index / 16), 0] as [number, number, number],
  size: [1, 1, 1] as [number, number, number],
  uv: [index % 16, Math.floor(index / 16)] as [number, number]
}))

const geometry: IGeoSchema = {
  description: { identifier: 'geometry.bench', texture_width: 64, texture_height: 64 },
  bones: [{ name: 'root', pivot: [0, 0, 0], cubes }]
}

const channel = Object.fromEntries(
  Array.from({ length: 100 }, (_, index) => [String(index / 20), [index, 0, 0]])
)
const compiledChannel = compileBoneModifier(channel as never, () => 0)!
const env = { this: 0 } as never

describe('model compiler', () => {
  test('compile representative geometry', async ({ bench }) => {
    await bench('compile representative geometry', () => {
      compileBedrockGeometry(geometry)
    }).run()
  })

  test('1,000 deterministic animation seeks', async ({ bench }) => {
    await bench('1,000 deterministic animation seeks', () => {
      for (let index = 0; index < 1_000; index++) {
        const time = (index % 100) / 20
        sampleCompiledChannel(compiledChannel, time, env, [0, 0, 0], false, 0, [0, 0, 0])
      }
    }).run()
  })

  test('1,000 same-topology UV updates', async ({ bench }) => {
    await bench('1,000 same-topology UV updates', () => {
      const instance = new BedrockModelInstance(geometry)
      const next = structuredClone(geometry)
      for (let index = 0; index < 1_000; index++) {
        next.bones![0]!.cubes![0]!.uv = [index % 64, 0]
        instance.updateGeometry(next, [{ kind: 'cube-uv', bone: 'root', cube: 0 }])
      }
      instance.dispose()
    }).run()
  })
})
