import { Blob as NodeBlob } from 'node:buffer'
import { makeFsb } from '../fsbTestFixtures'
import { parseFsb, decodeFsbSample } from '../fsb'
import { whenSettled as settledTick } from '~/shared/settled'
import { createReadonlyResource } from '~/workbench/resources/editorResources'
import { showSession } from '~/workbench/editor/pane.fixture'
import { documentStudioPane } from '~/workbench/studio/ui/documentStudioPane'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush, type ComponentProps } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { createMediaTab } from '~/workbench/tabs/editorTabs'
import { createAudioSession } from '~/workbench/editor/editorSessionFactories'
import { editorServices } from '../../../../test/editorServices'
import type { ReadonlyResource } from '~/workbench/resources/editorResources'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { AudioEditor } from './AudioEditor'
import { audioEditor } from './definition'
import type { DocumentStudioModel } from '~/workbench/studio/ui/documentStudio'
import type { Sound } from '~/workbench/editor/editorSessionFactories'
import type { PaneStatus } from '~/workbench/editor/editorPane'

type Props =
  ComponentProps<typeof AudioEditor>['model'] extends DocumentStudioModel<infer P> ? P : never
const parse = vi.mocked(parseFsb),
  decode = vi.mocked(decodeFsbSample)
vi.mock('../fsb', async importOriginal => {
  const codec = await importOriginal<typeof import('../fsb')>()
  return {
    ...codec,
    parseFsb: vi.fn(codec.parseFsb),
    decodeFsbSample: vi.fn(codec.decodeFsbSample)
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  parse.mockClear()
  decode.mockClear()
})
/** A sound that the browser plays itself, as its session loaded it. */
const playable = (url: string) =>
  ({
    value: { value: { url } },
    error: { value: null },
    loading: { value: false }
  }) as Props['resource']
function fixture(props: Props) {
  const [read, publish] = createSignal(props)
  const saved: Record<string, unknown> = { currentTime: 7 }
  const model: DocumentStudioModel<Props> = {
    kind: 'audio',
    props: read,
    callbacks: read,
    locale: () => 'en_US',
    commands: {
      isCurrent: () => true,
      document: () => undefined,
      viewState: () => saved,
      updateViewState: edit => edit(saved),
      codeOptions: () => ({}),
      connect: () => () => {}
    }
  }
  return {
    model,
    saved,
    publish(next: Props) {
      publish(next)
      flush()
    }
  }
}
it('retains native playback across canonical refresh and persists position on detach', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const f = fixture({ path: 'sound.ogg', resource: playable('blob:original') })
  const view = render(() => <AudioEditor model={f.model} />)
  const audio = view.container.querySelector('audio')!
  fireEvent.loadedMetadata(audio)
  expect(audio.currentTime).toBe(7)
  audio.currentTime = 12
  f.publish({ path: 'sound.ogg', resource: playable('blob:original') })
  expect(view.container.querySelector('audio')).toBe(audio)
  view.unmount()
  expect(f.saved.currentTime).toBe(12)
})

function stubObjectUrls(create: (blob: Blob) => string, revoke: (url: string) => void) {
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    }
  )
}

it('owns FSB parsing/decoding and revokes each generated preview URL', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const revoke = vi.fn(),
    create = vi.fn(() => 'blob:decoded')
  stubObjectUrls(create, revoke)
  const resource = {
    value: { value: { bank: makeFsb() } },
    error: { value: null },
    loading: { value: false },
    load: vi.fn(async () => {})
  } as unknown as Props['resource']
  const f = fixture({ path: 'bank.fsb', resource })
  const view = render(() => <AudioEditor model={f.model} />)
  await waitFor(() =>
    expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:decoded')
  )
  expect(resource!.load).toHaveBeenCalledOnce()
  expect(parse).toHaveBeenCalledOnce()
  f.publish({
    path: 'bank.fsb',
    resource: { ...resource!, value: { value: { bank: makeFsb() } } } as Props['resource']
  })
  await Promise.resolve()
  flush()
  expect(parse).toHaveBeenCalledOnce()
  view.unmount()
  expect(revoke).toHaveBeenCalledWith('blob:decoded')
})

it('admits readonly resource changes without reloading itself and clears stale playback after a reload error', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const revoke = vi.fn(),
    create = vi.fn(() => 'blob:canonical-wave')
  stubObjectUrls(create, revoke)
  const loader = vi.fn(async () => ({ bank: makeFsb() }))
  const resource = createReadonlyResource({ identity: 'audio:bank.fsb', loader })
  await waitFor(() => expect(resource.loading.value).toBe(false))
  const viewState: Record<string, unknown> = {}
  const retainedSession = {
    tab: { id: 'audio-view', kind: 'audio', path: 'bank.fsb' },
    resources: [resource],
    viewState,
    snapshotViewState: () => viewState,
    updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState)
  } as unknown as EditorSession
  const props = () => ({ path: 'bank.fsb', resource })
  const shown = showSession(
    { createPane: pane => documentStudioPane(pane, props) },
    retainedSession
  )
  await settledTick()
  const model = shown.model<DocumentStudioModel<Props>>()
  const view = render(() => <AudioEditor model={model} />)
  try {
    await waitFor(() =>
      expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:canonical-wave')
    )
    await settledTick()
    flush()
    expect(loader).toHaveBeenCalledTimes(2)
    const audio = view.container.querySelector('audio')
    await resource.load()
    await settledTick()
    flush()
    expect(parse).toHaveBeenCalledOnce()
    expect(view.container.querySelector('audio')).toBe(audio)
    loader.mockRejectedValueOnce(new Error('Bank reload failed'))
    await resource.load()
    await settledTick()
    flush()
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('Bank reload failed'))
    expect(view.container.querySelector('audio')).toBeNull()
    expect(loader).toHaveBeenCalledTimes(4)
    expect(revoke).toHaveBeenCalledWith('blob:canonical-wave')
  } finally {
    view.unmount()
    shown.dispose()
    resource.dispose()
  }
})

function playback() {
  let sequence = 0
  const create = vi.fn((_blob: Blob) => `blob:decoded-${++sequence}`),
    revoke = vi.fn()
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.stubGlobal('Blob', NodeBlob)
  stubObjectUrls(create, revoke)
  const fetch = vi.fn(() => {
    throw new Error('Audio previews must read their resource without fetching blob URLs.')
  })
  vi.stubGlobal('fetch', fetch)
  return { create, revoke, pause, fetch }
}
function twoSounds() {
  return makeFsb({
    samples: [
      { name: 'first', frames: 1, data: new Uint8Array([0]) },
      { name: 'second', frames: 1, data: new Uint8Array([255]) }
    ]
  })
}
async function chooseSecond(view: ReturnType<typeof render>) {
  fireEvent.keyDown(view.getByRole('combobox', { name: 'Sound in bank' }), { key: 'ArrowDown' })
  flush()
  const option = await waitFor(() => screen.getByRole('option', { name: 'second' }))
  fireEvent.click(option)
  flush()
}
it.each([false, true])(
  'restores position only for the initial sound (first metadata ready %s)',
  async ready => {
    playback()
    const resource = createReadonlyResource({
      identity: 'audio:restored',
      loader: async () => ({ bank: twoSounds() })
    })
    const f = fixture({ path: 'bank.fsb', resource })
    const view = render(() => <AudioEditor model={f.model} />)
    try {
      await waitFor(() =>
        expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:decoded-1')
      )
      const first = view.container.querySelector('audio')!
      if (ready) {
        fireEvent.loadedMetadata(first)
        expect(first.currentTime).toBe(7)
      }
      await chooseSecond(view)
      await waitFor(() =>
        expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:decoded-2')
      )
      const second = view.container.querySelector('audio')!
      fireEvent.loadedMetadata(second)
      expect(second.currentTime).toBe(0)
    } finally {
      view.unmount()
      resource.dispose()
    }
  }
)
it('decodes real FSB subsounds lazily and revokes only its own WAV URLs', async () => {
  const io = playback()
  const resource = createReadonlyResource({
    identity: 'audio:real-bank',
    loader: async () => ({ bank: twoSounds() })
  })
  const f = fixture({ path: 'bank.fsb', resource })
  const view = render(() => <AudioEditor model={f.model} />)
  try {
    await waitFor(() =>
      expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:decoded-1')
    )
    expect(decode).toHaveBeenCalledTimes(1)
    const first = new DataView(await io.create.mock.calls[0]![0].arrayBuffer())
    expect(first.getInt16(44, true)).toBe(-32768)
    await chooseSecond(view)
    await waitFor(() =>
      expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:decoded-2')
    )
    expect(decode).toHaveBeenCalledTimes(2)
    const second = new DataView(await io.create.mock.calls[1]![0].arrayBuffer())
    expect(second.getInt16(44, true)).toBe(32512)
    expect(io.revoke).toHaveBeenCalledExactlyOnceWith('blob:decoded-1')
    view.unmount()
    expect(io.revoke.mock.calls).toEqual([['blob:decoded-1'], ['blob:decoded-2']])
    expect(f.saved.sample).toBe(1)
    expect(io.fetch).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    resource.dispose()
  }
})
it('keeps a split FSB preview playing when its sibling reloads identical resource bytes', async () => {
  const io = playback(),
    data = twoSounds()
  let deferred = false,
    finish: ((sound: Sound) => void) | undefined
  const resource = createReadonlyResource<Sound>({
    identity: 'audio:shared-bank',
    loader: async () => {
      if (!deferred) return { bank: data.slice() }
      return new Promise<Sound>(resolve => {
        finish = resolve
      })
    }
  })
  const firstModel = fixture({ path: 'shared.fsb', resource })
  const first = render(() => <AudioEditor model={firstModel.model} />)
  let second: ReturnType<typeof render> | undefined
  try {
    await waitFor(() => expect(first.container.querySelector('audio')).toBeTruthy())
    await chooseSecond(first)
    await waitFor(() => expect(io.create).toHaveBeenCalledTimes(2))
    const playing = first.container.querySelector('audio')!
    playing.currentTime = 3
    io.pause.mockClear()
    io.revoke.mockClear()
    deferred = true
    const secondModel = fixture({ path: 'shared.fsb', resource })
    second = render(() => <AudioEditor model={secondModel.model} />)
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(first.container.querySelector('audio')).toBe(playing)
    expect(io.pause).not.toHaveBeenCalled()
    finish!({ bank: data.slice() })
    await waitFor(() => expect(resource.loading.value).toBe(false))
    await settledTick()
    flush()
    expect(first.container.querySelector('audio')).toBe(playing)
    expect(playing.currentTime).toBe(3)
    expect(playing.src).toBe('blob:decoded-2')
    expect(io.pause).not.toHaveBeenCalled()
    expect(io.revoke).not.toHaveBeenCalled()
    expect(second.container.querySelector('audio')).toBeTruthy()
    expect(io.create).toHaveBeenCalledTimes(3)
  } finally {
    first.unmount()
    second?.unmount()
    resource.dispose()
  }
})
it.each(['switch', 'unmount'] as const)(
  'retires pending FSB decoding on %s before bytes arrive',
  async action => {
    const io = playback()
    const pending: Array<(sound: Sound) => void> = []
    const resource = createReadonlyResource({
      identity: `audio:pending-${action}`,
      loader: () => new Promise<Sound>(resolve => pending.push(resolve))
    })
    const f = fixture({ path: 'pending.fsb', resource })
    const view = render(() => <AudioEditor model={f.model} />)
    try {
      await waitFor(() => expect(pending.length).toBeGreaterThan(0))
      if (action === 'switch') f.publish({ path: 'next.ogg', resource: playable('blob:next') })
      else view.unmount()
      pending.splice(0).forEach(resolve => resolve({ bank: twoSounds() }))
      await waitFor(() => expect(resource.loading.value).toBe(false))
      await settledTick()
      flush()
      expect(io.create).not.toHaveBeenCalled()
      expect(decode).not.toHaveBeenCalled()
      if (action === 'switch')
        expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:next')
    } finally {
      view.unmount()
      resource.dispose()
    }
  }
)
it('reports actual unsupported codecs and read failures without sending FSB data to native playback', async () => {
  const io = playback()
  for (const [identity, load, message] of [
    [
      'unsupported',
      async () => ({ bank: makeFsb({ codec: 15 }) }),
      'Vorbis audio is not supported'
    ],
    [
      'missing',
      async (): Promise<Sound> => {
        throw new Error('Sound was removed')
      },
      'Sound was removed'
    ]
  ] as const) {
    const resource = createReadonlyResource<Sound>({ identity, loader: load })
    const f = fixture({ path: `${identity}.fsb`, resource })
    const view = render(() => <AudioEditor model={f.model} />)
    try {
      await waitFor(() => expect(view.getByRole('alert').textContent).toContain(message))
      expect(view.container.querySelector('audio')).toBeNull()
      expect(io.create).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      resource.dispose()
    }
  }
})
it('plays a sound once it has loaded, also if it cannot be read again, and explains platform errors', async () => {
  const io = playback()
  const { promise, resolve: finish } = Promise.withResolvers<Sound>()
  const resource = createReadonlyResource({ identity: 'audio:native', loader: () => promise })
  const f = fixture({ path: 'native.ogg', resource })
  const view = render(() => <AudioEditor model={f.model} />)
  try {
    expect(view.container.querySelector('audio')).toBeNull()
    expect(view.container.textContent).not.toContain('No audio source')
    finish({ url: 'blob:native' })
    await waitFor(() => expect(view.container.querySelector('audio')).toBeTruthy())
    const audio = view.container.querySelector('audio')!
    expect(audio.getAttribute('src')).toBe('blob:native')
    await resource.load(async () => {
      throw new Error('The disk is asleep')
    })
    await settledTick()
    flush()
    expect(view.container.querySelector('audio')).toBe(audio)
    expect(io.pause).not.toHaveBeenCalled()
    fireEvent.error(audio)
    flush()
    expect(view.getByRole('alert').textContent).toContain('could not be played')
    expect(io.create).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    resource.dispose()
  }
})
it('decodes an FSB again when its bytes change and when its tab shows again', async () => {
  const io = playback()
  let data = makeFsb({ samples: [{ name: 'original', frames: 1, data: new Uint8Array([0]) }] })
  const resource = createReadonlyResource({
    identity: 'audio:retained',
    loader: async () => ({ bank: data })
  })
  const f = fixture({ path: 'retained.fsb', resource })
  const first = render(() => <AudioEditor model={f.model} />)
  let reopened: ReturnType<typeof render> | undefined
  try {
    await waitFor(() => expect(io.create).toHaveBeenCalledTimes(1))
    data = makeFsb({ samples: [{ name: 'changed', frames: 1, data: new Uint8Array([128]) }] })
    await resource.load()
    await waitFor(() => expect(io.create).toHaveBeenCalledTimes(2))
    expect(new DataView(await io.create.mock.calls[1]![0].arrayBuffer()).getInt16(44, true)).toBe(0)
    first.unmount()
    data = makeFsb({ samples: [{ name: 'reopened', frames: 1, data: new Uint8Array([255]) }] })
    const next = fixture({ path: 'retained.fsb', resource })
    reopened = render(() => <AudioEditor model={next.model} />)
    await waitFor(() => expect(resource.value.value).toEqual({ bank: data }))
    await waitFor(() => expect(resource.loading.value).toBe(false))
    await settledTick()
    flush()
    expect(
      new DataView(await io.create.mock.calls.at(-1)![0].arrayBuffer()).getInt16(44, true)
    ).toBe(32512)
    reopened.unmount()
    expect(io.revoke.mock.calls.map(call => call[0])).toEqual(
      io.create.mock.results.map(result => result.value)
    )
    expect(io.fetch).not.toHaveBeenCalled()
  } finally {
    first.unmount()
    reopened?.unmount()
    resource.dispose()
  }
})

it('plays the new sound once its file was replaced', async () => {
  const io = playback()
  let replace = (_bytes: Uint8Array) => {}
  const resources = new EditorResourceRegistry(
    editorServices({
      readBytes: async () => new Uint8Array([1]),
      subscribeBytes(_path, listener) {
        replace = listener
        return () => (replace = () => {})
      }
    })
  )
  const tab = createMediaTab({ path: 'sound.ogg' })
  const { resource, release } = createAudioSession({ tab, resources }).resources[0]!
  const sound = resource as ReadonlyResource<Sound>
  await waitFor(() => expect(sound.snapshot().value).toEqual({ url: 'blob:decoded-1' }))
  replace(new Uint8Array([2]))
  await waitFor(() => expect(sound.snapshot().value).toEqual({ url: 'blob:decoded-2' }))
  expect(io.revoke).toHaveBeenCalledExactlyOnceWith('blob:decoded-1')
  release()
  replace(new Uint8Array([3]))
  expect(io.create).toHaveBeenCalledTimes(2)
})

it('offers to read a sound again, and gives its URL back when the last tab closes', async () => {
  const io = playback()
  let isAsleep = true
  const resources = new EditorResourceRegistry(
    editorServices({
      readBytes: async () => {
        if (isAsleep) throw new Error('The disk is asleep')
        return new Uint8Array([1, 2])
      }
    })
  )
  const tab = createMediaTab({ path: 'sound.ogg' })
  const open = () => createAudioSession({ tab, resources }).resources[0]!
  const [first, second] = [open(), open()]
  const session = { tab, resources: [first.resource], viewState: {} } as unknown as EditorSession
  const shown = showSession({ createPane: audioEditor.parts!.createPane! }, session)
  try {
    await waitFor(() =>
      expect(shown.pane()).toMatchObject({ type: 'error', message: 'The disk is asleep' })
    )
    isAsleep = false
    const failed = shown.pane() as PaneStatus
    failed.retry!()
    await waitFor(() => expect(shown.pane()).toMatchObject({ type: 'feature' }))
    expect(io.create.mock.calls[0]![0].type).toBe('audio/ogg')
    first.release()
    expect(io.revoke).not.toHaveBeenCalled()
  } finally {
    shown.dispose()
    second.release()
  }
  expect(io.revoke).toHaveBeenCalledExactlyOnceWith('blob:decoded-1')
})

it('skips creating an audio URL when the last tab closes during the read', async () => {
  const io = playback()
  const read = Promise.withResolvers<Uint8Array>()
  const readBytes = vi.fn(() => read.promise)
  const resources = new EditorResourceRegistry(editorServices({ readBytes }))
  const tab = createMediaTab({ path: 'sound.ogg' })
  const { release } = createAudioSession({ tab, resources }).resources[0]!
  await waitFor(() => expect(readBytes).toHaveBeenCalledOnce())
  release()
  read.resolve(new Uint8Array([1]))
  await settledTick()
  expect(io.create).not.toHaveBeenCalled()
})
