import { describe, expect, it, vi } from 'vitest'
import { loadEntityState, restingTexturePath } from './entityStateSources'

const files: Record<string, unknown> = {
  'RP/entity/bee.json': {
    'minecraft:client_entity': {
      description: {
        animations: {
          root: 'controller.animation.bee.root',
          flying: 'animation.bee.flying',
          no_stinger: 'animation.bee.no_stinger'
        },
        scripts: { animate: ['root', { no_stinger: 'query.mark_variant == 1' }] },
        render_controllers: ['controller.render.bee.v2']
      }
    }
  },
  'RP/animations/bee.json': {
    animations: { 'animation.bee.flying': { bones: {} }, 'animation.bee.no_stinger': { bones: {} } }
  },
  'RP/animation_controllers/bee.json': {
    animation_controllers: {
      'controller.animation.bee.root': {
        initial_state: 'flying',
        states: { flying: { animations: ['flying'] } }
      }
    }
  },
  'RP/render_controllers/bee.json': {
    render_controllers: {
      'controller.render.bee.v2': { part_visibility: [{ stinger: 'query.has_stinger' }] }
    }
  }
}

const roots: Record<string, string> = {
  clientAnimation: 'animations',
  clientAnimationController: 'animation_controllers',
  renderController: 'render_controllers'
}

function query() {
  const readText = vi.fn(async (path: string) => {
    if (!(path in files)) throw new Error(`missing ${path}`)
    return JSON.stringify(files[path])
  })
  return {
    readText,
    parseJsonc: async (text: string) => JSON.parse(text),
    requestLightningFind: vi.fn(async (params: { fileType: string; matches: string[] }) =>
      Object.entries(files)
        .filter(([, value]) => {
          const entries = (value as Record<string, Record<string, unknown>>)[
            roots[params.fileType]!
          ]
          return !!entries && params.matches.some(id => id in entries)
        })
        .map(([path]) => path)
    )
  }
}

describe('loadEntityState', () => {
  it('loads what an entity can play and hides through the shared file lookups', async () => {
    const source = query()
    const state = await loadEntityState(source, 'RP/entity/bee.json')
    expect(Object.keys(state.clips).sort()).toEqual([
      'animation.bee.flying',
      'animation.bee.no_stinger'
    ])
    expect(state.hiddenBones(['body', 'stinger'])).toEqual(['stinger'])
    // Each file is read once per load.
    const reads = source.readText.mock.calls.map(([path]) => path)
    expect(reads.length).toBe(new Set(reads).size)
  })

  it('reads the files the caller resolved before looking anything up', async () => {
    const source = query()
    const state = await loadEntityState(source, 'RP/entity/bee.json', {
      animationPaths: ['RP/animations/bee.json'],
      animationControllerPaths: ['RP/animation_controllers/bee.json'],
      renderControllerPaths: ['RP/render_controllers/bee.json']
    })
    expect(Object.keys(state.clips).sort()).toEqual([
      'animation.bee.flying',
      'animation.bee.no_stinger'
    ])
    expect(state.hiddenBones(['body', 'stinger'])).toEqual(['stinger'])
    expect(source.requestLightningFind).not.toHaveBeenCalled()
  })

  it('stops reading controller paths after finding every reachable id', async () => {
    const source = query()
    const paths = Array.from({ length: 20 }, (_, i) => `RP/animation_controllers/${i}.json`)
    paths[1] = 'RP/animation_controllers/bee.json'
    const state = await loadEntityState(source, 'RP/entity/bee.json', {
      animationControllerPaths: paths
    })
    expect(state.definition?.controllers['controller.animation.bee.root']).toBeDefined()
    const reads = source.readText.mock.calls
      .map(([path]) => path)
      .filter(path => paths.includes(path))
    expect(reads).toEqual(paths.slice(0, 8))
  })

  it('examines each known controller file once along a chain', async () => {
    const source = query()
    const paths = Array.from({ length: 32 }, (_, i) => `RP/animation_controllers/${i}.json`)
    const name = (i: number) =>
      i ? `controller.animation.bee.${i}` : 'controller.animation.bee.root'
    let visits = 0
    const readText = async (path: string) => {
      const index = paths.indexOf(path)
      return index < 0 ? source.readText(path) : String(index)
    }
    const parseJsonc = async (text: string) => {
      const i = Number(text)
      if (!Number.isInteger(i)) return source.parseJsonc(text)
      const next = i + 1 < paths.length ? name(i + 1) : 'flying'
      return {
        get animation_controllers() {
          visits++
          return { [name(i)]: { states: { default: { animations: [next] } } } }
        }
      }
    }
    const state = await loadEntityState({ ...source, readText, parseJsonc }, 'RP/entity/bee.json', {
      animationControllerPaths: paths
    })
    expect(Object.keys(state.definition!.controllers)).toHaveLength(paths.length)
    expect(visits).toBe(paths.length)
  })

  it('shares one window of controller files between concurrent lookups', async () => {
    const source = query()
    const paths = Array.from({ length: 24 }, (_, i) => `RP/animation_controllers/${i}.json`)
    const readText = vi.fn(async (path: string) => {
      if (path === 'RP/entity/pair.json')
        return JSON.stringify({
          'minecraft:client_entity': {
            description: {
              animations: { near: 'controller.near', far: 'controller.far' },
              scripts: { animate: ['near', 'far'] }
            }
          }
        })
      const id = { 1: 'controller.near', 10: 'controller.far' }[paths.indexOf(path)]
      return JSON.stringify({ animation_controllers: id ? { [id]: { states: {} } } : {} })
    })
    const state = await loadEntityState({ ...source, readText }, 'RP/entity/pair.json', {
      animationControllerPaths: paths
    })
    expect(Object.keys(state.definition!.controllers).sort()).toEqual([
      'controller.far',
      'controller.near'
    ])
    const reads = readText.mock.calls.map(([path]) => path).filter(path => paths.includes(path))
    expect(reads).toEqual(paths.slice(0, 16))
    expect(source.requestLightningFind).not.toHaveBeenCalled()
  })

  it('reads known files in windows, prefers earlier ones and stops once all ids are found', async () => {
    const source = query()
    const clip = 'animation.bee.flying'
    const paths = Array.from({ length: 20 }, (_, index) => `RP/animations/${index}.json`)
    const reads: string[] = []
    const readText = async (path: string) => {
      const index = paths.indexOf(path)
      if (index < 0) return source.readText(path)
      reads.push(path)
      // The earlier file answers last.
      await new Promise(resolve => setTimeout(resolve, 10 - index))
      const animations: Record<string, unknown> = {}
      if (index >= 2) animations[clip] = { animation_length: index }
      if (index === 3) animations['animation.bee.no_stinger'] = {}
      return JSON.stringify({ animations })
    }
    const state = await loadEntityState({ ...source, readText }, 'RP/entity/bee.json', {
      animationPaths: paths
    })
    expect(state.clips[clip]).toEqual({ animation_length: 2 })
    expect(reads).toEqual(paths.slice(0, 8))
  })

  it('looks up only what the resolved files leave out', async () => {
    const source = query()
    const state = await loadEntityState(source, 'RP/entity/bee.json', {
      animationPaths: ['RP/animations/bee.json']
    })
    expect(Object.keys(state.clips).sort()).toEqual([
      'animation.bee.flying',
      'animation.bee.no_stinger'
    ])
    expect(
      source.requestLightningFind.mock.calls.map(([params]) => params.fileType).sort()
    ).toEqual(['clientAnimationController', 'renderController'])
  })

  it('rests in the bind pose when the definition cannot be read', async () => {
    const state = await loadEntityState(query(), 'RP/entity/missing.json')
    expect(state.clips).toEqual({})
    expect(state.hiddenBones(['body'])).toEqual([])
  })
})

describe('restingTexturePath', () => {
  it('finds the picked texture in a pack folder and at the project root', () => {
    const reference = 'textures/entity/villager2/villager'
    expect(restingTexturePath(['RP/textures/mask.png', `RP/${reference}.png`], reference)).toBe(
      `RP/${reference}.png`
    )
    // A resource pack at the project root: no folder before `textures/`.
    expect(restingTexturePath(['textures/mask.png', `${reference}.tga`], reference)).toBe(
      `${reference}.tga`
    )
    expect(restingTexturePath([`x${reference}.png`], reference)).toBeUndefined()
    expect(restingTexturePath([`${reference}.png`], null)).toBeUndefined()
  })
})
