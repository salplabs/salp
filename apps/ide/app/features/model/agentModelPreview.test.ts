import { afterEach, expect, it, vi } from 'vite-plus/test'
import { Model } from '@salplabs/model-viewer/scene'
import { renderAgentModel } from './agentModelPreview'
import { renderAgentFrames } from '~/workbench/preview/agentPreviewRenderer'

vi.mock('~/workbench/preview/agentPreviewRenderer', () => ({ renderAgentFrames: vi.fn() }))
afterEach(() => vi.restoreAllMocks())
const value = {
  'minecraft:geometry': [
    {
      description: { identifier: 'geometry.test' },
      bones: [{ name: 'root', cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], uv: [0, 0] }] }]
    }
  ]
}
it('samples canonical animation poses in an isolated model and releases its owner', async () => {
  const dispose = vi.spyOn(Model.prototype, 'dispose')
  const positions: number[] = []
  vi.mocked(renderAgentFrames).mockImplementationOnce(async input => {
    if (!input.root) throw new Error('Expected a model scene')
    for (const frame of input.frames) {
      await input.beforeFrame(frame.time, {} as never)
      const bone = input.root.getObjectByName('#pivot.root') ?? input.root.getObjectByName('root')
      if (!bone) throw new Error('No canonical root bone')
      positions.push(bone.position.x)
    }
    return []
  })
  await renderAgentModel({
    value,
    animation: {
      animations: {
        'animation.test': {
          animation_length: 1,
          bones: { root: { position: { '0': [0, 0, 0], '1': [4, 0, 0] } } }
        }
      }
    },
    times: [0, 1],
    views: ['front'],
    isCurrent: () => true
  })
  expect(positions).toEqual([0, -4])
  expect(dispose).toHaveBeenCalledOnce()
})
it('does not approximate random or implicit-variable animations and still releases the model', async () => {
  const dispose = vi.spyOn(Model.prototype, 'dispose')
  await expect(
    renderAgentModel({
      value,
      animation: {
        animations: { test: { bones: { root: { position: ['variable.unknown', 0, 0] } } } }
      },
      times: [0],
      views: ['front'],
      isCurrent: () => true
    })
  ).rejects.toThrow('does not support random expressions or implicit variables')
  expect(dispose).toHaveBeenCalledOnce()
})
it('resolves a legacy parent another file defines, as thumbnails and Model Studio do', async () => {
  const bones: string[] = []
  vi.mocked(renderAgentFrames).mockImplementationOnce(async input => {
    if (!input.root) throw new Error('Expected a model scene')
    for (const name of ['body', 'wool'])
      if (input.root.getObjectByName(`#pivot.${name}`) ?? input.root.getObjectByName(name))
        bones.push(name)
    return []
  })
  const sheared = {
    format_version: '1.8.0',
    'geometry.sheep.sheared': {
      bones: [{ name: 'body', cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], uv: [0, 0] }] }]
    }
  }
  const find = vi.fn(async () => ['__vanilla__/stable/1/r/resource_pack/models/sheep.json'])
  await renderAgentModel({
    value: {
      format_version: '1.8.0',
      'geometry.sheep:geometry.sheep.sheared': {
        bones: [{ name: 'wool', cubes: [{ origin: [0, 0, 0], size: [3, 3, 3], uv: [0, 0] }] }]
      }
    },
    times: [0],
    views: ['front'],
    isCurrent: () => true,
    geometrySources: {
      readText: async () => JSON.stringify(sheared),
      requestLightningFind: find
    }
  })
  expect(find).toHaveBeenCalledWith(
    expect.objectContaining({ fileType: 'geometry', matches: ['geometry.sheep.sheared'] })
  )
  expect(bones).toEqual(['body', 'wool'])
})
