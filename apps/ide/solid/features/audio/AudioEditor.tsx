import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  Loading,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import { Alert, Empty, LoadingState, Select } from '@salpland/ui'
import type { ReadonlyResource } from '../../../app/workbench/resources/editorResources'
import type { FsbBank } from '../../../app/workbench/audio/fsb'
import { extensionOf } from '../../../app/workbench/editor/mediaKinds'
import { useCanonicalFeature } from '../studio/useCanonicalFeature'
import type { CanonicalFeatureModel } from '../studio/canonicalFeature'

type AudioProps = {
  path: string
  objectUrl: string
  resource?: ReadonlyResource<Uint8Array | undefined>
}
type BankState = {
  bank: FsbBank | null
  decode?: (typeof import('../../../app/workbench/audio/fsb'))['decodeFsbSample']
  error: string | null
  loading: boolean
}
const equalBytes = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((value, index) => value === b[index]))
export function AudioEditor(props: { model: CanonicalFeatureModel<AudioProps> }) {
  return (
    <Errored
      fallback={error => (
        <Alert title="Audio preview failed" description={String(error())} tone="danger" />
      )}
    >
      <Loading fallback={<LoadingState label="Preparing audio" variant="fill" />}>
        <AudioContent model={props.model} />
      </Loading>
    </Errored>
  )
}
function AudioContent(props: { model: CanonicalFeatureModel<AudioProps> }) {
  const model = createMemo(() => props.model)
  const feature = useCanonicalFeature(untrack(model)),
    input = feature.props
  const saved = untrack(() => model().commands.viewState())
  let audio: HTMLAudioElement | undefined
  const savedSample = Number(saved?.sample ?? 0)
  let restorePosition = Number.isFinite(saved?.currentTime)
  const [selected, setSelected] = createSignal(savedSample)
  const [decodedUrl, setDecodedUrl] = createSignal('')
  const [playbackError, setPlaybackError] = createSignal<string | null>(null)
  const isFsb = createMemo(() => extensionOf(input.path) === 'fsb')
  const bytes = createMemo(() => input.resource?.value.value, { equals: equalBytes })
  const reload = createMemo(
    () => ({ resource: input.resource, url: input.objectUrl, fsb: isFsb() }),
    {
      equals: (a, b) => a.resource === b.resource && a.url === b.url && a.fsb === b.fsb
    }
  )
  const resourceError = createMemo(() => (isFsb() ? input.resource?.error.value : null))
  createEffect(reload, value => {
    if (value.fsb) void value.resource?.load()
  })
  const bank = createMemo<BankState>(
    async () => {
      if (!isFsb()) return { bank: null, error: null, loading: false }
      const error = resourceError()
      if (error) return { bank: null, error, loading: false }
      const source = bytes()
      if (!source) return { bank: null, error: null, loading: true }
      try {
        const codec = await import('../../../app/workbench/audio/fsb')
        return {
          bank: codec.parseFsb(source),
          decode: codec.decodeFsbSample,
          error: null,
          loading: false
        }
      } catch (error) {
        return { bank: null, error: String(error), loading: false }
      }
    },
    { loadingValue: { bank: null, error: null, loading: true } }
  )
  const sample = () =>
    Math.min(Math.max(0, selected()), Math.max(0, (bank().bank?.samples.length ?? 1) - 1))
  const wave = createMemo(() => {
    const state = bank()
    if (!state.bank || !state.decode) return { bytes: null, error: null }
    try {
      return { bytes: state.decode(state.bank, sample()), error: null }
    } catch (error) {
      return { bytes: null, error: String(error) }
    }
  })
  createEffect(wave, value => {
    setPlaybackError(null)
    if (!value.bytes) {
      setDecodedUrl('')
      return
    }
    const url = URL.createObjectURL(
      new Blob([new Uint8Array(value.bytes).buffer], { type: 'audio/wav' })
    )
    setDecodedUrl(url)
    return () => {
      audio?.pause()
      URL.revokeObjectURL(url)
    }
  })
  const source = createMemo(() => (isFsb() ? decodedUrl() : input.objectUrl))
  const persist = () => {
    const currentTime = audio?.currentTime ?? 0
    const selectedSample = untrack(sample)
    feature.runtime.updateViewState(draft => {
      draft.currentTime = currentTime
      draft.sample = selectedSample
    })
  }
  feature.connect({
    persistTransientState: persist,
    focusEditor: () => audio?.focus({ preventScroll: true })
  })
  onSettled(() => () => {
    persist()
    audio?.pause()
  })
  return (
    <div
      class="flex h-full flex-col items-center justify-center gap-4 overflow-auto p-6"
      aria-label="Audio preview"
    >
      <p class="max-w-full truncate font-mono text-xs text-[var(--salp-text-muted)]">
        {input.path}
      </p>
      <Show when={bank().bank}>
        {value => (
          <div class="w-full max-w-md space-y-2">
            <Show when={value().samples.length > 1}>
              <Select
                label="Sound in bank"
                value={String(sample())}
                options={value().samples.map((item, index) => ({
                  value: String(index),
                  label: item.name
                }))}
                onValueChange={value => {
                  if (value === null || Number(value) === sample()) return
                  restorePosition = false
                  setSelected(Number(value))
                }}
              />
            </Show>
            <p class="text-xs text-[var(--salp-text-muted)]">
              {`${value().codecName} · ${value().samples[sample()]?.sampleRate} Hz · ${value().samples[sample()]?.channels === 1 ? 'Mono' : `${value().samples[sample()]?.channels} channels`}`}
            </p>
          </div>
        )}
      </Show>
      <Show when={isFsb() && bank().loading}>
        <LoadingState label="Preparing sound preview" />
      </Show>
      <Show when={bank().error || wave().error || playbackError()}>
        {error => <Alert tone="danger" title="Sound unavailable" description={error()} />}
      </Show>
      <Show
        when={source()}
        keyed
        fallback={
          <Show when={!bank().loading && !bank().error}>
            <Empty title="No audio source" />
          </Show>
        }
      >
        {url => (
          <audio
            ref={element => {
              audio = element
            }}
            src={url}
            controls
            preload="metadata"
            class="w-full max-w-md outline-none"
            onLoadedMetadata={event => {
              if (!restorePosition || audio !== event.currentTarget) return
              restorePosition = false
              if (sample() === savedSample) audio.currentTime = Number(saved?.currentTime)
            }}
            onTimeUpdate={persist}
            onError={() =>
              setPlaybackError(
                'This sound could not be played. Its audio data may be damaged or the codec is unavailable on this platform.'
              )
            }
          />
        )}
      </Show>
    </div>
  )
}
