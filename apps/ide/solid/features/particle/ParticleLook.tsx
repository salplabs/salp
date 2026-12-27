import {
  particleComponentPointer,
  readParticleUvMode,
  type ParticleUvMode
} from '@salpland/editor-particle'
import {
  mergeOverlayTriggerProps,
  Tooltip,
  Combobox,
  IconButton,
  PropertyRow,
  SegmentedControl
} from '@salpland/ui'
import { createSignal, For, Match, Show, Switch as Branch } from 'solid-js'
import { TEXTURE_POINTER } from '../../../app/features/particle/runtime/particleAssets'
import {
  PARTICLE_FACING_MODES,
  particleMaterialOptions,
  PARTICLE_SPRITE_LAYOUT,
  PARTICLE_SPRITES
} from '../../../app/features/particle/particleStudioData'
import { useParticle } from './ParticleContext'
import { ParticleChoiceField, ParticleGroup, ParticleToggleField } from './ParticleFields'
import { ParticleUv } from './ParticleUv'
import { ParticleValueField } from './ParticleValue'

const MATERIAL_POINTER = '/particle_effect/description/basic_render_parameters/material'
const BILLBOARD = (child: string) =>
  particleComponentPointer('particle_appearance_billboard', child)
const UV = (child: string) => BILLBOARD(`uv/${child}`)
const AXES = ['U', 'V'] as const
const UV_MODES: { value: ParticleUvMode; label: string }[] = [
  { value: 'full', label: 'Whole' },
  { value: 'static', label: 'Region' },
  { value: 'animated', label: 'Flipbook' }
]
const DIRECTION_MODES = [
  { label: 'From velocity', value: 'derive_from_velocity' },
  { label: 'Custom', value: 'custom' }
]

/** How a particle looks: its size, its texture and which way it faces. */
export function ParticleLook() {
  const context = useParticle()
  const studio = context.studio
  const document = studio.document
  const [query, setQuery] = createSignal('')
  const [sprites, setSprites] = createSignal(false)
  const texture = () => {
    const raw = document.value(TEXTURE_POINTER)
    return typeof raw === 'string' && raw ? raw : null
  }
  const mode = () => readParticleUvMode(document.parsed())
  const options = () => {
    const list = studio.assets.candidates[0]()
    const current = texture()
    return current && !list.some(entry => entry.value === current)
      ? [{ value: current, label: current }, ...list]
      : list
  }
  const materials = () =>
    particleMaterialOptions(studio.assets.materials[0](), document.value(MATERIAL_POINTER))
  const facing = () => {
    const raw = document.value(BILLBOARD('facing_camera_mode'))
    return typeof raw === 'string' ? raw : 'rotate_xyz'
  }
  const directional = () => facing() === 'lookat_direction' || facing().startsWith('direction_')
  return (
    <>
      <ParticleValueField pointer={BILLBOARD('size')} axes={['W', 'H']} linked />
      <PropertyRow label="Texture">
        <Combobox
          ariaLabel="Particle texture"
          size="xs"
          class="min-w-0 flex-1"
          value={texture()}
          options={options()}
          query={query()}
          onQueryChange={setQuery}
          placeholder="textures/particle/…"
          disabled={context.readOnly()}
          onValueChange={value => value && void studio.assets.chooseTexture(value)}
        />
        <Show when={studio.transport.texturePath[0]()}>
          <IconButton
            label="Edit texture"
            icon="paintbrush"
            size="xs"
            variant="ghost"
            onClick={studio.openTexture}
          />
        </Show>
        <IconButton
          label="Bundled sprites"
          icon="images"
          size="xs"
          variant={sprites() || !texture() ? 'soft' : 'ghost'}
          onClick={() => setSprites(open => !open)}
        />
      </PropertyRow>
      <Show when={sprites() || !texture()}>
        <SpriteGrid />
      </Show>
      <PropertyRow label="Uses">
        <SegmentedControl
          label="Part of the texture"
          value={mode()}
          options={UV_MODES}
          disabled={context.readOnly()}
          onValueChange={next => void document.edit({ kind: 'uvMode', mode: next })}
        />
      </PropertyRow>
      <Show when={mode() !== 'full'}>
        <ParticleUv />
      </Show>
      <Branch>
        <Match when={mode() === 'static'}>
          <ParticleValueField pointer={UV('uv')} axes={AXES} />
          <ParticleValueField pointer={UV('uv_size')} axes={AXES} label="Region size" />
        </Match>
        <Match when={mode() === 'animated'}>
          <ParticleValueField pointer={UV('flipbook/base_UV')} axes={AXES} />
          <ParticleValueField pointer={UV('flipbook/size_UV')} axes={AXES} />
          <ParticleValueField pointer={UV('flipbook/step_UV')} axes={AXES} />
          <ParticleValueField pointer={UV('flipbook/max_frame')} />
          <ParticleValueField pointer={UV('flipbook/frames_per_second')} label="Frames/s" />
          <ParticleToggleField pointer={UV('flipbook/loop')} label="Repeat" />
          <ParticleToggleField
            pointer={UV('flipbook/stretch_to_lifetime')}
            label="Fit to the particle's life"
          />
        </Match>
      </Branch>
      <Show when={mode() !== 'full'}>
        <ParticleValueField pointer={UV('texture_width')} label="Tex. width" />
        <ParticleValueField pointer={UV('texture_height')} label="Tex. height" />
      </Show>
      <ParticleChoiceField
        pointer={BILLBOARD('facing_camera_mode')}
        label="Facing"
        options={PARTICLE_FACING_MODES}
        fallback="rotate_xyz"
      />
      <Show when={directional()}>
        <ParticleChoiceField
          pointer={BILLBOARD('direction/mode')}
          label="Direction"
          options={DIRECTION_MODES}
          fallback="derive_from_velocity"
        />
        <Show
          when={document.value(BILLBOARD('direction/mode')) === 'custom'}
          fallback={<ParticleValueField pointer={BILLBOARD('direction/min_speed_threshold')} />}
        >
          <ParticleValueField
            pointer={BILLBOARD('direction/custom_direction')}
            axes={['X', 'Y', 'Z']}
            label="Points to"
            fallback={[0, 1, 0]}
          />
        </Show>
      </Show>
      <ParticleChoiceField
        pointer={MATERIAL_POINTER}
        label="Material"
        options={materials()}
        fallback="particles_alpha"
      />
    </>
  )
}

/** Sprites Salp brings: using one copies it into the pack and sets its region. */
function SpriteGrid() {
  const context = useParticle()
  const studio = context.studio
  return (
    <ParticleGroup label="Bundled sprites">
      <p class="text-2xs text-[var(--salp-text-muted)]">
        Copies the sprite into your pack. Size, color and motion stay.
      </p>
      <div class="grid grid-cols-4 gap-1.5" role="list" aria-label="Bundled sprites">
        <For each={PARTICLE_SPRITES}>
          {sprite => (
            <Tooltip
              type="description"
              content={sprite.description}
              trigger={attributes => (
                <button
                  {...mergeOverlayTriggerProps(attributes, {
                    onClick: () => void studio.assets.applySprite(sprite)
                  })}
                  type="button"
                  role="listitem"
                  class="flex min-w-0 flex-col items-center gap-1 rounded-md border border-[var(--salp-border)] p-1.5 text-3xs hover:bg-[var(--salp-state-hover)] disabled:opacity-50"
                  aria-label={`Use the ${sprite.label} sprite`}
                  disabled={context.readOnly() || studio.assets.applying[0]()}
                >
                  <span
                    class="size-6 rounded-sm bg-no-repeat [image-rendering:pixelated]"
                    style={{
                      'background-image': `url(${sprite.assetUrl})`,
                      'background-size':
                        sprite.mode === 'animated'
                          ? `${PARTICLE_SPRITE_LAYOUT.frameCount * 100}% ${PARTICLE_SPRITE_LAYOUT.atlasRows * 100}%`
                          : '100% 100%',
                      'background-position':
                        sprite.mode === 'animated'
                          ? `0 ${((sprite.atlasRow ?? 0) / Math.max(1, PARTICLE_SPRITE_LAYOUT.atlasRows - 1)) * 100}%`
                          : '0 0'
                    }}
                  />
                  <span class="max-w-full truncate">{sprite.label}</span>
                </button>
              )}
            />
          )}
        </For>
      </div>
    </ParticleGroup>
  )
}
