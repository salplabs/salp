import { IconButton, Slider } from '@salpland/ui'
import { createMemo, createSignal, For, Loading, onSettled, Show } from 'solid-js'
import type { Side } from './compare'
import type { Files } from './files'

const BARS = 160
type Decoded = { url: string; seconds: number; peaks: number[] }

/** The loudest sample of each of `BARS` parts of `span` seconds. */
function peaksOf(buffer: AudioBuffer, span: number) {
  const samples = buffer.getChannelData(0)
  const step = (span * buffer.sampleRate) / BARS
  return Array.from({ length: BARS }, (_, bar) => {
    let peak = 0
    const end = Math.min(samples.length, Math.floor((bar + 1) * step))
    for (let at = Math.floor(bar * step); at < end; at++)
      peak = Math.max(peak, Math.abs(samples[at]!))
    return peak
  })
}

async function decode(files: Files, indexes: readonly number[]) {
  const context = new OfflineAudioContext(1, 1, 44100)
  const buffers = await Promise.all(
    // Some browsers play formats they can't decode here, or neither.
    indexes.map(index =>
      context.decodeAudioData(files.bytes(index).buffer as ArrayBuffer).catch(() => undefined)
    )
  )
  // One scale, so a longer sound looks longer.
  const span = Math.max(...buffers.map(buffer => buffer?.duration ?? 0), 0.01)
  const peaks = buffers.map(buffer => (buffer ? peaksOf(buffer, span) : []))
  // And one height, so a louder sound looks louder but a quiet one is still seen.
  const loudest = Math.max(...peaks.flat(), 0.001)
  return Promise.all(
    indexes.map(async (index, at): Promise<Decoded> => {
      return {
        url: await files.url(index),
        seconds: buffers[at]?.duration ?? 0,
        peaks: peaks[at]!.map(peak => peak / loudest)
      }
    })
  )
}

const LABELS = { before: 'Before', after: 'After' }

function Player(props: {
  label: string
  sound: Decoded
  span: number
  active: boolean
  onPlay: () => void
}) {
  const [time, setTime] = createSignal(0)
  const [playing, setPlaying] = createSignal(false)
  const [seconds, setSeconds] = createSignal(props.sound.seconds)
  const audio = new Audio(props.sound.url)
  onSettled(() => {
    let frame = 0
    const follow = () => {
      if (!props.active && !audio.paused) audio.pause()
      if (!audio.paused) setTime(audio.currentTime)
      frame = requestAnimationFrame(follow)
    }
    follow()
    audio.onplay = () => setPlaying(true)
    audio.onpause = () => setPlaying(false)
    audio.onended = () => setTime(0)
    audio.onloadedmetadata = () => Number.isFinite(audio.duration) && setSeconds(audio.duration)
    return () => {
      cancelAnimationFrame(frame)
      audio.pause()
    }
  })
  const toggle = () => {
    if (playing()) return audio.pause()
    props.onPlay()
    void audio.play().catch(console.error)
  }
  const seek = (next: number) => {
    audio.currentTime = next
    setTime(next)
  }
  return (
    <section
      aria-label={props.label}
      class="grid gap-3 rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] p-4 shadow-[var(--salp-shadow-raised)] sm:p-5"
    >
      <div class="flex items-center gap-3">
        <IconButton
          icon={playing() ? 'pause' : 'play'}
          label={`${playing() ? 'Pause' : 'Play'} ${props.label.toLowerCase()}`}
          tone="primary"
          variant="solid"
          size="md"
          onClick={toggle}
        />
        <span class="text-sm font-semibold text-[var(--salp-text-highlighted)]">{props.label}</span>
        <span class="ms-auto text-xs text-[var(--salp-text-muted)] tabular-nums">
          {time().toFixed(2)} / {seconds().toFixed(2)} s
        </span>
      </div>
      <Show when={props.sound.peaks.length}>
        <svg
          viewBox={`0 0 ${BARS} 40`}
          preserveAspectRatio="none"
          aria-hidden="true"
          class="h-24 w-full sm:h-32"
        >
          <For each={props.sound.peaks}>
            {(peak, bar) => {
              const height = Math.max(0.6, peak * 38)
              const played = () => ((bar() + 0.5) / BARS) * props.span <= time()
              return (
                <rect
                  x={bar() + 0.18}
                  y={20 - height / 2}
                  width="0.64"
                  height={height}
                  rx="0.3"
                  class={played() ? 'fill-[var(--salp-accent)]' : 'fill-[var(--salp-text-dimmed)]'}
                />
              )
            }}
          </For>
        </svg>
      </Show>
      {/* As long as its part of the waveform. */}
      <div style={{ width: `${Math.max(20, Math.min(1, seconds() / props.span) * 100)}%` }}>
        <Slider
          size="sm"
          ariaLabel={`Time of ${props.label.toLowerCase()}`}
          min={0}
          max={Math.max(seconds(), 0.01)}
          step={0.01}
          value={Math.min(time(), seconds())}
          formatValue={value => `${value.toFixed(2)} s`}
          onValueChange={seek}
        />
      </div>
    </section>
  )
}

export function SoundCompare(props: {
  files: Files
  looks: Partial<Record<Side, number>>
  sides: readonly Side[]
}) {
  const sounds = createMemo(() =>
    decode(
      props.files,
      props.sides.map(side => props.looks[side]!)
    )
  )
  const [active, setActive] = createSignal<Side>()
  return (
    <div class="grid min-h-0 flex-1 content-center overflow-auto bg-[var(--salp-surface-muted)] p-4 sm:p-8">
      <div class="mx-auto grid w-full max-w-3xl gap-4">
        <Loading>
          <For each={props.sides}>
            {(side, index) => (
              <Player
                label={LABELS[side]}
                sound={sounds()[index()]!}
                span={Math.max(...sounds().map(sound => sound.seconds), 0.01)}
                active={active() === side}
                onPlay={() => setActive(side)}
              />
            )}
          </For>
        </Loading>
      </div>
    </div>
  )
}
