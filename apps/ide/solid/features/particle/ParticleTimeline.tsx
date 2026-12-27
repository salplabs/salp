import {
  Button,
  ColorField,
  createDockPopover,
  DockPopover,
  NumberScrubField,
  PanelHeading,
  PropertyRow,
  TimelineSurface
} from '@salpland/ui'
import { Match, Show, Switch } from 'solid-js'
import { useParticle } from './ParticleContext'
import { EventNames } from './ParticleEvents'
import { bedrockToCssColor, cssToBedrockColor } from './ParticleGradient'

/** Bedrock events are commonly authored at 20 ticks per second, as in Model Studio. */
const SNAP = 0.05

/** Two clocks: the effect from its start, and one particle from birth to death. */
export function ParticleTimeline() {
  const context = useParticle()
  const { transport, timeline, traces } = context.studio
  const editable = () => !context.readOnly()
  const popover = createDockPopover({
    pick: () => timeline.picked()?.id ?? null,
    selected: '[data-marker-id][aria-pressed="true"]',
    pickable: '[data-marker-id]'
  })
  const scrub = {
    onScrubStart: () => void transport.startScrub(),
    onScrubEnd: () => void transport.finishScrub()
  }
  const markers = {
    onSelectMarker: timeline.selectMarker,
    onSelectTrack: timeline.selectTrack,
    onToggleGroup: () => {},
    onMoveMarker: (value: Parameters<typeof timeline.moveMarker>[0]) => {
      if (editable()) void timeline.moveMarker(value)
    },
    onAddMarker: (value: Parameters<typeof timeline.addMarker>[0]) => {
      if (editable()) void timeline.addMarker(value)
    },
    onRemoveMarker: (value: Parameters<typeof timeline.removeMarker>[0]) => {
      if (editable()) void timeline.removeMarker(value)
    }
  }
  const life = () => traces.life()
  const particleTitle = () => {
    const id = context.studio.picked()
    return id === null ? 'One particle' : `Particle ${id + 1}`
  }
  return (
    <div
      ref={popover.root}
      class="min-h-0 min-w-0 flex-1 overflow-y-auto outline-none"
      onClick={popover.onClick}
    >
      <div class="flex flex-col">
        <TimelineSurface
          ariaLabel="Effect timeline"
          title="Effect"
          playheadLabel="Effect playhead"
          footer={false}
          duration={transport.clock.length()}
          currentTime={transport.clock.at()}
          tracks={timeline.effectTracks()}
          groups={[]}
          snapStep={SNAP}
          zoom={timeline.effectZoom[0]()}
          onZoom={value => timeline.effectZoom[1](value)}
          onSeek={time => void transport.clock.seek(time)}
          {...scrub}
          {...markers}
        />
      </div>
      <Show
        when={life()}
        fallback={
          <p class="border-t border-[var(--salp-border)] px-3 py-2 text-2xs text-[var(--salp-text-muted)]">
            No particle lives long enough to show. Check Emit and End in the Recipe.
          </p>
        }
      >
        {particle => (
          <div class="flex flex-col border-t border-[var(--salp-border)]">
            <TimelineSurface
              ariaLabel="Particle timeline"
              title={particleTitle()}
              playheadLabel="Particle age playhead"
              footer={false}
              duration={particle().lifetime}
              currentTime={transport.age()}
              tracks={timeline.particleTracks()}
              groups={[]}
              zoom={timeline.particleZoom[0]()}
              onZoom={value => timeline.particleZoom[1](value)}
              onSeek={age => void transport.seekAge(age)}
              {...scrub}
              {...markers}
            />
          </div>
        )}
      </Show>
      <p class="px-3 py-1.5 text-3xs text-[var(--salp-text-dimmed)]">
        Double-click an event or color lane to add · drag to retime · right-click to remove
      </p>
      <DockPopover popover={popover} ariaLabel="Timeline selection">
        <PickedValue />
      </DockPopover>
    </div>
  )
}

/** The exact values of the picked event or color stop. */
function PickedValue() {
  const context = useParticle()
  const studio = context.studio
  const { timeline } = studio
  const event = () => {
    const picked = timeline.picked()
    return picked?.kind === 'event' ? picked : null
  }
  const stop = () => {
    const picked = timeline.picked()
    return picked?.kind === 'stop' ? picked : null
  }
  return (
    <Switch>
      <Match when={event()}>
        {picked => (
          <>
            <PanelHeading
              icon="zap"
              title={picked().owner === 'emitter' ? 'Emitter event' : 'Particle event'}
            />
            <div class="space-y-2 overflow-y-auto p-3">
              <PropertyRow label={picked().owner === 'emitter' ? 'Time' : 'Age'}>
                <NumberScrubField
                  ariaLabel="Event time"
                  value={Number(picked().key)}
                  min={0}
                  step={SNAP}
                  unit="s"
                  readOnly={context.readOnly()}
                  onValueChange={to => void timeline.moveMarker({ markerId: picked().id, to })}
                  class="min-w-0 flex-1"
                />
              </PropertyRow>
              <EventNames pointer={picked().pointer} label="Triggers" />
              <div class="flex gap-1">
                <Button
                  label="Edit events"
                  size="xs"
                  variant="soft"
                  onClick={() => {
                    const names = studio.document.value(picked().pointer)
                    studio.reveal('events', String(Array.isArray(names) ? names[0] : names))
                  }}
                />
                <Button
                  label="Remove"
                  size="xs"
                  variant="ghost"
                  disabled={context.readOnly()}
                  onClick={() => void timeline.removeMarker({ markerId: picked().id })}
                />
              </div>
            </div>
          </>
        )}
      </Match>
      <Match when={stop()}>
        {picked => (
          <>
            <PanelHeading
              icon="palette"
              title="Color stop"
              description={`${Math.round(picked().share * 100)}% of the particle's life`}
            />
            <div class="space-y-2 overflow-y-auto p-3">
              <Show
                when={typeof picked().color === 'string'}
                fallback={
                  <p class="text-2xs text-[var(--salp-text-muted)]">
                    This stop is written per channel. Edit it in the source.
                  </p>
                }
              >
                <ColorField
                  ariaLabel="Color stop color"
                  size="sm"
                  alpha
                  value={bedrockToCssColor(String(picked().color))}
                  readOnly={context.readOnly()}
                  onValueChange={value =>
                    void timeline.setStopColor(
                      picked().time,
                      cssToBedrockColor(value, picked().color)
                    )
                  }
                />
              </Show>
              <Button
                label="Remove"
                size="xs"
                variant="ghost"
                disabled={context.readOnly() || !picked().removable}
                onClick={() => void timeline.removeMarker({ markerId: picked().id })}
              />
            </div>
          </>
        )}
      </Match>
    </Switch>
  )
}
