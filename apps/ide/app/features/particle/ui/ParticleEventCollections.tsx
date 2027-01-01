import { Button, Input, TagsInput, ToolbarButton } from '@salplabs/ui'
import { For, Show, createSignal } from 'solid-js'
import { ParticleExpression } from './ParticleExpression'
import { object, type ValueProps } from './ParticleObjectValue'

type Props = ValueProps & { kind: string }
const names = (value: unknown) =>
  Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : []
const eventValue = (value: string[]) => (value.length === 1 ? value[0] : value)
const samePoint = (left: string, right: string) =>
  Number.isFinite(Number(left)) && Number.isFinite(Number(right))
    ? Number(left) === Number(right)
    : left === right
function EventNames(props: { value: unknown; readOnly?: boolean; onChange(value: unknown): void }) {
  const [query, setQuery] = createSignal('')
  return (
    <TagsInput
      ariaLabel="Event names"
      value={names(props.value)}
      query={query()}
      onQueryChange={setQuery}
      readOnly={props.readOnly}
      onValueChange={next => props.onChange(eventValue(next))}
    />
  )
}
/** Timed and distance events retain the authored map/array and scalar/list shapes. */
export function ParticleEventCollections(props: Props) {
  const collision = () => props.kind === 'collision-events'
  const distance = () => props.kind === 'distance-events'
  const rows = () =>
    Array.isArray(props.value)
      ? props.value.map((entry, index) => ({
          key: String(index),
          point: String(object(entry).distance ?? index),
          value: entry
        }))
      : Object.entries(object(props.value))
          .filter(([key]) => key !== 'looping')
          .sort(([a], [b]) => Number(a) - Number(b))
          .map(([key, value]) => ({ key, point: key, value }))
  const update = (key: string, point: string, value: unknown) => {
    if (props.readOnly) return
    if (
      !collision() &&
      point !== rows().find(row => row.key === key)?.point &&
      rows().some(row => row.key !== key && samePoint(row.point, point))
    )
      return
    if (Array.isArray(props.value))
      props.onChange(
        props.value.map((entry, index) =>
          String(index) === key
            ? collision()
              ? value
              : {
                  ...object(entry),
                  distance: point,
                  ['effects' in object(entry) ? 'effects' : 'events']: value
                }
            : entry
        )
      )
    else {
      const next = { ...object(props.value) }
      Reflect.deleteProperty(next, key)
      next[point] = value
      props.onChange(next)
    }
  }
  const events = (value: unknown) =>
    Array.isArray(props.value) && !collision()
      ? (object(value).effects ?? object(value).events)
      : value
  const remove = (key: string) => {
    if (props.readOnly) return
    if (Array.isArray(props.value))
      props.onChange(props.value.filter((_entry, index) => String(index) !== key))
    else {
      const next = { ...object(props.value) }
      Reflect.deleteProperty(next, key)
      props.onChange(next)
    }
  }
  const add = () => {
    if (props.readOnly) return
    if (collision())
      props.onChange([
        ...(Array.isArray(props.value) ? props.value : []),
        { event: '', min_speed: '2' }
      ])
    else {
      let point = 0
      while (rows().some(row => Number(row.point) === point)) point++
      if (Array.isArray(props.value))
        props.onChange([...props.value, { distance: String(point), effects: 'event' }])
      else props.onChange({ ...object(props.value), [String(point)]: 'event' })
    }
  }
  return (
    <div class="space-y-2">
      <For each={rows()} keyed={row => row.key}>
        {row => (
          <div class="space-y-2 rounded border border-[var(--salp-border)] p-2">
            <div class="flex items-center gap-1">
              <Show
                when={collision()}
                fallback={
                  <Input
                    label={distance() ? 'Distance' : 'Time'}
                    value={row().point}
                    readOnly={props.readOnly}
                    onValueChange={() => {}}
                    inputProps={{
                      onBlur: event => {
                        const point = event.currentTarget.value.trim()
                        if (point && point !== row().point.trim())
                          update(row().key, point, events(row().value))
                      }
                    }}
                  />
                }
              >
                <Input
                  label="Event name"
                  value={String(object(row().value).event ?? '')}
                  readOnly={props.readOnly}
                  onValueChange={event =>
                    update(row().key, row().point, { ...object(row().value), event })
                  }
                />
              </Show>
              <ToolbarButton
                label={
                  collision()
                    ? 'Remove collision event'
                    : distance()
                      ? 'Remove distance event'
                      : 'Remove event marker'
                }
                tooltip="Remove"
                icon="x"
                size="xs"
                disabled={props.readOnly}
                onClick={() => remove(row().key)}
              />
            </div>
            <Show
              when={collision()}
              fallback={
                <EventNames
                  value={events(row().value)}
                  readOnly={props.readOnly}
                  onChange={next => update(row().key, row().point, next)}
                />
              }
            >
              <ParticleExpression
                {...props}
                label="Minimum speed"
                identity={`${props.identity}/${row().key}/min-speed`}
                value={object(row().value).minSpeed ?? object(row().value).min_speed ?? '2'}
                onChange={speed =>
                  // The game reads `min_speed`; an authored `minSpeed` keeps its place.
                  update(row().key, row().point, {
                    ...object(row().value),
                    ['minSpeed' in object(row().value) ? 'minSpeed' : 'min_speed']: speed
                  })
                }
              />
            </Show>
          </div>
        )}
      </For>
      <Button
        label={
          collision()
            ? 'Add collision event'
            : distance()
              ? 'Add distance event'
              : 'Add event marker'
        }
        size="xs"
        disabled={props.readOnly}
        onClick={add}
      />
    </div>
  )
}
