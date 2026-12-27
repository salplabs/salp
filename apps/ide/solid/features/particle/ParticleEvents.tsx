import { childPointer, uniqueKey } from '@salpland/json-source'
import {
  particleComponentPointer,
  type ParticleEventState,
  type ParticleEventTrigger
} from '@salpland/editor-particle'
import { Button, Icon, IconButton, Input, TagsInput } from '@salpland/ui'
import { createSignal, For, Show } from 'solid-js'
import { useParticle } from './ParticleContext'
import { ParticleEventCollections } from './ParticleEventCollections'
import { ParticleEventValue } from './ParticleEventValue'
import { ParticleGroup, ParticleHint, useValueProps } from './ParticleFields'

const EVENTS = '/particle_effect/events'

/** The events that fire at one moment, by name. */
export function EventNames(props: { pointer: string; label: string }) {
  const context = useParticle()
  const document = context.studio.document
  const [query, setQuery] = createSignal('')
  const value = () => {
    const raw = document.value(props.pointer)
    return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String)
  }
  return (
    <TagsInput
      label={props.label}
      ariaLabel={props.label}
      value={value()}
      placeholder="Event name"
      query={query()}
      onQueryChange={setQuery}
      readOnly={context.readOnly()}
      onValueChange={next =>
        void (next.length
          ? document.write(props.pointer, next.length === 1 ? next[0] : next)
          : document.remove(props.pointer))
      }
    />
  )
}

type Moment = { id: string; label: string; pointer: string; kind?: string; empty?: unknown }
const at = particleComponentPointer
const MOMENTS: Record<'emitter' | 'particle', Moment[]> = {
  emitter: [
    {
      id: 'creation',
      label: 'It starts',
      pointer: at('emitter_lifetime_events', 'creation_event')
    },
    {
      id: 'expiration',
      label: 'It ends',
      pointer: at('emitter_lifetime_events', 'expiration_event')
    },
    {
      id: 'timeline',
      label: 'At a time',
      pointer: at('emitter_lifetime_events', 'timeline'),
      kind: 'event-timeline',
      empty: {}
    },
    {
      id: 'distance',
      label: 'After a distance',
      pointer: at('emitter_lifetime_events', 'travel_distance_events'),
      kind: 'distance-events',
      empty: {}
    },
    {
      id: 'looping',
      label: 'Every distance',
      pointer: at('emitter_lifetime_events', 'looping_travel_distance_events'),
      kind: 'distance-events',
      empty: []
    }
  ],
  particle: [
    { id: 'creation', label: 'Birth', pointer: at('particle_lifetime_events', 'creation_event') },
    {
      id: 'expiration',
      label: 'Death',
      pointer: at('particle_lifetime_events', 'expiration_event')
    },
    {
      id: 'timeline',
      label: 'At an age',
      pointer: at('particle_lifetime_events', 'timeline'),
      kind: 'event-timeline',
      empty: {}
    },
    {
      id: 'distance',
      label: 'After a distance',
      pointer: at('particle_lifetime_events', 'travel_distance_events'),
      kind: 'distance-events',
      empty: {}
    },
    {
      id: 'collision',
      label: 'It hits a block',
      pointer: at('particle_motion_collision', 'events'),
      kind: 'collision-events',
      empty: []
    }
  ]
}

function MomentField(props: { moment: Moment }) {
  const document = useParticle().studio.document
  const leaf = useValueProps(
    () => props.moment.pointer,
    () => props.moment.label
  )
  return (
    <Show
      when={props.moment.kind}
      fallback={<EventNames pointer={props.moment.pointer} label={props.moment.label} />}
    >
      {kind => (
        <div class="space-y-1">
          <span class="text-2xs text-[var(--salp-text-muted)]">{props.moment.label}</span>
          <ParticleEventCollections
            {...leaf}
            kind={kind()}
            value={document.value(props.moment.pointer) ?? props.moment.empty}
            onChange={value => void document.write(props.moment.pointer, value)}
          />
        </div>
      )}
    </Show>
  )
}

/** When something happens to the emitter or a particle: moments in use, and the rest on request. */
function Triggers(props: { owner: 'emitter' | 'particle'; label: string }) {
  const document = useParticle().studio.document
  const [all, setAll] = createSignal(false)
  const used = (moment: Moment) => {
    const value = document.value(moment.pointer)
    return value !== undefined && Object.keys(Object(value)).length + String(value).length > 0
  }
  const shown = () => MOMENTS[props.owner].filter(moment => all() || used(moment))
  return (
    <ParticleGroup
      label={props.label}
      actions={
        <Button
          label={all() ? 'Less' : 'Add when'}
          size="xs"
          variant="ghost"
          onClick={() => setAll(open => !open)}
        />
      }
    >
      <For
        each={shown()}
        keyed={moment => moment.id}
        fallback={<p class="text-2xs text-[var(--salp-text-dimmed)]">Nothing is triggered.</p>}
      >
        {moment => <MomentField moment={moment()} />}
      </For>
    </ParticleGroup>
  )
}

const WHEN: Record<ParticleEventTrigger['when'], [emitter: string, particle: string]> = {
  creation: ['when it starts', 'at birth'],
  expiration: ['when it ends', 'at death'],
  timeline: ['at', 'at age'],
  distance: ['after', 'after'],
  loopingDistance: ['every', 'every'],
  collision: ['on a hit', 'on a hit']
}
function triggerText(trigger: ParticleEventTrigger) {
  const words = WHEN[trigger.when][trigger.owner === 'emitter' ? 0 : 1]
  const unit = trigger.when === 'timeline' ? 's' : ' blocks'
  return trigger.at === null || trigger.when === 'collision'
    ? words
    : `${words} ${trigger.at}${unit}`
}
/** `at death → sparks`, as the row reads while it is closed. */
function eventSummary(event: ParticleEventState) {
  if (!event.defined) return 'not defined'
  const when = event.triggers.length
    ? [...new Set(event.triggers.map(triggerText))].join(', ')
    : 'never triggered'
  const action = event.actions[0]
  const what =
    action?.kind === 'particle'
      ? action.effect.replace(/^[^:]+:/, '')
      : action?.kind === 'sound'
        ? action.sound
        : action
          ? 'code'
          : null
  return what ? `${when} → ${what}` : when
}

/** When → what: moments that trigger events, and what each event does. */
export function ParticleEvents() {
  const context = useParticle()
  const studio = context.studio
  const document = studio.document
  const events = () => document.effect()?.events ?? []
  function add() {
    const name = uniqueKey(
      'event',
      candidate => events().some(event => event.name === candidate),
      attempt => `_${attempt + 1}`
    )
    void document
      .write(childPointer(EVENTS, name), { expression: '' })
      .then(added => added && studio.openEvent[1](name))
  }
  return (
    <>
      <Triggers owner="emitter" label="When the emitter" />
      <Triggers owner="particle" label="When a particle" />
      <ParticleGroup
        label="Events"
        actions={
          <Button
            label="Add event"
            icon="plus"
            size="xs"
            variant="ghost"
            disabled={context.readOnly()}
            onClick={add}
          />
        }
      >
        <For
          each={events()}
          keyed={event => event.name}
          fallback={<p class="text-2xs text-[var(--salp-text-dimmed)]">No events yet.</p>}
        >
          {event => <EventRow event={event()} />}
        </For>
      </ParticleGroup>
    </>
  )
}

function EventRow(props: { event: ParticleEventState }) {
  const context = useParticle()
  const studio = context.studio
  const document = studio.document
  const open = () => studio.openEvent[0]() === props.event.name
  const pointer = () => childPointer(EVENTS, props.event.name)
  const leaf = useValueProps(pointer, () => props.event.name)
  const [nameError, setNameError] = createSignal<string | null>(null)
  function rename(input: HTMLInputElement) {
    const from = props.event.name
    const to = input.value.trim()
    if (!to || to === from) {
      input.value = from
      return
    }
    // Event names are keys: refuse a taken one with a clear reason.
    if (document.effect()?.events.some(event => event.name === to)) {
      setNameError(`An event named “${to}” already exists.`)
      input.value = from
      return
    }
    void document
      .edit({ kind: 'renameEvent', from, to })
      .then(done => done && studio.openEvent[1](to))
  }
  return (
    <section
      aria-label={`Event ${props.event.name}`}
      class="min-w-0 rounded-md border border-[var(--salp-border)]"
    >
      <button
        type="button"
        class="flex w-full min-w-0 items-center gap-1.5 px-1.5 py-1 text-start text-2xs hover:bg-[var(--salp-state-hover)]"
        aria-expanded={open() ? 'true' : 'false'}
        onClick={() => studio.openEvent[1](open() ? null : props.event.name)}
      >
        <Icon
          name={props.event.defined ? 'zap' : 'triangle-alert'}
          size="xs"
          class={
            props.event.defined ? 'text-[var(--salp-text-muted)]' : 'text-[var(--salp-warning)]'
          }
        />
        <span class="max-w-[50%] shrink-0 truncate font-mono">{props.event.name}</span>
        <span class="min-w-0 flex-1 truncate text-end text-3xs text-[var(--salp-text-dimmed)]">
          {eventSummary(props.event)}
        </span>
      </button>
      <Show when={open()}>
        <div class="space-y-1.5 border-t border-[var(--salp-border)] p-1.5">
          <Show
            when={props.event.defined}
            fallback={
              <ParticleHint
                action="Define"
                onAction={() => void document.write(pointer(), { expression: '' })}
              >
                Something triggers this event, but the effect never says what it does.
              </ParticleHint>
            }
          >
            <div class="flex items-end gap-1">
              <Input
                label="Name"
                size="sm"
                class="min-w-0 flex-1"
                value={props.event.name}
                readOnly={context.readOnly()}
                error={nameError() ?? undefined}
                invalid={!!nameError()}
                inputProps={{
                  onBlur: event => rename(event.currentTarget),
                  onKeyDown: event => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }
                }}
                onValueChange={() => setNameError(null)}
              />
              <IconButton
                label="Remove event"
                icon="trash-2"
                size="xs"
                variant="ghost"
                disabled={context.readOnly()}
                onClick={() => void document.remove(pointer())}
              />
            </div>
            <ParticleEventValue
              {...leaf}
              value={document.value(pointer())}
              onChange={value => void document.write(pointer(), value)}
            />
          </Show>
        </div>
      </Show>
    </section>
  )
}
