import { Button, ToolbarToggleButton, ViewportBar, ViewportBarDivider } from '@salpland/ui'
import { createSignal, Show } from 'solid-js'
import type { ParticleMarker } from '../../../app/features/particle/runtime/particlePicking'
import { useParticle } from './ParticleContext'
import { MovementControl } from './ParticleScenario'
import type { ParticleStudio } from './types'

const panelVisible = ({ layout }: ParticleStudio, id: string) =>
  layout.state.open[id] === true && !layout.state.collapsed[id]
/** The Timeline has its own transport. */
const showsPlay = (studio: ParticleStudio) => !panelVisible(studio, 'timeline')
/** Movement matters on the stage once something moves there. */
const showsMovement = ({ previewSettings }: ParticleStudio) =>
  previewSettings.entity !== null || previewSettings.movement !== 'rest'

/** What the stage's bar shows. */
export function createStageBar(studio: ParticleStudio) {
  const [focused, setFocused] = createSignal(false)
  const play = () => showsPlay(studio)
  // Arrow keys can pick Rest, which must not remove the control they are pressed in.
  const movement = () => showsMovement(studio) || focused()
  return { play, movement, visible: () => play() || movement(), setFocused }
}

/** Playback and movement on the stage, where Model Studio has its play bar. */
export function ParticleStageBar(props: { bar: ReturnType<typeof createStageBar> }) {
  const { transport } = useParticle().studio
  return (
    <Show when={props.bar.visible()}>
      <div class="pointer-events-none absolute inset-x-2 bottom-10 z-20 flex justify-center">
        <ViewportBar ariaLabel="Preview controls" role="group" nowrap class="gap-1.5 px-1.5 py-1">
          <Show when={props.bar.play()}>
            <Button
              label={transport.playing[0]() ? 'Pause' : 'Play'}
              icon={transport.playing[0]() ? 'pause' : 'play'}
              size="xs"
              variant={transport.playing[0]() ? 'soft' : 'solid'}
              tone="primary"
              disabled={!transport.ready[0]()}
              onClick={() => void transport.toggle()}
            />
          </Show>
          <Show when={props.bar.play() && props.bar.movement()}>
            <ViewportBarDivider />
          </Show>
          <Show when={props.bar.movement()}>
            <div
              onFocusIn={event =>
                props.bar.setFocused((event.target as Element).matches(':focus-visible'))
              }
              onFocusOut={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                  props.bar.setFocused(false)
              }}
            >
              <MovementControl />
            </div>
          </Show>
        </ViewportBar>
      </div>
    </Show>
  )
}

/** Opens the test situation from the viewport's top bar. */
export function ParticleScenarioToggle() {
  const studio = useParticle().studio
  return (
    <ToolbarToggleButton
      label="Scenario: values, attachment and saved scenarios"
      tooltip="Scenario"
      icon="sliders-horizontal"
      size="xs"
      pressed={panelVisible(studio, 'recipe') && studio.view() === 'scenario'}
      onPressedChange={open => studio.show(open ? 'scenario' : 'recipe')}
    />
  )
}

const number = (value: number) => String(Number(value.toFixed(2)))

/** The picked particle: a square around it and its current values beside it. */
export function PickedParticle(props: { marker: ParticleMarker }) {
  const side = () => props.marker.extent * 2 + 6
  const size = () => {
    const [width, height] = props.marker.size
    return width === height ? number(width) : `${number(width)} × ${number(height)}`
  }
  return (
    <div
      class="pointer-events-none absolute z-10"
      style={{ transform: `translate(${props.marker.x}px, ${props.marker.y}px)` }}
    >
      <span
        aria-hidden="true"
        class="absolute -translate-x-1/2 -translate-y-1/2 border border-white shadow-[0_0_0_1px_rgb(0_0_0/0.4)]"
        style={{ width: `${side()}px`, height: `${side()}px` }}
      />
      <dl
        aria-label="Picked particle"
        class="absolute m-0 grid w-max min-w-28 grid-cols-[auto_1fr] gap-x-2 rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface)]/90 px-2 py-1 text-3xs shadow-md"
        style={{ left: `${side() / 2 + 8}px`, top: `${-side() / 2}px` }}
      >
        <dt class="text-[var(--salp-text-muted)]">Age</dt>
        <dd class="m-0 text-end font-mono tabular-nums">
          {`${props.marker.age.toFixed(2)} / ${props.marker.lifetime.toFixed(2)}s`}
        </dd>
        <dt class="text-[var(--salp-text-muted)]">Speed</dt>
        <dd class="m-0 text-end font-mono tabular-nums">{number(props.marker.speed)}</dd>
        <dt class="text-[var(--salp-text-muted)]">Size</dt>
        <dd class="m-0 text-end font-mono tabular-nums">{size()}</dd>
      </dl>
    </div>
  )
}
