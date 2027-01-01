import { flushPromises } from '../../../test/owner'
import {
  createMemo as createDerived,
  createSignal as createCell,
  createSignal as createShallowCell
} from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/shared/owner'
import { whenSettled as settledTick } from '~/shared/settled'
import { describe, expect, it, vi } from 'vitest'
import type { AnimationDocument } from '@salplabs/editor-model'
import { captureOwnedOperation, WorkspaceController } from '@salplabs/ide-core/workspace'
import type { AnimationSoundPlayer } from './animationSounds'
import { createEntityEffectSet, type EntityEffectSet } from './entityEffectSet'
import { useModelAnimationBinding } from './runtime/animation/useModelAnimationBinding'
import type { ModelAnimationBindingOptions } from './modelAnimationBindingTypes'

// The animation files of the model come from the props, not from the index.
vi.mock('./previewAssets', async original => ({
  ...(await original<typeof import('./previewAssets')>()),
  resolvePreviewAssetsFromCache: async () => null
}))

const empty: AnimationDocument = {
  formatVersion: '1.8.0',
  extras: {},
  animations: { walk: { bones: {}, animation_length: 1 } }
}
const withSound = (effect: string): AnimationDocument => ({
  ...empty,
  animations: { walk: { ...empty.animations.walk!, extras: { sound_effects: { 0: { effect } } } } }
})

function setup() {
  const scope = createOwnerScope()
  const [animationDocument, setAnimationDocument] = createShallowCell(empty)
  const viewer = {
    loadAnimations: vi.fn(),
    upsertAnimation: vi.fn(),
    removeAnimation: vi.fn(() => true),
    stopAnimation: vi.fn(),
    setEffectLayer: vi.fn((_layer: string, _parts: { player?: unknown }) => true),
    listAnimationIds: () => ['walk']
  }
  const context = {
    readText: vi.fn(async (path: string) =>
      path.endsWith('sound_definitions.json')
        ? JSON.stringify({
            sound_definitions: {
              'hero.step': { sounds: ['sounds/step'] },
              'hero.land': { sounds: ['sounds/land'] }
            }
          })
        : JSON.stringify({
            'minecraft:client_entity': {
              description: { sound_effects: { step: 'hero.step', land: 'hero.land' } }
            }
          })
    ),
    readBytes: vi.fn(async () => new Uint8Array([1])),
    parseJsonc: async (text: string) => JSON.parse(text),
    requestLightningCacheData: async () => [],
    requestModelAssets: async () => ({ seedIdentifiers: [], owners: [] }),
    requestLightningFindMultiple: vi.fn(async () => []),
    requestLightningFind: vi.fn(async ({ fileType }: { fileType: string }) =>
      fileType === 'clientEntity' ? ['RP/entity/hero.json'] : []
    ),
    listFiles: async () => ['RP/sounds/step.ogg', 'RP/sounds/land.ogg']
  }
  // The preview panel's effect set, recreated once its project retires.
  let effects: EntityEffectSet | null = null
  const getEffects = () =>
    effects?.isCurrent() ? effects : (effects = createEntityEffectSet(context as never))
  const [sidePanel, setSidePanel] = createCell<'animate' | 'none' | 'texture'>('animate')
  const [tool, writeTool] =
    createCell<import('./runtime/modelViewSettings').ModelEditTool>('select')
  const [selectedBoneName, setSelectedBoneName] = createCell<string | null>(null)
  const [connectedAnimationPaths, setConnectedAnimationPaths] = createCell<string[]>([])
  const [activeAnimationPath, setActiveAnimationPath] = createCell<string | null>(null)
  const [selectedAnimation, setSelectedAnimation] = createCell<string | null>('walk')
  const [animateStatus, setAnimateStatus] = createCell<string | null>(null)
  const options = {
    props: { path: 'RP/entity/hero.json', context },
    initialTime: 0,
    modelResource: createShallowCell(null)[0],
    document: () => null,
    loading: () => false,
    sidePanel,
    openMotion: () => setSidePanel('animate'),
    tool,
    writeTool,
    bones: createDerived(() => []),
    selectedBoneName,
    currentElementLocked: () => false,
    selectBoneByName: vi.fn(),
    activeGeometry: createDerived(() => null),
    connectedAnimationPaths,
    setConnectedAnimationPaths,
    animationDocument,
    setAnimationDocument,
    activeAnimationPath,
    setActiveAnimationPath,
    selectedAnimation,
    setSelectedAnimation,
    animateStatus,
    setAnimateStatus,
    persistModelEditLayout: vi.fn(),
    emitState: vi.fn(),
    getPreviewPanel: () => ({ getViewer: () => viewer, getEffects }),
    isElementLocked: () => false,
    selectKeyBone: setSelectedBoneName,
    selectPosedBone: setSelectedBoneName,
    selectedBoneNameNow: selectedBoneName,
    applyAnimationEdit: (document: AnimationDocument) => {
      setAnimationDocument(document)
    },
    bindAnimationSource: vi.fn(async (next, _path, _source, replaced = animationDocument()) => {
      if (animationDocument() !== replaced) return false
      setAnimationDocument(next)
      return true
    }),
    readAnimationSource: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn()
  } as ModelAnimationBindingOptions
  const binding = scope.run(() => useModelAnimationBinding(options))!
  return {
    binding,
    context,
    viewer,
    sidePanel,
    setSidePanel,
    options,
    getEffects,
    dispose: () => {
      binding.invalidateRequests()
      binding.transport.stopAnimateTransport()
      scope.dispose()
      effects?.dispose()
    }
  }
}

describe('Animate audio binding', () => {
  it('reads the selected duration before clamping the playhead on reload', async () => {
    const { binding, options, viewer, dispose } = setup()
    try {
      options.setAnimationDocument({
        ...empty,
        animations: { ...empty.animations, jump: { bones: {}, animation_length: 5 } }
      })
      options.setSelectedAnimation('jump')
      binding.clock.setAnimateTime(4)
      await settledTick()
      let selected: string | null = null
      Object.assign(viewer, {
        listAnimationIds: () => ['walk', 'jump'],
        selectAnimation: (id: string) => {
          selected = id
        },
        getAnimationState: () => ({ length: selected === 'jump' ? 5 : 1 })
      })
      await binding.reloadViewer()
      await settledTick()
      expect(binding.clock.duration()).toBe(5)
      expect(binding.clock.animateTime()).toBe(4)
    } finally {
      dispose()
    }
  })

  it.each(['particle_effects', 'sound_effects'])(
    'keeps the paused stack when removing %s',
    async track => {
      const { binding, options, viewer, getEffects, dispose } = setup()
      try {
        options.setAnimationDocument({
          ...empty,
          animations: {
            ...empty.animations,
            jump: { bones: {}, extras: { [track]: { 0: { effect: 'step' } } } }
          }
        })
        options.setSelectedAnimation('jump')
        binding.transport.includeClip('walk')
        binding.transport.includeClip('jump')
        await settledTick()
        binding.transport.pauseAnimation('walk')
        binding.transport.pauseAnimation('jump')
        await settledTick()
        const requireEffects = vi.spyOn(getEffects(), 'require')
        binding.replaceClip('jump', { bones: {} })
        await vi.waitFor(() =>
          expect(requireEffects).toHaveBeenCalledWith('document', { particles: [], sounds: [] })
        )
        expect(viewer.loadAnimations).not.toHaveBeenCalled()
        expect(viewer.stopAnimation).not.toHaveBeenCalled()
        expect(viewer.upsertAnimation).toHaveBeenCalledExactlyOnceWith('jump', expect.anything())
      } finally {
        dispose()
      }
    }
  )

  it('requests new particle aliases after a live clip edit', async () => {
    const state = setup()
    try {
      const requireEffects = vi.spyOn(state.getEffects(), 'require')
      state.binding.applyDocument({
        ...empty,
        animations: { walk: { bones: {}, extras: { particle_effects: { 0: { effect: 'dust' } } } } }
      })
      await vi.waitFor(() =>
        expect(requireEffects).toHaveBeenCalledWith('document', { particles: ['dust'], sounds: [] })
      )
    } finally {
      state.dispose()
    }
  })

  it('resolves only the added alias when live event edits change it, through one player', async () => {
    const state = setup()
    try {
      state.binding.applyDocument(withSound('step'))
      await vi.waitFor(() => expect(state.viewer.setEffectLayer).toHaveBeenCalledTimes(1))
      expect(state.context.requestLightningFind).toHaveBeenCalledWith(
        expect.objectContaining({ fileType: 'soundDefinition', matches: ['hero.step'] })
      )
      state.context.requestLightningFind.mockClear()
      state.binding.applyDocument(withSound('land'))
      await vi.waitFor(() =>
        expect(state.context.requestLightningFind).toHaveBeenCalledWith(
          expect.objectContaining({ fileType: 'soundDefinition', matches: ['hero.land'] })
        )
      )
      expect(state.context.requestLightningFind).not.toHaveBeenCalledWith(
        expect.objectContaining({ fileType: 'soundDefinition', matches: ['hero.step'] })
      )
      // The player installed first reads the samples the set resolves later.
      expect(state.viewer.setEffectLayer).toHaveBeenCalledOnce()
    } finally {
      state.dispose()
    }
  })

  it('keeps explicit owner aliases separate from other indexed owners of the same animation', async () => {
    const state = setup()
    state.context.requestLightningFind.mockImplementation(async ({ fileType }) =>
      fileType === 'clientEntity'
        ? ['RP/entity/hero.json', 'Other/entity/shared.json']
        : fileType === 'soundDefinition'
          ? ['Other/sounds/sound_definitions.json']
          : []
    )
    state.context.readText.mockImplementation(async path =>
      JSON.stringify(
        path === 'RP/entity/hero.json'
          ? { 'minecraft:client_entity': { description: { sound_effects: {} } } }
          : path === 'Other/entity/shared.json'
            ? {
                'minecraft:client_entity': {
                  description: { sound_effects: { step: 'other.step' } }
                }
              }
            : { sound_definitions: { 'other.step': { sounds: ['sounds/step'] } } }
      )
    )
    state.context.listFiles = async () => ['Other/sounds/step.ogg']
    try {
      state.binding.applyDocument(withSound('step'))
      await vi.waitFor(() => expect(state.viewer.setEffectLayer).toHaveBeenCalledOnce())
      expect(state.getEffects()!.missing()).toEqual([{ kind: 'sound', name: 'step' }])
      expect(state.context.readText).not.toHaveBeenCalledWith('Other/sounds/sound_definitions.json')
    } finally {
      state.dispose()
    }
  })

  it('keeps its sound player across reloads, with the Animate panel open or closed', async () => {
    const state = setup()
    try {
      state.binding.applyDocument(withSound('step'))
      await vi.waitFor(() => expect(state.viewer.setEffectLayer).toHaveBeenCalledOnce())
      state.setSidePanel('none')
      await settledTick()
      state.viewer.setEffectLayer.mockClear()
      await state.binding.reloadViewer({ play: true })
      expect(state.viewer.setEffectLayer).not.toHaveBeenCalled()
    } finally {
      state.dispose()
    }
  })

  it('reports a sound as missing until an owner edit makes the alias resolve', async () => {
    const state = setup()
    let notify: ((change: { path: string; kind: 'unknown'; revision: number }) => void) | undefined
    Object.assign(state.context, {
      subscribeAssetChanges: (listener: typeof notify) => {
        notify = listener
        return () => {}
      }
    })
    try {
      state.binding.applyDocument(withSound('jump'))
      await vi.waitFor(() =>
        expect(state.getEffects()?.missing()).toEqual([{ kind: 'sound', name: 'jump' }])
      )
      state.context.readText.mockImplementation(async (path: string) =>
        path.endsWith('sound_definitions.json')
          ? JSON.stringify({ sound_definitions: { 'hero.step': { sounds: ['sounds/step'] } } })
          : JSON.stringify({
              'minecraft:client_entity': { description: { sound_effects: { jump: 'hero.step' } } }
            })
      )
      notify!({ path: 'RP/entity/hero.json', kind: 'unknown', revision: 2 })
      await vi.waitFor(() => expect(state.getEffects()!.missing()).toEqual([]))
    } finally {
      state.dispose()
    }
  })

  it('does not install delayed audio after context invalidation', async () => {
    const state = setup()
    let finish!: (value: string) => void
    state.context.readText.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    try {
      state.binding.applyDocument(withSound('step'))
      await vi.waitFor(() => expect(state.context.readText).toHaveBeenCalled())
      state.binding.invalidateRequests()
      finish('{}')
      await flushPromises()
      expect(state.viewer.setEffectLayer).not.toHaveBeenCalled()
    } finally {
      state.dispose()
    }
  })
})

function activation() {
  return new WorkspaceController({
    resources: () => [],
    getDocument: () => undefined,
    retainDocument() {
      throw new Error('unused')
    },
    readText: async () => ''
  })
}

it('retires an uncancellable animation lookup with its project without publishing an error or late player', async () => {
  const state = setup(),
    owner = activation()
  Object.assign(state.context, {
    captureOperation: (ownsRequest: () => boolean) => owner.captureOperation(ownsRequest)
  })
  let finish!: (paths: string[]) => void
  state.context.requestLightningFind.mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  let completed = false
  const reload = state.binding.reloadViewer().then(() => {
    completed = true
  })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  owner.end()
  await vi.waitFor(() => expect(completed).toBe(true))
  expect(state.binding.clips.animateStatus).toBeNull()
  finish(['RP/entity/hero.json'])
  await reload
  await flushPromises()
  expect(state.viewer.setEffectLayer).not.toHaveBeenCalled()
  state.dispose()
  owner.close()
})

it('reports a genuine current viewer failure instead of treating it as retirement', async () => {
  const state = setup()
  state.viewer.loadAnimations.mockImplementationOnce(() => {
    throw new Error('Animator allocation failed')
  })
  await state.binding.reloadViewer()
  await settledTick()
  expect(state.binding.clips.animateStatus).toBe('Animator allocation failed')
  state.dispose()
})

it('readiness follows the native viewer graph and retirement releases only that pane sound subscription', async () => {
  const first = setup(),
    second = setup(),
    owner = activation()
  const releaseFirst = vi.fn(),
    releaseSecond = vi.fn()
  Object.assign(first.context, {
    captureOperation: (ownsRequest: () => boolean) => owner.captureOperation(ownsRequest),
    subscribeAssetChanges: () => releaseFirst
  })
  Object.assign(second.context, {
    captureOperation: (ownsRequest: () => boolean) => owner.captureOperation(ownsRequest),
    subscribeAssetChanges: () => releaseSecond
  })
  const [viewer, setViewer] = createCell<typeof first.viewer | null>(null)
  first.options.getPreviewPanel = () => ({ getViewer: viewer, getEffects: first.getEffects })
  const reload = first.binding.reloadViewer()
  await settledTick()
  expect(first.context.requestLightningFind).not.toHaveBeenCalled()
  setViewer(first.viewer)
  await reload
  await second.binding.reloadViewer()
  expect(first.viewer.setEffectLayer).toHaveBeenCalledOnce()
  expect(second.viewer.setEffectLayer).toHaveBeenCalledOnce()
  first.dispose()
  expect(releaseFirst).toHaveBeenCalledOnce()
  expect(releaseSecond).not.toHaveBeenCalled()
  second.dispose()
  expect(releaseSecond).toHaveBeenCalledOnce()
  owner.close()
})

it('stops active sound voices after an unsubscribe failure while a sibling pane keeps playing', async () => {
  const voices: AudioStub[] = []
  class AudioStub {
    src = ''
    volume = 1
    playbackRate = 1
    preservesPitch = true
    onended = null
    onerror = null
    play = vi.fn(async () => undefined)
    pause = vi.fn()
    load = vi.fn()
    removeAttribute = vi.fn()
    constructor() {
      voices.push(this)
    }
  }
  vi.stubGlobal('Audio', AudioStub)
  const createUrl = vi
    .spyOn(URL, 'createObjectURL')
    .mockImplementation(() => `blob:voice-${voices.length}`)
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const first = setup(),
    second = setup()
  const cleanupError = new Error('Asset unsubscribe failed')
  const onCleanupError = vi.fn()
  const firstRetirement = new AbortController(),
    secondRetirement = new AbortController()
  const releaseFirst = vi.fn(() => {
      throw cleanupError
    }),
    releaseSecond = vi.fn()
  for (const [state, release, retirement] of [
    [first, releaseFirst, firstRetirement],
    [second, releaseSecond, secondRetirement]
  ] as const) {
    Object.assign(state.context, {
      captureOperation: (isCurrent: () => boolean) =>
        captureOwnedOperation({
          isCurrent,
          signal: retirement.signal,
          onCleanupError
        }),
      subscribeAssetChanges: () => release
    })
  }
  try {
    first.binding.applyDocument(withSound('step'))
    second.binding.applyDocument(withSound('step'))
    await vi.waitFor(() => {
      expect(first.viewer.setEffectLayer).toHaveBeenCalledOnce()
      expect(second.viewer.setEffectLayer).toHaveBeenCalledOnce()
    })
    const firstPlayer = first.viewer.setEffectLayer.mock.calls[0]![1].player as AnimationSoundPlayer
    const secondPlayer = second.viewer.setEffectLayer.mock.calls[0]![1]
      .player as AnimationSoundPlayer
    firstPlayer.play('step', {})
    secondPlayer.play('step', {})
    await vi.waitFor(() => expect(voices).toHaveLength(2))
    expect(voices[0]!.play).toHaveBeenCalledOnce()
    expect(voices[1]!.play).toHaveBeenCalledOnce()
    firstRetirement.abort()
    first.dispose()
    expect(onCleanupError).toHaveBeenCalledExactlyOnceWith(cleanupError)
    expect(releaseFirst).toHaveBeenCalledOnce()
    expect(voices[0]!.pause).toHaveBeenCalledOnce()
    expect(voices[0]!.removeAttribute).toHaveBeenCalledExactlyOnceWith('src')
    expect(voices[0]!.load).toHaveBeenCalledOnce()
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:voice-0')
    expect(releaseSecond).not.toHaveBeenCalled()
    expect(voices[1]!.pause).not.toHaveBeenCalled()
    firstPlayer.dispose()
    firstPlayer.play('step', {})
    await flushPromises()
    expect(first.context.readBytes).toHaveBeenCalledOnce()
    expect(releaseFirst).toHaveBeenCalledOnce()
    expect(voices[0]!.pause).toHaveBeenCalledOnce()
    second.dispose()
    expect(releaseSecond).toHaveBeenCalledOnce()
    expect(voices[1]!.pause).toHaveBeenCalledOnce()
    expect(revokeUrl).toHaveBeenCalledTimes(2)
    expect(revokeUrl).toHaveBeenLastCalledWith('blob:voice-1')
  } finally {
    first.dispose()
    second.dispose()
    vi.unstubAllGlobals()
    createUrl.mockRestore()
    revokeUrl.mockRestore()
  }
})

it.each([
  ['', '{"animations":{"walk":{}}}'],
  [' and its JSON is broken', '{"animations":{']
])('keeps an edit that is made while the timeline reads the file again%s', async (_, text) => {
  const state = setup()
  const { options, context, setSidePanel } = state
  const path = 'RP/animations/hero.animation.json'
  let finishReading!: () => void
  const reading = new Promise<void>(resolve => (finishReading = resolve))
  try {
    options.props.animationPath = path
    options.setActiveAnimationPath(path)
    vi.mocked(options.readAnimationSource).mockResolvedValue(text)
    context.readText.mockResolvedValue('')
    const parseJsonc = vi.fn(async (text: string) => {
      await reading
      return JSON.parse(text)
    })
    context.parseJsonc = parseJsonc
    setSidePanel('none')
    await settledTick()
    setSidePanel('animate')
    await vi.waitFor(() => expect(options.readAnimationSource).toHaveBeenCalled())
    const edited = withSound('step')
    options.applyAnimationEdit(edited)
    await settledTick()
    finishReading()
    await vi.waitFor(() => expect(parseJsonc.mock.settledResults[0]?.type).not.toBe('incomplete'))
    await settledTick()
    await settledTick()
    expect(options.animationDocument()).toBe(edited)
  } finally {
    state.dispose()
  }
})
