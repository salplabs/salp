import { createSignal, onCleanup, Show, untrack } from 'solid-js'
import {
  ColorPicker,
  Input,
  InspectorSection,
  NumberScrubField,
  PropertyRow,
  SegmentedControl,
  Select,
  Switch
} from '@salplabs/ui'
import {
  setDescriptionValue,
  type DescriptionPath
} from '../../../app/features/model/entityDescriptionEdits'
import type { PartsSelection } from './ModelParts'
import type { ModelPreviewController } from './useModelRuntime'
import { createIdentifierChoices, IdentifierField } from './ModelIdentifierField'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Arrow-key steps that follow each other closely are written as one. */
const STEP_SETTLE_MS = 400

/**
 * A number written once per gesture: a scrub when it ends, typing or a run
 * of arrow-key steps once it settles.
 */
function EntityNumber(props: {
  label: string
  value: number
  step?: number
  min?: number
  disabled?: boolean
  onCommit(value: number): void
}) {
  const [draft, setDraft] = createSignal<number | null>(null)
  let scrubbing = false
  let settle: ReturnType<typeof setTimeout> | undefined
  const commit = () => {
    clearTimeout(settle)
    settle = undefined
    const value = untrack(draft)
    setDraft(null)
    if (value !== null && value !== props.value) props.onCommit(value)
  }
  onCleanup(() => {
    if (settle !== undefined) commit()
  })
  return (
    <NumberScrubField
      ariaLabel={props.label}
      value={draft() ?? props.value}
      step={props.step ?? 0.1}
      min={props.min}
      disabled={props.disabled}
      class="w-24"
      onScrubStart={() => {
        scrubbing = true
      }}
      onScrubEnd={(value, cancelled) => {
        scrubbing = false
        clearTimeout(settle)
        settle = undefined
        setDraft(null)
        if (!cancelled && value !== props.value) props.onCommit(value)
      }}
      onValueChange={value => {
        setDraft(value)
        if (scrubbing) return
        clearTimeout(settle)
        settle = setTimeout(commit, STEP_SETTLE_MS)
      }}
    />
  )
}

/** Text written when the artist presses Enter or leaves the field. */
function EntityText(props: {
  label: string
  value: string
  placeholder?: string
  mono?: boolean
  disabled?: boolean
  onCommit(value: string): void
}) {
  const [draft, setDraft] = createSignal<string | null>(null)
  const commit = () => {
    const value = draft()
    setDraft(null)
    if (value !== null && value !== props.value) props.onCommit(value)
  }
  return (
    <Input
      ariaLabel={props.label}
      size="xs"
      class={props.mono ? 'w-full font-mono' : 'w-full'}
      value={draft() ?? props.value}
      placeholder={props.placeholder}
      disabled={props.disabled}
      onValueChange={setDraft}
      inputProps={{
        onKeyDown: event => {
          if (event.key === 'Enter') commit()
          if (event.key === 'Escape') setDraft(null)
        },
        onBlur: commit
      }}
    />
  )
}

/** A spawn egg as the game draws one from two colours: a base and its spots. */
function EggPreview(props: { base: string; overlay: string }) {
  return (
    <svg viewBox="0 0 16 20" class="size-10 shrink-0" aria-hidden="true">
      <path
        d="M8 1C4.2 1 1.5 7.2 1.5 12.2 1.5 16.3 4.4 19 8 19s6.5-2.7 6.5-6.8C14.5 7.2 11.8 1 8 1Z"
        fill={props.base}
        stroke="var(--salp-border)"
        stroke-width="0.5"
      />
      <g fill={props.overlay}>
        <circle cx="5.5" cy="8" r="1.6" />
        <circle cx="10.5" cy="11" r="2" />
        <circle cx="6.5" cy="14.5" r="1.4" />
        <circle cx="10" cy="5.5" r="1" />
      </g>
    </svg>
  )
}

/**
 * The entity's own settings, beside what Parts lists: its spawn egg, how it
 * holds items and wears armour, the geometry its queries read and the
 * engine version it targets. Each change is one undo step in its file.
 */
export function ModelEntity(props: { preview: ModelPreviewController; selection: PartsSelection }) {
  const exposed = () => props.preview.exposed
  const description = (): Json => {
    const value = exposed().entity()?.definition?.description
    return isObject(value) ? value : {}
  }
  const editable = () => exposed().canWriteProject()
  const set = (path: DescriptionPath, value: unknown) =>
    void exposed()
      .editEntity(text => setDescriptionValue(text, path, value))
      .then(props.selection.setNotice)

  const egg = (): Json =>
    isObject(description().spawn_egg) ? (description().spawn_egg as Json) : {}
  const eggMode = () => ('texture' in egg() ? 'texture' : 'colours')
  // Loaded once the egg uses a texture: the names `item_texture.json` declares.
  const itemTextures = createIdentifierChoices(
    () => props.preview,
    () => eggMode() === 'texture',
    async usesTexture => (usesTexture ? exposed().itemTextureNames() : [])
  )
  const color = (key: string, fallback: string) =>
    typeof egg()[key] === 'string' ? (egg()[key] as string) : fallback
  const [preview, setPreview] = createSignal<{ base?: string; overlay?: string }>({})
  const flag = (key: string) => description()[key] === true
  const geometries = () =>
    isObject(description().geometry) ? Object.keys(description().geometry as Json) : []

  return (
    <div class="flex min-w-0 flex-col">
      <InspectorSection label="Spawn egg" icon="egg" density="dense" collapsible>
        <PropertyRow label="Drawn from">
          <SegmentedControl
            label="Spawn egg drawn from"
            value={eggMode()}
            options={[
              { value: 'colours', label: 'Colours' },
              { value: 'texture', label: 'Texture' }
            ]}
            onValueChange={mode => {
              if (mode === eggMode()) return
              set(
                ['spawn_egg'],
                mode === 'texture'
                  ? { texture: 'spawn_egg', texture_index: 0 }
                  : { base_color: '#ffffff', overlay_color: '#000000' }
              )
            }}
          />
        </PropertyRow>
        <Show
          when={eggMode() === 'colours'}
          fallback={
            <>
              <PropertyRow label="Texture">
                <IdentifierField
                  label="Spawn egg texture"
                  value={typeof egg().texture === 'string' ? (egg().texture as string) : ''}
                  placeholder="An item texture name"
                  choices={itemTextures()}
                  disabled={!editable()}
                  onCommit={value => set(['spawn_egg', 'texture'], value || undefined)}
                />
              </PropertyRow>
              <PropertyRow label="Index">
                <EntityNumber
                  label="Spawn egg texture index"
                  value={Number(egg().texture_index) || 0}
                  step={1}
                  min={0}
                  disabled={!editable()}
                  onCommit={value =>
                    set(['spawn_egg', 'texture_index'], Math.max(0, Math.round(value)))
                  }
                />
              </PropertyRow>
            </>
          }
        >
          <div class="flex items-center gap-3">
            <EggPreview
              base={preview().base ?? color('base_color', '#ffffff')}
              overlay={preview().overlay ?? color('overlay_color', '#000000')}
            />
            <div class="min-w-0 flex-1 space-y-1.5">
              <ColorPicker
                label="Base"
                value={preview().base ?? color('base_color', '#ffffff')}
                disabled={!editable()}
                onValueChange={base => setPreview(current => ({ ...current, base }))}
                onValueCommit={base => {
                  setPreview(current => ({ ...current, base: undefined }))
                  set(['spawn_egg', 'base_color'], base)
                }}
              />
              <ColorPicker
                label="Spots"
                value={preview().overlay ?? color('overlay_color', '#000000')}
                disabled={!editable()}
                onValueChange={overlay => setPreview(current => ({ ...current, overlay }))}
                onValueCommit={overlay => {
                  setPreview(current => ({ ...current, overlay: undefined }))
                  set(['spawn_egg', 'overlay_color'], overlay)
                }}
              />
            </div>
          </div>
        </Show>
      </InspectorSection>

      <InspectorSection label="Held items & armour" icon="sword" density="dense" collapsible>
        <Switch
          label="Show attachables it holds or wears"
          size="sm"
          checked={flag('enable_attachables')}
          disabled={!editable()}
          onCheckedChange={on => set(['enable_attachables'], on || undefined)}
        />
        <Switch
          label="Hide armour"
          size="sm"
          checked={flag('hide_armor')}
          disabled={!editable()}
          onCheckedChange={on => set(['hide_armor'], on || undefined)}
        />
        <Switch
          label="Held items ignore lighting"
          size="sm"
          checked={flag('held_item_ignores_lighting')}
          disabled={!editable()}
          onCheckedChange={on => set(['held_item_ignores_lighting'], on || undefined)}
        />
        <PropertyRow label="Held item scale">
          <EntityNumber
            label="Held item scale"
            value={
              typeof description().held_item_scale === 'number'
                ? (description().held_item_scale as number)
                : 1
            }
            step={0.05}
            min={0}
            disabled={!editable()}
            onCommit={value => set(['held_item_scale'], value === 1 ? undefined : value)}
          />
        </PropertyRow>
      </InspectorSection>

      <InspectorSection label="Geometry queries" icon="box" density="dense" collapsible>
        <PropertyRow label="Queryable">
          <Select
            ariaLabel="Queryable geometry"
            class="w-full"
            size="xs"
            clearable
            placeholder="None"
            value={
              typeof description().queryable_geometry === 'string'
                ? (description().queryable_geometry as string)
                : null
            }
            options={geometries().map(name => ({ value: name, label: name }))}
            disabled={!editable()}
            onValueChange={name => set(['queryable_geometry'], name ?? undefined)}
          />
        </PropertyRow>
      </InspectorSection>

      <InspectorSection label="Format" icon="file-cog" density="dense" collapsible>
        <PropertyRow label="Min engine">
          <EntityText
            label="Minimum engine version"
            value={
              typeof description().min_engine_version === 'string'
                ? (description().min_engine_version as string)
                : ''
            }
            placeholder="1.8.0"
            mono
            disabled={!editable()}
            onCommit={value => set(['min_engine_version'], value.trim() || undefined)}
          />
        </PropertyRow>
      </InspectorSection>
    </div>
  )
}
