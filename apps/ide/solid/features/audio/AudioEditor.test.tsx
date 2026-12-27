import { Blob as NodeBlob } from 'node:buffer'
import { expectNoReactiveWarnings } from '../../../test/reactiveWarnings'
import { makeFsb } from '../../../app/workbench/audio/fsbTestFixtures'
import { parseFsb, decodeFsbSample } from '../../../app/workbench/audio/fsb'
import { createMemo as createDerived, createSignal as createShallowCell } from 'solid-js'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import { whenSettled as settledTick } from '~/runtime/settled'
import { createReadonlyResource } from '../../../app/workbench/resources/editorResources'
import { useCanonicalFeaturePane } from '../../runtime/editor/remainders/useCanonicalFeaturePane'
import type { NativePaneAdapterInput } from '../../runtime/editor/nativePaneInput'
import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush, OBSERVE } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { AudioEditor } from './AudioEditor'
import type { CanonicalFeatureModel } from '../studio/canonicalFeature'
import type { ComponentProps } from 'solid-js'

type Props =
  ComponentProps<typeof AudioEditor>['model'] extends CanonicalFeatureModel<infer P> ? P : never
const parse = vi.mocked(parseFsb),
  decode = vi.mocked(decodeFsbSample)
vi.mock('../../../app/workbench/audio/fsb', async importOriginal => {
  const codec = await importOriginal<typeof import('../../../app/workbench/audio/fsb')>()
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
function fixture(props: Props) {
  let snapshot = { kind: 'audio', props, locale: 'en_US' }
  const listeners = new Set<() => void>(),
    saved: Record<string, unknown> = { currentTime: 7 }
  const model: CanonicalFeatureModel<Props> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    commands: {
      isCurrent: () => true,
      document: () => undefined,
      viewState: () => saved,
      updateViewState: edit => edit(saved),
      emit() {},
      setLocale() {},
      codeOptions: () => ({}),
      connect: () => () => {}
    }
  }
  return {
    model,
    saved,
    publish(next: Props) {
      snapshot = { ...snapshot, props: next }
      for (const listener of listeners) listener()
      flush()
    }
  }
}
it('retains native playback across canonical refresh and persists position on detach', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const f = fixture({ path: 'sound.ogg', objectUrl: 'blob:original' })
  const view = render(() => <AudioEditor model={f.model} />)
  const audio = view.container.querySelector('audio')!
  fireEvent.loadedMetadata(audio)
  expect(audio.currentTime).toBe(7)
  audio.currentTime = 12
  f.publish({ path: 'sound.ogg', objectUrl: 'blob:original' })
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
    value: { value: makeFsb() },
    error: { value: null },
    loading: { value: false },
    load: vi.fn(async () => {})
  } as unknown as Props['resource']
  const f = fixture({ path: 'bank.fsb', objectUrl: 'blob:bank', resource })
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <AudioEditor model={f.model} />)
  await waitFor(() =>
    expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:decoded')
  )
  expect(resource!.load).toHaveBeenCalledOnce()
  expect(parse).toHaveBeenCalledOnce()
  f.publish({
    path: 'bank.fsb',
    objectUrl: 'blob:bank',
    resource: { ...resource!, value: { value: makeFsb() } } as Props['resource']
  })
  await Promise.resolve()
  flush()
  expect(parse).toHaveBeenCalledOnce()
  view.unmount()
  expect(revoke).toHaveBeenCalledWith('blob:decoded')
  expectNoReactiveWarnings(capture)
  capture.stop()
})

it('admits readonly resource changes without reloading itself and clears stale playback after a reload error', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const revoke = vi.fn(),
    create = vi.fn(() => 'blob:canonical-wave')
  stubObjectUrls(create, revoke)
  const loader = vi.fn(async () => makeFsb())
  const resource = createReadonlyResource({ identity: 'audio:bank.fsb', loader })
  await waitFor(() => expect(resource.loading.value).toBe(false))
  const objectUrl = createShallowCell('blob:canonical-bank')
  const viewState: Record<string, unknown> = {}
  const retainedSession = {
    tab: { id: 'audio-view', kind: 'audio' },
    resources: [resource],
    viewState,
    snapshotViewState: () => viewState,
    updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState)
  }
  const session = createShallowCell(retainedSession)
  const scope = createOwnerScope()
  const adapter = scope.run(() =>
    useCanonicalFeaturePane(
      {
        key: createDerived(() => 'audio-view'),
        session: session[0],
        isCurrent: (value, key) =>
          scope.active && value === retainedSession && key === 'audio-view',
        context: createDerived(() => ({ session: session[0](), tab: session[0]().tab })),
        props: createDerived(() => ({ path: 'bank.fsb', objectUrl: objectUrl[0](), resource })),
        loading: () => false,
        error: () => null,
        retry() {},
        binding: {}
      } as unknown as NativePaneAdapterInput,
      ['audio'],
      'audio'
    )
  )!
  await settledTick()
  const model = adapter.pane()!.model as CanonicalFeatureModel<Props>
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <AudioEditor model={model} />)
  try {
    await waitFor(() =>
      expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:canonical-wave')
    )
    await settledTick()
    flush()
    expect(loader).toHaveBeenCalledTimes(2)
    const audio = view.container.querySelector('audio')
    objectUrl[1]('blob:canonical-reloaded')
    await settledTick()
    flush()
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(3))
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
    expectNoReactiveWarnings(capture)
  } finally {
    view.unmount()
    scope.dispose()
    resource.dispose()
    capture.stop()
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
  const option = await waitFor(() => screen.getByRole('option', { name: 'second', exact: true }))
  fireEvent.click(option)
  flush()
}
it.each([false, true])(
  'restores position only for the initial sound (first metadata ready %s)',
  async ready => {
    playback()
    const resource = createReadonlyResource({
      identity: 'audio:restored',
      loader: async () => twoSounds()
    })
    const f = fixture({ path: 'bank.fsb', objectUrl: 'blob:original', resource })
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
    loader: async () => twoSounds()
  })
  const f = fixture({ path: 'bank.fsb', objectUrl: 'blob:original', resource })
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
    finish: ((bytes: Uint8Array) => void) | undefined
  const resource = createReadonlyResource({
    identity: 'audio:shared-bank',
    loader: async () => {
      if (!deferred) return data.slice()
      return new Promise<Uint8Array>(resolve => {
        finish = resolve
      })
    }
  })
  const firstModel = fixture({ path: 'shared.fsb', objectUrl: 'blob:original', resource })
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
    const secondModel = fixture({ path: 'shared.fsb', objectUrl: 'blob:split', resource })
    second = render(() => <AudioEditor model={secondModel.model} />)
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(first.container.querySelector('audio')).toBe(playing)
    expect(io.pause).not.toHaveBeenCalled()
    finish!(data.slice())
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
    const pending: Array<(bytes: Uint8Array) => void> = []
    const resource = createReadonlyResource({
      identity: `audio:pending-${action}`,
      loader: () => new Promise<Uint8Array>(resolve => pending.push(resolve))
    })
    const f = fixture({ path: 'pending.fsb', objectUrl: 'blob:pending', resource })
    const view = render(() => <AudioEditor model={f.model} />)
    try {
      await waitFor(() => expect(pending.length).toBeGreaterThan(0))
      if (action === 'switch') f.publish({ path: 'next.ogg', objectUrl: 'blob:next' })
      else view.unmount()
      pending.splice(0).forEach(resolve => resolve(twoSounds()))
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
    ['unsupported', async () => makeFsb({ codec: 15 }), 'Vorbis audio is not supported'],
    [
      'missing',
      async (): Promise<Uint8Array> => {
        throw new Error('Sound was removed')
      },
      'Sound was removed'
    ]
  ] as const) {
    const resource = createReadonlyResource({ identity, loader: load })
    const f = fixture({ path: `${identity}.fsb`, objectUrl: 'blob:fsb', resource })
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
it('keeps native playback running when unrelated resource bytes load and explains platform errors', async () => {
  const io = playback()
  let finish!: (bytes: Uint8Array) => void
  const resource = createReadonlyResource({
    identity: 'audio:native',
    loader: () =>
      new Promise<Uint8Array>(resolve => {
        finish = resolve
      })
  })
  const f = fixture({ path: 'native.ogg', objectUrl: 'blob:native', resource })
  const view = render(() => <AudioEditor model={f.model} />)
  try {
    const audio = view.container.querySelector('audio')!
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    finish(new Uint8Array([1, 2, 3]))
    await waitFor(() => expect(resource.loading.value).toBe(false))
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
it('refreshes real FSB bytes on URL changes and when reopening a retained resource', async () => {
  const io = playback()
  let data = makeFsb({ samples: [{ name: 'original', frames: 1, data: new Uint8Array([0]) }] })
  const resource = createReadonlyResource({ identity: 'audio:retained', loader: async () => data })
  const f = fixture({ path: 'retained.fsb', objectUrl: 'blob:original', resource })
  const first = render(() => <AudioEditor model={f.model} />)
  let reopened: ReturnType<typeof render> | undefined
  try {
    await waitFor(() => expect(io.create).toHaveBeenCalledTimes(1))
    data = makeFsb({ samples: [{ name: 'changed', frames: 1, data: new Uint8Array([128]) }] })
    f.publish({ path: 'retained.fsb', objectUrl: 'blob:changed', resource })
    await waitFor(() => expect(io.create).toHaveBeenCalledTimes(2))
    expect(new DataView(await io.create.mock.calls[1]![0].arrayBuffer()).getInt16(44, true)).toBe(0)
    first.unmount()
    data = makeFsb({ samples: [{ name: 'reopened', frames: 1, data: new Uint8Array([255]) }] })
    const next = fixture({ path: 'retained.fsb', objectUrl: 'blob:reopened', resource })
    reopened = render(() => <AudioEditor model={next.model} />)
    await waitFor(() => expect(resource.value.value).toEqual(data))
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
