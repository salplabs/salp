// @vitest-environment node
import { expect, it, vi } from 'vite-plus/test'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import { modelCommandToolkit } from './modelCommandFeatureContribution'
vi.mock('@salplabs/ide-runtime/browser', () => ({
  parseJsonc: vi.fn(async (source: string) => JSON.parse(source))
}))
it('uses canonical runtime parsing and refuses animation curve sidecars before patching', async () => {
  const source = JSON.stringify({
    'minecraft:geometry': [
      { description: { identifier: 'geometry.test' }, bones: [{ name: 'body', pivot: [0, 0, 0] }] }
    ]
  })
  await modelCommandToolkit.model(source, 'geometry.test', [
    { op: 'bone_vector', bone: 'body', field: 'pivot', value: [1, 2, 3] }
  ])
  expect(parseJsonc).toHaveBeenCalledWith(source)
  await expect(
    modelCommandToolkit.animation(
      '{}',
      'animation.test',
      [],
      'RP/animations/test.json',
      async () => '{"curves":true}'
    )
  ).rejects.toThrow('sidecar')
})
