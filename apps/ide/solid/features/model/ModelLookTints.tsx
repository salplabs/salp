import { For, Show } from 'solid-js'
import {
  Button,
  ColorField,
  InspectorSection,
  PropertyRow,
  Switch,
  ToolbarButton
} from '@salplabs/ui'
import {
  RENDER_CONTROLLER_COLOR_KEYS,
  type RenderControllerColor,
  type RenderControllerColorKey,
  type RenderControllerFlag,
  type RenderControllerUvAnim
} from '@salplabs/editor-model'
import { ModelExpressionField } from './ModelExpressionField'
import type { LookController } from './ModelLookShared'

const COLORS: Record<
  RenderControllerColorKey,
  { label: string; fresh: RenderControllerColor; description: string }
> = {
  color: {
    label: 'Colour',
    fresh: { r: '1', g: '1', b: '1', a: '1' },
    description: 'Multiplies what the layers draw.'
  },
  overlay_color: {
    label: 'Overlay',
    fresh: { r: '1', g: '1', b: '1', a: '0' },
    description: 'Mixed over by its alpha.'
  },
  is_hurt_color: {
    label: 'When hurt',
    fresh: { r: '1', g: '0', b: '0', a: '0.5' },
    description: 'Replaces the red flash.'
  },
  on_fire_color: {
    label: 'On fire',
    fresh: { r: '1', g: '1', b: '1', a: '0.5' },
    description: 'Mixed over while burning.'
  }
}
const CHANNELS = ['r', 'g', 'b', 'a'] as const

const channel = (value: string) => {
  const number = Number(value)
  return value.trim() !== '' && Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : null
}
/** The colour as hex when red, green and blue are all numbers. */
export function colorHex(color: RenderControllerColor): string | null {
  const values = [color.r, color.g, color.b].map(channel)
  if (values.some(value => value === null)) return null
  return `#${values
    .map(value =>
      Math.round(value! * 255)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`
}
/** Hex as channels (`0.5`), keeping alpha. */
export function hexColor(hex: string, alpha: string): RenderControllerColor | null {
  const match = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex.trim())
  if (!match) return null
  const [r, g, b] = match
    .slice(1)
    .map(part => String(Math.round((parseInt(part, 16) / 255) * 1000) / 1000))
  return { r: r!, g: g!, b: b!, a: alpha }
}

function ColorRow(props: { look: LookController; colorKey: RenderControllerColorKey }) {
  const kind = () => COLORS[props.colorKey]
  const color = () => props.look.model().colors[props.colorKey]
  const set = (next: RenderControllerColor | null) =>
    props.look.edit((edits, text) => edits.setColor(text, props.colorKey, next))
  return (
    <div class="flex min-w-0 flex-col gap-1 py-1" aria-label={kind().label} role="group">
      <div class="flex min-w-0 items-center gap-2 text-2xs">
        <span class="font-medium">{kind().label}</span>
        <span class="min-w-0 flex-1 truncate text-3xs text-[var(--salp-text-dimmed)]">
          {kind().description}
        </span>
        <Show
          when={color()}
          fallback={
            <Show when={props.look.editable()}>
              <Button
                size="xs"
                variant="ghost"
                icon="plus"
                aria-label={`Add ${kind().label.toLowerCase()} tint`}
                onClick={() => set(kind().fresh)}
              >
                Add
              </Button>
            </Show>
          }
        >
          {current => (
            <>
              <Show when={colorHex(current())}>
                {hex => (
                  <ColorField
                    ariaLabel={`${kind().label} swatch`}
                    size="xs"
                    class="w-24"
                    value={hex()}
                    disabled={!props.look.editable()}
                    onValueChange={next => {
                      const parsed = hexColor(next, current().a)
                      if (parsed && next.toLowerCase() !== hex()) set(parsed)
                    }}
                  />
                )}
              </Show>
              <Show when={props.look.editable()}>
                <ToolbarButton
                  label={`Remove ${kind().label.toLowerCase()} tint`}
                  tooltip="Remove"
                  icon="x"
                  size="xs"
                  onClick={() => set(null)}
                />
              </Show>
            </>
          )}
        </Show>
      </div>
      <Show when={color()}>
        {current => (
          <div class="grid grid-cols-4 gap-1">
            <For each={CHANNELS}>
              {name => (
                <ModelExpressionField
                  label={`${kind().label} ${name}`}
                  identity={`${props.look.id}.${props.colorKey}.${name}`}
                  value={current()[name]}
                  filePath={props.look.filePath()}
                  disabled={!props.look.editable()}
                  onCommit={next => set({ ...current(), [name]: next.trim() || '0' })}
                />
              )}
            </For>
          </div>
        )}
      </Show>
    </div>
  )
}

/** `color`, `overlay_color` and the hurt and fire tints: numbers, a swatch, or Molang per channel. */
export function ModelLookTints(props: { look: LookController }) {
  return (
    <Show
      when={
        props.look.editable() ||
        RENDER_CONTROLLER_COLOR_KEYS.some(key => props.look.model().colors[key])
      }
    >
      <InspectorSection
        label="Tints"
        icon="droplet"
        density="dense"
        collapsible
        defaultOpen={RENDER_CONTROLLER_COLOR_KEYS.some(key => props.look.model().colors[key])}
      >
        <For each={RENDER_CONTROLLER_COLOR_KEYS}>
          {key => (
            <Show when={props.look.editable() || props.look.model().colors[key]}>
              <ColorRow look={props.look} colorKey={key} />
            </Show>
          )}
        </For>
      </InspectorSection>
    </Show>
  )
}

const FRESH_UV: RenderControllerUvAnim = { offset: ['0', '0'], scale: ['1', '1'] }

/** `uv_anim`: the texture's offset and scale, numbers or Molang, in texture units. */
export function ModelLookUvAnim(props: { look: LookController }) {
  const uv = () => props.look.model().uvAnim
  const set = (next: RenderControllerUvAnim | null) =>
    props.look.edit((edits, text) => edits.setUvAnim(text, next))
  const field = (part: 'offset' | 'scale', index: 0 | 1, label: string) => (
    <ModelExpressionField
      label={label}
      identity={`${props.look.id}.uv_anim.${part}.${index}`}
      value={uv()?.[part][index] ?? ''}
      filePath={props.look.filePath()}
      disabled={!props.look.editable()}
      onCommit={next => {
        const current = uv() ?? FRESH_UV
        const pair: [string, string] = [...current[part]]
        pair[index] = next.trim() || FRESH_UV[part][index]
        set({ ...current, [part]: pair })
      }}
    />
  )
  return (
    <Show when={props.look.editable() || uv()}>
      <InspectorSection
        label="UV animation"
        icon="move"
        density="dense"
        collapsible
        description="Slides or stretches the texture."
        revealActions
        actions={
          <Show when={props.look.editable()}>
            <Show
              when={uv()}
              fallback={
                <ToolbarButton
                  label="Add UV animation"
                  tooltip="Add"
                  icon="plus"
                  size="xs"
                  onClick={() => set(FRESH_UV)}
                />
              }
            >
              <ToolbarButton
                label="Remove UV animation"
                tooltip="Remove"
                icon="x"
                size="xs"
                onClick={() => set(null)}
              />
            </Show>
          </Show>
        }
      >
        <Show when={uv()}>
          <PropertyRow label="Offset">
            <div class="grid min-w-0 flex-1 grid-cols-2 gap-1">
              {field('offset', 0, 'UV offset u')}
              {field('offset', 1, 'UV offset v')}
            </div>
          </PropertyRow>
          <PropertyRow label="Scale">
            <div class="grid min-w-0 flex-1 grid-cols-2 gap-1">
              {field('scale', 0, 'UV scale u')}
              {field('scale', 1, 'UV scale v')}
            </div>
          </PropertyRow>
        </Show>
      </InspectorSection>
    </Show>
  )
}

const FLAGS: { flag: RenderControllerFlag; label: string }[] = [
  { flag: 'ignore_lighting', label: 'Ignore lighting' },
  { flag: 'filter_lighting', label: 'Filter lighting' }
]

/**
 * `light_color_multiplier`, `ignore_lighting` and `filter_lighting`. The
 * game view draws the first two.
 */
export function ModelLookLighting(props: { look: LookController }) {
  const model = () => props.look.model()
  const set = () =>
    model().lightColorMultiplier !== null ||
    FLAGS.some(({ flag }) => model().flags[flag] !== undefined)
  return (
    <Show when={props.look.editable() || set()}>
      <InspectorSection
        label="Lighting"
        icon="sun"
        density="dense"
        collapsible
        defaultOpen={set()}
        description="Filter lighting shows only in game."
      >
        <PropertyRow label="Light ×">
          <ModelExpressionField
            label="Light colour multiplier"
            identity={`${props.look.id}.light_color_multiplier`}
            value={model().lightColorMultiplier ?? ''}
            placeholder="1"
            filePath={props.look.filePath()}
            disabled={!props.look.editable()}
            onCommit={next =>
              props.look.edit((edits, text) => edits.setLightColorMultiplier(text, next || null))
            }
          />
        </PropertyRow>
        <For each={FLAGS}>
          {({ flag, label }) => (
            <PropertyRow label={label}>
              <Switch
                ariaLabel={label}
                size="sm"
                disabled={!props.look.editable()}
                checked={model().flags[flag] ?? false}
                onCheckedChange={checked =>
                  props.look.edit((edits, text) => edits.setFlag(text, flag, checked || null))
                }
              />
            </PropertyRow>
          )}
        </For>
      </InspectorSection>
    </Show>
  )
}
