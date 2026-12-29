import { it, expect, vi } from 'vitest'
import { controllerLinks } from './controllerLinks'
import { flowFileOpeners } from './flowFileOpeners'

const id = 'controller.animation.pig'
it('offers Flow on both controller types, keeping client animation files with their own tools', () => {
  const supports = (fileType: string) =>
    flowFileOpeners[0]!.supports({ path: 'nested/file.jsonc', fileType })
  expect(
    ['animationController', 'clientAnimationController', 'animation', 'entity'].every(supports)
  ).toBe(true)
  expect(['clientAnimation', 'renderController'].some(supports)).toBe(false)
})
it('keeps client aliases local to each owner and focuses the right Model Studio part', async () => {
  const project = {
    requestLightningFindMultiple: vi.fn(async () => ['a', 'b']),
    requestLightningFind: vi.fn(async () => []),
    readText: async (path: string) =>
      JSON.stringify({
        [path === 'a' ? 'minecraft:client_entity' : 'minecraft:attachable']: {
          description: { animations: { walk: 'animation.' + path } }
        }
      })
  }
  expect(await controllerLinks(project, 'client', id, 'walk')).toEqual(
    ['a', 'b'].map(path => ({
      path,
      openerId: 'model-edit',
      focusPart: { id: 'animation.' + path, kind: 'clip' }
    }))
  )
  expect((await controllerLinks(project, 'client', id))[0]?.focusPart).toEqual({
    id,
    kind: 'controller'
  })
  expect(await controllerLinks(project, 'client', id, 'missing')).toEqual([])
})
it('opens server timelines in Flow and follows nested server controllers through Flow', async () => {
  const project = {
    requestLightningFindMultiple: vi.fn(async () => ['BP/entities/pig.json']),
    requestLightningFind: vi.fn(async ({ fileType }: { fileType: string }) => [fileType + '.json']),
    readText: async () =>
      JSON.stringify({
        'minecraft:entity': {
          description: {
            animations: { walk: 'animation.walk', other: 'controller.animation.other' }
          }
        }
      })
  }
  expect(await controllerLinks(project, 'server', id, 'walk')).toEqual([
    { path: 'animation.json', openerId: 'flow', focusPart: { kind: 'clip', id: 'animation.walk' } }
  ])
  expect(project.requestLightningFindMultiple).toHaveBeenCalledWith({
    fileTypes: ['entity'],
    cacheKey: 'animationIdentifier',
    matches: [id],
    fetchAll: true
  })
  expect(await controllerLinks(project, 'server', id, 'other')).toEqual([
    {
      path: 'animationController.json',
      openerId: 'flow',
      focusPart: { kind: 'controller', id: 'controller.animation.other' }
    }
  ])
})
