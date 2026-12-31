import { describe, expect, it, vi } from 'vitest'
import type { FeatureVisual, VanillaVersion } from '@salplabs/ide-runtime/protocol'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import {
  ENTRY_LIMIT,
  createFeatureThumbnails,
  vanillaThumbnailKey,
  type StoredThumbnail,
  type ThumbnailDrawers,
  type ThumbnailContext,
  type ThumbnailStore
} from './featureThumbnails'

const release = (revision: string): VanillaVersion => ({
  edition: 'stable',
  version: '1.21.0',
  revision: revision.repeat(40)
})
const image = (tag: number) =>
  ({ width: 1, height: 1, data: new Uint8ClampedArray([tag, 0, 0, 255]) }) as ImageData

/** A sprite base whose texture the project may override, over a fake layered index. */
function setup(drawers: ThumbnailDrawers = {}) {
  const state = {
    release: release('a'),
    revision: 1,
    override: false,
    files: {} as Record<string, number>,
    failVisual: false,
    /** Holds visual queries until opened. */
    gate: null as Promise<void> | null,
    /** Holds decoding (after the files were read) until opened. */
    decodeGate: null as Promise<void> | null,
    /** Where identifier lookups find a render controller. */
    controller: null as string | null,
    model: false
  }
  const vanillaTexture = () =>
    vanillaResourcePath(state.release, 'resource_pack/textures/items/apple.png')
  const visual = vi.fn(async (_path: string): Promise<FeatureVisual> => {
    await state.gate
    if (state.failVisual) throw new Error('index unavailable')
    if (state.model)
      return {
        type: 'model',
        owner: {
          path: vanillaResourcePath(state.release, 'resource_pack/entity/pig.entity.json'),
          kind: 'clientEntity',
          geometries: [],
          texturePaths: [],
          animationIdentifiers: [],
          animationPaths: [],
          unresolvedAnimationIdentifiers: [],
          animationControllerPaths: [],
          renderControllerIdentifiers: [],
          renderControllerPaths: [],
          unresolvedRenderControllerIdentifiers: []
        }
      }
    return {
      type: 'sprite',
      texturePath: state.override ? 'RP/textures/items/apple.png' : vanillaTexture()
    }
  })
  const context: ThumbnailContext = {
    requestFeatureVisual: visual,
    readBytes: async path => {
      const value = state.files[path] ?? (path.startsWith('__vanilla__/') ? 9 : undefined)
      if (value === undefined) throw Object.assign(new Error('missing'), { code: 'not-found' })
      return new Uint8Array([value])
    },
    readText: async path => (path in state.files ? String(state.files[path]) : '{}'),
    parseJsonc: async text => JSON.parse(text),
    requestLightningFind: async () => (state.controller ? [state.controller] : []),
    revision: () => state.revision
  }
  const stored = new Map<string, StoredThumbnail>()
  const store: ThumbnailStore = {
    read: vi.fn(async key => stored.get(key) ?? null),
    write: vi.fn(async (key, value) => void stored.set(key, value))
  }
  const decode = vi.fn(async (_path: string, bytes: Uint8Array) => {
    await state.decodeGate
    return image(bytes[0]!)
  })
  const thumbnails = createFeatureThumbnails({
    context: () => context,
    release: async () => state.release,
    drawers,
    decode,
    encodePng: async value => new Uint8Array([value.data[0]!]),
    store
  })
  const ref = { source: 'vanilla' as const, path: 'behavior_pack/items/apple.json' }
  return { state, visual, store, stored, decode, thumbnails, ref, context }
}

describe('featureThumbnails', () => {
  it('draws vanilla-only visuals once per release and renderer, stored by content', async () => {
    const { state, thumbnails, ref, store, stored, decode } = setup()
    expect(await thumbnails.thumbnail(ref)).toEqual({ png: new Uint8Array([9]), pixelated: true })
    expect(stored.size).toBe(1)
    const [key] = stored.keys()
    expect(key).toBe(
      await vanillaThumbnailKey(
        {
          type: 'sprite',
          texturePath: vanillaResourcePath(state.release, 'resource_pack/textures/items/apple.png')
        },
        state.release
      )
    )
    // A new index revision resolves again and hits the store, without drawing.
    state.revision++
    await thumbnails.thumbnail(ref)
    expect(decode).toHaveBeenCalledTimes(1)
    expect(store.read).toHaveBeenCalledTimes(2)

    // A release switch is a new path and a new key.
    state.release = release('b')
    state.revision++
    await thumbnails.thumbnail(ref)
    expect(stored.size).toBe(2)
  })

  it('follows a project override as it appears and disappears', async () => {
    const { state, thumbnails, ref, stored } = setup()
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([9]))
    // The project adds its own apple texture: the index answers it.
    state.override = true
    state.files['RP/textures/items/apple.png'] = 3
    state.revision++
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([3]))
    // Project images are never stored with vanilla's.
    expect(stored.size).toBe(1)
    // Editing the texture drops the thumbnail that read it.
    state.files['RP/textures/items/apple.png'] = 4
    thumbnails.invalidate(['RP/textures/items/apple.png'])
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([4]))
    // The override is removed: vanilla's texture shows again.
    state.override = false
    state.revision++
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([9]))
  })

  it('does not keep failures', async () => {
    const { state, thumbnails, ref, visual } = setup()
    state.failVisual = true
    expect(await thumbnails.thumbnail(ref)).toBeNull()
    state.failVisual = false
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([9]))
    expect(visual).toHaveBeenCalledTimes(2)
  })

  it("shares a render without binding it to the first caller's signal", async () => {
    const { state, thumbnails, ref, visual } = setup()
    let open!: () => void
    state.gate = new Promise(resolve => (open = resolve))
    const first = new AbortController()
    const firstWait = thumbnails.thumbnail(ref, first.signal)
    const second = thumbnails.thumbnail(ref)
    await vi.waitFor(() => expect(visual).toHaveBeenCalledTimes(1))
    first.abort()
    await expect(firstWait).rejects.toBeDefined()
    open()
    expect((await second)?.png).toEqual(new Uint8Array([9]))
    expect(visual).toHaveBeenCalledTimes(1)
  })

  it('stops a render once every caller left, and renders again when asked', async () => {
    const { state, thumbnails, ref, visual, decode } = setup()
    let open!: () => void
    state.gate = new Promise(resolve => (open = resolve))
    const controller = new AbortController()
    const waiting = thumbnails.thumbnail(ref, controller.signal)
    await vi.waitFor(() => expect(visual).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(waiting).rejects.toBeDefined()
    open()
    // The abandoned render is not reused: the next request renders anew.
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([9]))
    expect(visual).toHaveBeenCalledTimes(2)
    // Only the request that still wanted it decoded.
    expect(decode).toHaveBeenCalledTimes(1)
  })

  it('keys what a drawing found by identifier, not only what the visual names', async () => {
    // A model drawer that finds its render controller by identifier, as entity state does.
    const draws = vi.fn()
    const drawers: ThumbnailDrawers = {
      async model({ context }) {
        const [controller] = await context.requestLightningFind({
          fileType: 'renderController',
          cacheKey: 'identifier',
          matches: ['controller.render.pig']
        })
        const text = controller ? await context.readText(controller) : '0'
        draws(controller)
        return image(Number(text) || 1)
      }
    }
    const { state, thumbnails, ref, stored } = setup(drawers)
    state.model = true
    state.controller = vanillaResourcePath(
      state.release,
      'resource_pack/render_controllers/pig.json'
    )
    state.files[state.controller] = 5
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([5]))
    expect(stored.size).toBe(1)
    expect([...stored.values()][0]!.finds).toHaveLength(1)
    // The project redeclares the controller in its own file.
    state.controller = 'RP/render_controllers/my_pig.json'
    state.files[state.controller] = 7
    state.revision++
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([7]))
    expect(draws).toHaveBeenCalledTimes(2)
    // That drawing read a project file: not stored for every project, and
    // editing the controller draws again.
    expect([...stored.values()].every(value => value.png[0] === 5)).toBe(true)
    state.files[state.controller] = 8
    thumbnails.invalidate(['RP/render_controllers/my_pig.json'])
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([8]))
  })

  it('draws again when a file it read changes while it is still drawing', async () => {
    const { state, thumbnails, ref, decode } = setup()
    state.override = true
    state.files['RP/textures/items/apple.png'] = 3
    let open!: () => void
    state.decodeGate = new Promise(resolve => (open = resolve))
    const pending = thumbnails.thumbnail(ref)
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(1))
    state.files['RP/textures/items/apple.png'] = 4
    thumbnails.invalidate(['RP/textures/items/apple.png'])
    state.decodeGate = null
    open()
    expect((await pending)?.png).toEqual(new Uint8Array([4]))
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([4]))
  })

  it('checks the texture files a stored drawing looked up before reusing it', async () => {
    // A block drawer that resolves its texture reference through the index.
    const drawers: ThumbnailDrawers = {
      async block({ context }) {
        const [file] = (await context.requestTextureFiles?.(['textures/blocks/stone'])) ?? []
        return new Uint8Array([file ? (await context.readBytes(file))[0]! : 0])
      }
    }
    const { state, thumbnails, ref, stored, context } = setup(drawers)
    let override = false
    const vanillaStone = () =>
      vanillaResourcePath(state.release, 'resource_pack/textures/blocks/stone.png')
    context.requestFeatureVisual = async () => ({
      type: 'block',
      identifier: 'minecraft:stone',
      path: vanillaResourcePath(state.release, 'behavior_pack/blocks/stone.json')
    })
    context.requestTextureFiles = async references =>
      references.map(() => (override ? 'RP/textures/blocks/stone.png' : vanillaStone()))
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([9]))
    expect([...stored.values()][0]!.textures).toEqual([
      { references: ['textures/blocks/stone'], paths: [vanillaStone()] }
    ])
    // The project overrides the texture: the stored icon no longer holds.
    override = true
    state.files['RP/textures/blocks/stone.png'] = 6
    state.revision++
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([6]))
    expect(stored.size).toBe(1)
    // Editing the project texture draws again: the lookup's file was read.
    state.files['RP/textures/blocks/stone.png'] = 7
    thumbnails.invalidate(['RP/textures/blocks/stone.png'])
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([7]))
  })

  it('draws a project feature again for another release', async () => {
    const { state, thumbnails, visual } = setup()
    const project = { source: 'project' as const, path: 'BP/items/apple.json' }
    await thumbnails.thumbnail(project)
    await thumbnails.thumbnail(project)
    expect(visual).toHaveBeenCalledTimes(1)
    // Same index revision, but its vanilla texture now comes from another release.
    state.release = release('b')
    await thumbnails.thumbnail(project)
    expect(visual).toHaveBeenCalledTimes(2)
  })

  it('does not hand a drawing of an older revision to a newer request', async () => {
    const { state, thumbnails, ref, visual } = setup()
    let open!: () => void
    state.gate = new Promise(resolve => (open = resolve))
    const old = thumbnails.thumbnail(ref)
    await vi.waitFor(() => expect(visual).toHaveBeenCalledTimes(1))
    state.revision++
    const current = thumbnails.thumbnail(ref)
    open()
    await Promise.all([old, current])
    expect(visual).toHaveBeenCalledTimes(2)
  })

  it('stops a drawing a newer revision replaced and hands its waiters the new one', async () => {
    const { state, thumbnails, ref, visual, decode } = setup()
    let open!: () => void
    state.gate = new Promise(resolve => (open = resolve))
    const old = thumbnails.thumbnail(ref)
    await vi.waitFor(() => expect(visual).toHaveBeenCalledTimes(1))
    // The project overrides the texture in the next revision.
    state.revision++
    state.override = true
    state.files['RP/textures/items/apple.png'] = 4
    const current = thumbnails.thumbnail(ref)
    open()
    expect((await old)?.png).toEqual(new Uint8Array([4]))
    expect((await current)?.png).toEqual(new Uint8Array([4]))
    expect(decode).toHaveBeenCalledTimes(1)
  })

  it('keeps the most recently asked for thumbnails, at most a bounded number', async () => {
    const { thumbnails, visual } = setup()
    const project = (index: number) => ({
      source: 'project' as const,
      path: `BP/items/${index}.json`
    })
    await thumbnails.thumbnail(project(0))
    for (let index = 1; index < ENTRY_LIMIT; index++) await thumbnails.thumbnail(project(index))
    // Asked for again: the most recent, so another one goes first.
    await thumbnails.thumbnail(project(0))
    await thumbnails.thumbnail(project(ENTRY_LIMIT))
    expect(visual).toHaveBeenCalledTimes(ENTRY_LIMIT + 1)
    await thumbnails.thumbnail(project(0))
    expect(visual).toHaveBeenCalledTimes(ENTRY_LIMIT + 1)
    // The least recently asked for was evicted.
    await thumbnails.thumbnail(project(1))
    expect(visual).toHaveBeenCalledTimes(ENTRY_LIMIT + 2)
  })

  it('redirects waiters when a stored texture lookup finishes after replacement', async () => {
    const { state, thumbnails, context, ref } = setup({
      async block({ context }) {
        await context.requestTextureFiles!(['textures/blocks/stone'])
        return new Uint8Array([9])
      }
    })
    const stone = vanillaResourcePath(state.release, 'resource_pack/textures/blocks/stone.png')
    const query = vi.fn(async () => [stone])
    context.requestTextureFiles = query
    context.requestFeatureVisual = async () => ({
      type: 'block',
      identifier: 'minecraft:stone',
      path: vanillaResourcePath(state.release, 'behavior_pack/blocks/stone.json')
    })
    await thumbnails.thumbnail(ref)
    state.revision++
    const lookup = Promise.withResolvers<string[]>()
    query.mockReturnValueOnce(lookup.promise)
    const old = thumbnails.thumbnail(ref)
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2))
    state.revision++
    context.requestFeatureVisual = async () => ({ type: 'sprite', texturePath: 'RP/new.png' })
    state.files['RP/new.png'] = 4
    const replacement = await thumbnails.thumbnail(ref)
    lookup.resolve([stone])
    expect(replacement?.png).toEqual(new Uint8Array([4]))
    expect(await old).toEqual(replacement)
  })

  it('retries a sprite read after a transient error in the same revision', async () => {
    const { state, thumbnails, context, ref } = setup()
    state.override = true
    state.files['RP/textures/items/apple.png'] = 4
    vi.spyOn(context, 'readBytes').mockRejectedValueOnce(new Error('I/O interrupted'))
    expect(await thumbnails.thumbnail(ref)).toBeNull()
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([4]))
  })

  it('does not persist a block icon when a texture lookup failed', async () => {
    const { state, thumbnails, context, ref, stored } = setup({
      async block({ context }) {
        // A block can render even when recording its texture sources failed.
        await context.requestTextureFiles!(['textures/blocks/stone']).catch(() => [])
        return new Uint8Array([state.override ? 4 : 9])
      }
    })
    context.requestFeatureVisual = async () => ({
      type: 'block',
      identifier: 'minecraft:stone',
      path: vanillaResourcePath(state.release, 'behavior_pack/blocks/stone.json')
    })
    context.requestTextureFiles = vi
      .fn(async () => ['RP/stone.png'])
      .mockRejectedValueOnce(new Error('index unavailable'))
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([9]))
    state.override = true
    state.revision++
    expect((await thumbnails.thumbnail(ref))?.png).toEqual(new Uint8Array([4]))
    expect(stored.size).toBe(0)
  })

  it('keeps a valid stored redraw after a project sprite read failed', async () => {
    const { state, context, ref, thumbnails, visual, store } = setup()
    const original = await thumbnails.thumbnail(ref)
    state.revision++
    state.override = true
    vi.spyOn(context, 'readBytes').mockImplementationOnce(async path => {
      state.override = false
      thumbnails.invalidate([path])
      throw new Error('override removed')
    })
    expect(await thumbnails.thumbnail(ref)).toEqual(original)
    expect(await thumbnails.thumbnail(ref)).toEqual(original)
    expect(visual).toHaveBeenCalledTimes(3)
    expect(store.read).toHaveBeenCalledTimes(2)
  })
})
