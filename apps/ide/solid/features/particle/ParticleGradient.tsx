import { gradientKey, gradientStopsToObject, parseGradientStops } from '@salpland/editor-particle'
import {
  Button,
  ColorField,
  GradientEditor,
  NumberScrubField,
  ToolbarButton,
  type GradientStop
} from '@salpland/ui'
import { createMemo, For, Show } from 'solid-js'
import { ParticleExpression } from './ParticleExpression'
import { object, type ValueProps } from './ParticleObjectValue'

const HEX = /^#(?:[\da-f]{6}|[\da-f]{8})$/i
/** Bedrock writes alpha first (`#AARRGGBB`); CSS and the shared editor put it last. */
export function bedrockToCssColor(value: string): string {
  return value.length === 9
    ? `#${value.slice(3)}${value.slice(1, 3)}`.toLowerCase()
    : `${value.toLowerCase()}ff`
}
export function cssToBedrockColor(value: string, previous?: unknown): string {
  // An unchanged color keeps its authored spelling.
  if (
    typeof previous === 'string' &&
    HEX.test(previous) &&
    bedrockToCssColor(previous) === normalizeCss(value)
  )
    return previous
  const hex = normalizeCss(value).slice(1)
  const rgb = hex.slice(0, 6),
    alpha = hex.slice(6, 8)
  // Follow the authored letter case; new colors use the vanilla upper case.
  const lower = typeof previous === 'string' && !/[A-F]/.test(previous)
  const result =
    typeof previous === 'string' && previous.length === 7 && alpha === 'ff'
      ? `#${rgb}`
      : `#${alpha}${rgb}`
  return lower ? result : result.toUpperCase()
}
const normalizeCss = (value: string) => {
  const hex = value.replace('#', '').toLowerCase()
  return `#${hex.slice(0, 6)}${hex.length === 8 ? hex.slice(6, 8) : 'ff'}`
}

export function ParticleGradient(props: ValueProps) {
  const record = () => object(props.value)
  const range = () => {
    const value = record().range
    const numeric = Number(Array.isArray(value) ? (value[1] ?? value[0]) : value)
    return Number.isFinite(numeric) && numeric > 0 ? numeric : 1
  }
  const stops = () => parseGradientStops(record(), range())
  const commitPatch = (patch: Record<string, unknown>) => {
    const next = { ...record(), ...patch }
    if (Array.isArray(next.range)) next.range = range()
    props.onChange(next)
  }
  const commit = (value: ReturnType<typeof stops>) =>
    commitPatch({ gradient: gradientStopsToObject(value) })
  const updateRange = (value: number | null) => {
    if (value === null || !Number.isFinite(value) || value <= 0) return
    commitPatch({
      range: value,
      gradient: gradientStopsToObject(
        stops().map(stop => ({ ...stop, time: gradientKey(stop.position, value) }))
      )
    })
  }
  // Stop identity survives a round trip through the source so the selected
  // stop stays selected while it is dragged past its neighbours.
  let emitted: GradientStop[] = []
  const visual = createMemo(() => {
    const parsed = stops()
    if (
      !parsed.length ||
      !parsed.every(stop => typeof stop.color === 'string' && HEX.test(stop.color))
    )
      return null
    const unused = [...emitted]
    return parsed.map((stop, index) => {
      const color = bedrockToCssColor(stop.color as string)
      const match = unused.findIndex(
        entry => gradientKey(entry.position, range()) === stop.time && entry.color === color
      )
      const id = match >= 0 ? unused.splice(match, 1)[0]!.id : `stop-${index}-${stop.time}`
      return { id, position: stop.position, color }
    })
  })
  const commitVisual = (next: GradientStop[]) => {
    emitted = next
    const previous = new Map(
      (visual() ?? []).map((stop, index) => [stop.id, stops()[index]?.color])
    )
    const unique = new Set<string>()
    commit(
      next.flatMap(stop => {
        const time = gradientKey(stop.position, range())
        if (unique.has(time)) return []
        unique.add(time)
        return [
          {
            time,
            position: stop.position,
            color: cssToBedrockColor(stop.color, previous.get(stop.id))
          }
        ]
      })
    )
  }
  return (
    <div class="space-y-2">
      <ParticleExpression
        {...props}
        label="Interpolant"
        identity={`${props.identity}:input`}
        value={record().interpolant ?? 'variable.particle_age / variable.particle_lifetime'}
        onChange={interpolant => commitPatch({ interpolant })}
      />
      <NumberScrubField
        label="Gradient range"
        size="sm"
        value={range()}
        min={0.0001}
        step={0.1}
        disabled={props.readOnly}
        onScrubStart={props.onGestureStart}
        onScrubEnd={props.onGestureEnd}
        onValueChange={updateRange}
      />
      <Show
        when={visual()}
        fallback={
          <>
            <For each={stops()} keyed={stop => stop.time}>
              {stop => (
                <div class="flex items-center gap-1">
                  <NumberScrubField
                    ariaLabel="Gradient stop time"
                    value={Number(stop().time)}
                    min={0}
                    max={range()}
                    step={0.01}
                    size="xs"
                    disabled={props.readOnly}
                    onScrubStart={props.onGestureStart}
                    onScrubEnd={props.onGestureEnd}
                    onValueChange={value => {
                      if (
                        !stops().some(
                          entry => entry.time !== stop().time && Number(entry.time) === value
                        )
                      )
                        commit(
                          stops().map(entry =>
                            entry.time === stop().time ? { ...entry, time: String(value) } : entry
                          )
                        )
                    }}
                  />
                  <Show
                    when={typeof stop().color === 'string'}
                    fallback={
                      <span class="min-w-0 flex-1 truncate font-mono text-3xs text-[var(--salp-text-muted)]">
                        {JSON.stringify(stop().color)}
                      </span>
                    }
                  >
                    <ColorField
                      alpha
                      ariaLabel="Gradient stop color"
                      size="xs"
                      class="min-w-0 flex-1"
                      value={bedrockToCssColor(stop().color as string)}
                      disabled={props.readOnly}
                      onValueChange={color =>
                        commit(
                          stops().map(entry =>
                            entry.time === stop().time
                              ? { ...entry, color: cssToBedrockColor(color, entry.color) }
                              : entry
                          )
                        )
                      }
                    />
                  </Show>
                  <ToolbarButton
                    label="Remove gradient stop"
                    icon="x"
                    size="xs"
                    disabled={props.readOnly || stops().length <= 2}
                    onClick={() => commit(stops().filter(entry => entry.time !== stop().time))}
                  />
                </div>
              )}
            </For>
            <Button
              label="Add gradient stop"
              icon="plus"
              size="xs"
              variant="ghost"
              disabled={props.readOnly}
              onClick={() =>
                commit([
                  ...stops(),
                  { time: gradientKey(0.5, range()), position: 0.5, color: '#FFFFFFFF' }
                ])
              }
            />
          </>
        }
      >
        {value => (
          <GradientEditor
            ariaLabel="Particle color gradient"
            stops={value()}
            range={range() === 1 ? undefined : range()}
            readOnly={props.readOnly}
            onGestureStart={props.onGestureStart}
            onGestureEnd={props.onGestureEnd}
            onChange={commitVisual}
          />
        )}
      </Show>
    </div>
  )
}
