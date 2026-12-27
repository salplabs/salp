import { createSignal, Show } from 'solid-js'
import {
  Badge,
  Icon,
  InspectorSection,
  PropertyRow,
  ReorderHandle,
  ReorderItem,
  ReorderList,
  Select,
  ToolbarButton
} from '@salpland/ui'
import { ModelExpressionField } from './ModelExpressionField'
import {
  definedAs,
  resourceName,
  resourceOptions,
  TextureThumb,
  type LookCard,
  type LookController
} from './ModelLookShared'

/** Arrays of a group as indexable picks (`Array.skins[0]`). */
const arrayOptions = (look: LookController, group: 'textures' | 'geometries') =>
  look
    .model()
    .arrays[group].map(array => ({ value: `${array.name}[0]`, label: `${array.name}[…]` }))

/**
 * The geometry a card draws: picked from `options`, or written: any Molang
 * for a render controller, an identifier for a block.
 */
export function ModelLookGeometry(props: {
  card: LookCard
  value: () => string
  options: () => { value: string; label: string }[]
  /** Whether the value is Molang (a render controller's) rather than an identifier. */
  molang: boolean
  placeholder: string
  /** The geometry's identifier drawn now, when the card says. */
  drawing?: () => string | null
  commit: (value: string) => void
}) {
  const MOLANG = '__molang__'
  const listed = () => props.options().some(option => option.value === props.value())
  /** Molang shows when the value is an expression the picker cannot list, or on request. */
  const [writing, setWriting] = createSignal(false)
  const molangShown = () => props.molang && (writing() || (!!props.value() && !listed()))
  return (
    <InspectorSection
      label="Geometry"
      icon="box"
      density="dense"
      collapsible
      actions={
        <Show when={props.drawing?.()}>
          {identifier => <Badge size="xs" variant="soft" tone="primary" label={identifier()} />}
        </Show>
      }
    >
      <Show when={molangShown()}>
        <PropertyRow label="Molang">
          <ModelExpressionField
            label={`Geometry ${props.card.id} draws`}
            identity={`${props.card.id}.geometry`}
            value={props.value()}
            placeholder={props.placeholder}
            filePath={props.card.filePath()}
            disabled={!props.card.editable()}
            onCommit={props.commit}
          />
        </PropertyRow>
      </Show>
      <Show when={(props.card.editable() || !props.molang) && props.options().length}>
        <Select
          ariaLabel={`Pick the geometry ${props.card.id} draws`}
          placeholder={props.molang ? 'Pick a geometry…' : props.placeholder}
          size="xs"
          class="w-full"
          disabled={!props.card.editable()}
          value={molangShown() ? (props.molang ? MOLANG : null) : listed() ? props.value() : null}
          options={[
            ...props.options(),
            ...(props.molang ? [{ value: MOLANG, label: 'Molang expression…' }] : [])
          ]}
          onValueChange={next => {
            if (next === MOLANG) return setWriting(true)
            setWriting(false)
            if (next && next !== props.value()) props.commit(next)
          }}
        />
      </Show>
    </InspectorSection>
  )
}

/** A render controller's geometry: the entity's geometries, its geometry arrays, or any Molang. */
export function renderControllerGeometry(look: LookController) {
  return {
    value: () => look.model().geometry ?? '',
    options: () => [
      ...resourceOptions('Geometry', look.geometries()),
      ...arrayOptions(look, 'geometries')
    ],
    commit: (next: string) => look.edit((edits, text) => edits.setGeometry(text, next))
  }
}

/**
 * The texture layers a controller draws, bottom first: reorder, edit, add
 * and remove them. The material decides how they combine.
 */
export function ModelLookLayers(props: {
  look: LookController
  /** Texture files drawn now, bottom first. */
  drawn: () => readonly string[]
}) {
  const layers = () =>
    props.look
      .model()
      .textures.map((expression, index) => ({ key: `${index}:${expression}`, index, expression }))
  /** The file a layer draws: by its name, or what the controller drew now when every layer drew. */
  const fileOf = (index: number, expression: string) => {
    const named = definedAs(props.look.textures(), resourceName(expression))
    if (typeof named === 'string') return named
    const drawn = props.drawn()
    return drawn.length === layers().length ? (drawn[index] ?? null) : null
  }
  const options = () => [
    ...resourceOptions('Texture', props.look.textures()),
    ...arrayOptions(props.look, 'textures')
  ]
  return (
    <InspectorSection
      label="Layers"
      icon="layers"
      density="dense"
      collapsible
      description={layers().length ? 'Bottom layer first.' : 'None, so Texture.default is drawn.'}
    >
      <ReorderList
        aria-label={`Layers of ${props.look.id}`}
        value={layers().map(layer => layer.key)}
        disabled={!props.look.editable()}
        itemLabel={key => layers().find(layer => layer.key === key)?.expression}
        onValueChange={(_next, moved) =>
          props.look.edit((edits, text) => edits.moveTexture(text, moved.from, moved.to))
        }
        class="flex flex-col gap-0.5"
      >
        {key => {
          // A removed row reads what it last showed until it leaves.
          let last: ReturnType<typeof layers>[number] | undefined
          const layer = () => (last = layers().find(entry => entry.key === key) ?? last)!
          return (
            <ReorderItem
              value={key}
              aria-label={layer().expression}
              class="salp-hover-scope flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 data-[dragging]:opacity-60"
            >
              <Show when={props.look.editable()}>
                <ReorderHandle
                  value={key}
                  aria-label={`Move layer ${layer().index + 1}`}
                  class="flex size-5 shrink-0 cursor-grab items-center justify-center text-[var(--salp-text-dimmed)]"
                >
                  <Icon name="grip-vertical" size="xs" />
                </ReorderHandle>
              </Show>
              <TextureThumb
                preview={props.look.preview}
                path={fileOf(layer().index, layer().expression)}
              />
              <div class="min-w-0 flex-1">
                <ModelExpressionField
                  label={`Layer ${layer().index + 1}`}
                  identity={`${props.look.id}.textures.${layer().index}`}
                  value={layer().expression}
                  filePath={props.look.filePath()}
                  disabled={!props.look.editable()}
                  onCommit={next =>
                    props.look.edit((edits, text) =>
                      next.trim()
                        ? edits.setTexture(text, layer().index, next)
                        : edits.removeTexture(text, layer().index)
                    )
                  }
                />
              </div>
              <Show when={props.look.editable()}>
                <ToolbarButton
                  label={`Remove layer ${layer().index + 1}`}
                  tooltip="Remove"
                  icon="x"
                  size="xs"
                  class="salp-hover-actions"
                  onClick={() =>
                    props.look.edit((edits, text) => edits.removeTexture(text, layer().index))
                  }
                />
              </Show>
            </ReorderItem>
          )
        }}
      </ReorderList>
      <Show when={props.look.editable() && options().length}>
        <Select
          ariaLabel={`Add a layer to ${props.look.id}`}
          placeholder="Add a layer…"
          size="xs"
          class="w-full"
          value={null}
          options={options()}
          onValueChange={next => {
            if (next) props.look.edit((edits, text) => edits.addTexture(text, next))
          }}
        />
      </Show>
    </InspectorSection>
  )
}
