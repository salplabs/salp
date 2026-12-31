import {
  PARTICLE_CHOICES,
  particleComponentPointer,
  particleSection,
  particleSettingPointer,
  type ParticleChoiceId,
  type ParticleSectionId,
  type ParticleSetting
} from '@salplabs/editor-particle'
import {
  ColorField,
  Button,
  IconButton,
  PropertyRow,
  SegmentedControl,
  Select,
  TagsInput
} from '@salplabs/ui'
import type { JSX } from '@solidjs/web'
import { createSignal, For, Match, Show, Switch as Branch } from 'solid-js'
import { TINT_POINTER as TINT } from '../../../app/features/particle/runtime/particleTimeline'
import { useParticle } from './ParticleContext'
import { ParticleEvents } from './ParticleEvents'
import {
  ParticleComponentSwitch,
  ParticleGroup,
  ParticleHint,
  ParticleScriptField,
  ParticleToggleField,
  useValueProps
} from './ParticleFields'
import { bedrockToCssColor, cssToBedrockColor, ParticleGradient } from './ParticleGradient'
import { ParticleLook } from './ParticleLook'
import { ParticleValueField } from './ParticleValue'

const at = particleComponentPointer
const XYZ = ['X', 'Y', 'Z'] as const

/** What a section holds, by section. */
export const PARTICLE_SECTION_BODIES: Record<ParticleSectionId, () => JSX.Element> = {
  emit: EmitSection,
  shape: ShapeSection,
  motion: MotionSection,
  look: ParticleLook,
  color: ColorSection,
  collision: CollisionSection,
  end: EndSection,
  events: ParticleEvents
}

/** An optional setting: shown while it is in the file, added from the section's menu. */
function useSettings(section: ParticleSectionId) {
  const document = useParticle().studio.document
  const settings = particleSection(section).settings
  const find = (id: string) => settings.find(entry => entry.id === id)!
  return {
    has: (id: string) => document.value(particleSettingPointer(find(id))) !== undefined,
    pointer: (id: string) => particleSettingPointer(find(id)),
    remove: (setting: ParticleSetting | string) =>
      void document.edit({
        kind: 'removeSetting',
        setting: typeof setting === 'string' ? setting : setting.id
      })
  }
}

function useChoice(id: ParticleChoiceId) {
  const document = useParticle().studio.document
  return {
    value: () => document.effect()?.choices[id] ?? null,
    set: (option: string) => void document.edit({ kind: 'choice', choice: id, option })
  }
}

function ChoiceRow(props: { choice: ParticleChoiceId; label: string }) {
  const context = useParticle()
  const choice = useChoice(props.choice)
  return (
    <PropertyRow label={props.label}>
      <SegmentedControl
        label={props.label}
        value={choice.value() ?? ''}
        options={PARTICLE_CHOICES[props.choice].map(entry => ({
          value: entry.id,
          label: entry.label
        }))}
        disabled={context.readOnly()}
        onValueChange={choice.set}
      />
    </PropertyRow>
  )
}

const SCRIPT_WHEN: Record<string, string> = {
  'emitter_initialization/creation_expression': 'when the emitter starts',
  'emitter_initialization/per_update_expression': 'every emitter update',
  'particle_initialization/creation_expression': 'at birth',
  'particle_initialization/per_update_expression': 'every update',
  'particle_initialization/per_render_expression': 'every frame'
}

function EmitSection() {
  const rate = useChoice('rate')
  const duration = useChoice('duration')
  const settings = useSettings('emit')
  return (
    <>
      <ChoiceRow choice="rate" label="Spawns" />
      <Branch>
        <Match when={rate.value() === 'steady'}>
          <ParticleValueField pointer={at('emitter_rate_steady', 'spawn_rate')} />
          <ParticleValueField pointer={at('emitter_rate_steady', 'max_particles')} />
        </Match>
        <Match when={rate.value() === 'instant'}>
          <ParticleValueField pointer={at('emitter_rate_instant', 'num_particles')} />
        </Match>
        <Match when={rate.value() === 'manual'}>
          <ParticleHint>
            The game spawns these particles, for example from code. The stage uses a test spawner,
            set in Scenario.
          </ParticleHint>
          <ParticleValueField pointer={at('emitter_rate_manual', 'max_particles')} />
        </Match>
      </Branch>
      <ChoiceRow choice="duration" label="Runs" />
      <Branch>
        <Match when={duration.value() === 'looping'}>
          <ParticleValueField pointer={at('emitter_lifetime_looping', 'active_time')} />
          <ParticleValueField pointer={at('emitter_lifetime_looping', 'sleep_time')} />
        </Match>
        <Match when={duration.value() === 'once'}>
          <ParticleValueField pointer={at('emitter_lifetime_once', 'active_time')} />
        </Match>
        <Match when={duration.value() === 'expression'}>
          <ParticleValueField
            pointer={at('emitter_lifetime_expression', 'activation_expression')}
          />
          <ParticleValueField
            pointer={at('emitter_lifetime_expression', 'expiration_expression')}
          />
        </Match>
      </Branch>
      <For each={particleSection('emit').settings.filter(entry => settings.has(entry.id))}>
        {setting => (
          <ParticleScriptField
            pointer={particleSettingPointer(setting)}
            label={setting.label}
            when={SCRIPT_WHEN[setting.id] ?? ''}
            onRemove={() => settings.remove(setting)}
          />
        )}
      </For>
    </>
  )
}

const DIRECTIONS = [
  { label: 'Outwards', value: 'outwards' },
  { label: 'Inwards', value: 'inwards' },
  { label: 'Custom', value: 'custom' }
]
const PLANES = [
  { label: 'Flat (Y)', value: 'y' },
  { label: 'Facing X', value: 'x' },
  { label: 'Facing Z', value: 'z' },
  { label: 'Custom', value: 'custom' }
]

/** A string keyword or a custom vector, as shape direction and disc plane are. */
function KeywordOrVector(props: {
  pointer: string
  label: string
  options: readonly { label: string; value: string }[]
  fallback: string
  vector: readonly number[]
}) {
  const context = useParticle()
  const document = context.studio.document
  const raw = () => document.value(props.pointer)
  const choice = () =>
    Array.isArray(raw()) ? 'custom' : typeof raw() === 'string' ? String(raw()) : props.fallback
  return (
    <>
      <PropertyRow label={props.label}>
        <Select
          ariaLabel={props.label}
          size="xs"
          class="min-w-0 flex-1"
          value={choice()}
          options={props.options}
          disabled={context.readOnly()}
          onValueChange={next =>
            next && void document.write(props.pointer, next === 'custom' ? [...props.vector] : next)
          }
        />
      </PropertyRow>
      <Show when={choice() === 'custom'}>
        <ParticleValueField pointer={props.pointer} label="Vector" axes={XYZ} />
      </Show>
    </>
  )
}

function ShapeSection() {
  const context = useParticle()
  const shape = useChoice('shape')
  const component = () => `emitter_shape_${shape.value() ?? 'point'}`
  const has = (...shapes: string[]) => shapes.includes(shape.value() ?? '')
  return (
    <>
      <PropertyRow label="Shape">
        <Select
          ariaLabel="Shape"
          size="xs"
          class="min-w-0 flex-1"
          placeholder="Point"
          value={shape.value()}
          options={PARTICLE_CHOICES.shape.map(entry => ({ value: entry.id, label: entry.label }))}
          disabled={context.readOnly()}
          onValueChange={next => next && shape.set(next)}
        />
      </PropertyRow>
      <Show when={has('sphere', 'disc')}>
        <ParticleValueField pointer={at(component(), 'radius')} />
      </Show>
      <Show when={has('box')}>
        <ParticleValueField
          pointer={at(component(), 'half_dimensions')}
          axes={XYZ}
          fallback={[0.5, 0.5, 0.5]}
        />
      </Show>
      <Show when={has('disc')}>
        <KeywordOrVector
          pointer={at(component(), 'plane_normal')}
          label="Plane"
          options={PLANES}
          fallback="y"
          vector={[0, 1, 0]}
        />
      </Show>
      <Show when={has('sphere', 'box', 'disc', 'entity_aabb')}>
        <ParticleToggleField
          pointer={at(component(), 'surface_only')}
          label="Surface only"
          description={has('disc') ? 'A ring instead of a filled disc.' : undefined}
        />
      </Show>
      <Show when={shape.value() && !has('entity_aabb')}>
        <ParticleValueField pointer={at(component(), 'offset')} axes={XYZ} />
      </Show>
      <Show when={shape.value()}>
        <Show
          when={!has('point', 'custom')}
          fallback={<ParticleValueField pointer={at(component(), 'direction')} axes={XYZ} />}
        >
          <KeywordOrVector
            pointer={at(component(), 'direction')}
            label="Direction"
            options={DIRECTIONS}
            fallback="outwards"
            vector={[0, 1, 0]}
          />
        </Show>
      </Show>
    </>
  )
}

/** Start speed is a number along the shape's direction, or a vector of its own. */
function StartSpeed(props: { onRemove(): void }) {
  const context = useParticle()
  const document = context.studio.document
  const pointer = at('particle_initial_speed')
  const vector = () => Array.isArray(document.value(pointer))
  function toggle() {
    const raw = document.value(pointer)
    void document.write(
      pointer,
      Array.isArray(raw) ? (raw.find(entry => entry !== 0) ?? 0) : [0, raw ?? 0, 0]
    )
  }
  return (
    <Show
      when={vector()}
      fallback={
        <ParticleValueField
          pointer={pointer}
          onRemove={props.onRemove}
          actions={
            <Button
              label="Set X, Y and Z"
              size="xs"
              variant="ghost"
              disabled={context.readOnly()}
              onClick={toggle}
            />
          }
        />
      }
    >
      <ParticleValueField
        pointer={pointer}
        axes={XYZ}
        onRemove={props.onRemove}
        actions={
          <Button
            label="Follow the shape"
            size="xs"
            variant="ghost"
            disabled={context.readOnly()}
            onClick={toggle}
          />
        }
      />
    </Show>
  )
}

const PHYSICS = 'particle_motion_dynamic'
const PATH = 'particle_motion_parametric'

function MotionSection() {
  const document = useParticle().studio.document
  const settings = useSettings('motion')
  const physics = () => document.value(at(PHYSICS)) !== undefined
  const path = () => document.value(at(PATH)) !== undefined
  const setting = (id: string, axes?: readonly string[], label?: string) => (
    <Show when={settings.has(id)}>
      <ParticleValueField
        pointer={settings.pointer(id)}
        axes={axes}
        label={label}
        onRemove={() => settings.remove(id)}
      />
    </Show>
  )
  const speed = () =>
    settings.has('particle_initial_speed') || settings.has('particle_initial_spin/rotation_rate')
  return (
    <>
      <Show when={speed() && !physics() && !path()}>
        <ParticleHint
          action="Turn on"
          onAction={() => void document.edit({ kind: 'set', pointer: at(PHYSICS), value: {} })}
        >
          Speed does nothing without physics.
        </ParticleHint>
      </Show>
      <Show when={settings.has('particle_initial_speed')}>
        <StartSpeed onRemove={() => settings.remove('particle_initial_speed')} />
      </Show>
      {setting(`${PHYSICS}/linear_acceleration`, XYZ, 'Accel.')}
      {setting(`${PHYSICS}/linear_drag_coefficient`)}
      {setting('particle_initial_spin/rotation')}
      {setting('particle_initial_spin/rotation_rate')}
      {setting(`${PHYSICS}/rotation_acceleration`)}
      {setting(`${PHYSICS}/rotation_drag_coefficient`)}
      <ParticleComponentSwitch component={PHYSICS} label="Physics" />
      <ParticleComponentSwitch
        component={PATH}
        label="Path"
        description="A formula places each particle, usually from its age."
        setting={`${PATH}/relative_position`}
      />
      {setting(`${PATH}/relative_position`, XYZ)}
      {setting(`${PATH}/direction`, XYZ)}
      {setting(`${PATH}/rotation`)}
      <Show when={settings.has('emitter_local_space')}>
        <ParticleGroup
          label="Follow the emitter"
          actions={
            <RemoveButton
              label="Remove follow the emitter"
              onRemove={() => settings.remove('emitter_local_space')}
            />
          }
        >
          <ParticleToggleField pointer={at('emitter_local_space', 'position')} label="Position" />
          <ParticleToggleField pointer={at('emitter_local_space', 'rotation')} label="Rotation" />
          <ParticleToggleField pointer={at('emitter_local_space', 'velocity')} label="Velocity" />
        </ParticleGroup>
      </Show>
    </>
  )
}

function RemoveButton(props: { label: string; onRemove(): void }) {
  const context = useParticle()
  return (
    <IconButton
      label={props.label}
      icon="x"
      size="xs"
      variant="ghost"
      disabled={context.readOnly()}
      onClick={() => props.onRemove()}
    />
  )
}

type TintMode = 'static' | 'rgba' | 'gradient'
/** One color, a value per channel, or a gradient over the particle's life. */
function TintField() {
  const context = useParticle()
  const document = context.studio.document
  const leaf = useValueProps(TINT, 'Color')
  const raw = () => document.value(TINT)
  const mode = (): TintMode =>
    raw() && typeof raw() === 'object' && !Array.isArray(raw())
      ? 'gradient'
      : Array.isArray(raw())
        ? 'rgba'
        : 'static'
  return (
    <ParticleGroup
      label="Color"
      actions={
        <RemoveButton
          label="Remove color"
          onRemove={() =>
            void document.edit({
              kind: 'removeComponent',
              component: 'particle_appearance_tinting'
            })
          }
        />
      }
    >
      <SegmentedControl<TintMode>
        label="Color mode"
        value={mode()}
        options={[
          { value: 'static', label: 'One color' },
          { value: 'gradient', label: 'Over life' },
          { value: 'rgba', label: 'Per channel' }
        ]}
        disabled={context.readOnly()}
        onValueChange={next =>
          void document.write(
            TINT,
            next === 'gradient'
              ? {
                  gradient: { '0.0': '#ffffffff', '1.0': '#00ffffff' },
                  interpolant: 'v.particle_age / v.particle_lifetime'
                }
              : next === 'rgba'
                ? [1, 1, 1, 1]
                : '#ffffffff'
          )
        }
      />
      <Branch>
        <Match when={mode() === 'gradient'}>
          <ParticleGradient
            {...leaf}
            value={raw()}
            onChange={value => void document.write(TINT, value)}
          />
        </Match>
        <Match when={mode() === 'rgba'}>
          <For each={['Red', 'Green', 'Blue', 'Alpha']}>
            {(label, index) => (
              <ParticleValueField
                pointer={TINT}
                axes={['R', 'G', 'B', 'A']}
                only={index()}
                label={label}
              />
            )}
          </For>
        </Match>
        <Match when={mode() === 'static'}>
          <ColorField
            ariaLabel="Color"
            size="sm"
            alpha
            value={bedrockToCssColor(typeof raw() === 'string' ? String(raw()) : '#ffffffff')}
            readOnly={context.readOnly()}
            onValueChange={value => void document.write(TINT, cssToBedrockColor(value, raw()))}
          />
        </Match>
      </Branch>
    </ParticleGroup>
  )
}

function ColorSection() {
  const document = useParticle().studio.document
  return (
    <>
      <Show
        when={document.value(at('particle_appearance_tinting')) !== undefined}
        fallback={
          <ParticleHint
            action="Add color"
            onAction={() =>
              void document.edit({ kind: 'addSetting', setting: 'particle_appearance_tinting' })
            }
          >
            The sprite's own colors.
          </ParticleHint>
        }
      >
        <TintField />
      </Show>
      <ParticleComponentSwitch
        component="particle_appearance_lighting"
        label="World light"
        description="Darkens particles in shade like blocks and entities."
      />
    </>
  )
}

function CollisionSection() {
  const document = useParticle().studio.document
  const field = (key: string) => at('particle_motion_collision', key)
  return (
    <>
      <ParticleComponentSwitch
        component="particle_motion_collision"
        label="Collide with blocks"
        setting="particle_motion_collision"
      />
      <Show when={document.value(at('particle_motion_collision')) !== undefined}>
        <ParticleValueField pointer={field('coefficient_of_restitution')} />
        <ParticleValueField pointer={field('collision_drag')} />
        <ParticleValueField pointer={field('collision_radius')} />
        <ParticleValueField pointer={field('enabled')} label="On while" />
        <ParticleToggleField pointer={field('expire_on_contact')} label="End on contact" />
      </Show>
    </>
  )
}

/** A list of block identifiers, such as the blocks a particle ends in. */
function BlockList(props: { pointer: string; label: string; onRemove(): void }) {
  const context = useParticle()
  const [query, setQuery] = createSignal('')
  const value = () => {
    const raw = context.studio.document.value(props.pointer)
    return Array.isArray(raw) ? raw.map(String) : []
  }
  return (
    <ParticleGroup
      label={props.label}
      actions={
        <RemoveButton
          label={`Remove ${props.label.toLowerCase()}`}
          onRemove={() => props.onRemove()}
        />
      }
    >
      <TagsInput
        ariaLabel={props.label}
        placeholder="minecraft:water"
        value={value()}
        query={query()}
        onQueryChange={setQuery}
        readOnly={context.readOnly()}
        onValueChange={next => void context.studio.document.write(props.pointer, next)}
      />
    </ParticleGroup>
  )
}

function EndSection() {
  const settings = useSettings('end')
  const lifetime = 'particle_lifetime_expression/max_lifetime'
  const condition = 'particle_lifetime_expression/expiration_expression'
  return (
    <>
      <ParticleValueField pointer={settings.pointer(lifetime)} />
      <Show when={settings.has(condition)}>
        <ParticleValueField
          pointer={settings.pointer(condition)}
          onRemove={() => settings.remove(condition)}
        />
      </Show>
      <Show when={settings.has('particle_kill_plane')}>
        <ParticleValueField
          pointer={settings.pointer('particle_kill_plane')}
          axes={['A', 'B', 'C', 'D']}
          onRemove={() => settings.remove('particle_kill_plane')}
        />
      </Show>
      <For each={['particle_expire_if_in_blocks', 'particle_expire_if_not_in_blocks']}>
        {id => (
          <Show when={settings.has(id)}>
            <BlockList
              pointer={settings.pointer(id)}
              label={id.includes('_not_') ? 'Ends outside blocks' : 'Ends inside blocks'}
              onRemove={() => settings.remove(id)}
            />
          </Show>
        )}
      </For>
    </>
  )
}
