import { createEffect, createMemo, createSignal, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { layoutUvTemplate, paintUvTemplate, type UvPixels } from '@salplabs/editor-model'
import { fileTypeIcon } from '@salplabs/ide-runtime/browser/shell'
import {
  Alert,
  Button,
  Combobox,
  HOVER_SCOPE_CLASS,
  HoverActions,
  Icon,
  Input,
  SegmentedControl,
  Switch,
  ToolbarButton,
  classes
} from '@salplabs/ui'
import {
  attachableIdentifierIssue,
  entityIdentifierIssue,
  suggestEntityIdentifier,
  type NewPartKind
} from '../../../app/features/model/modelSetup'
import { PART_FILE_TYPES } from '../../../app/features/model/runtime/setupCommands'
import { imageDataToPngBytes } from '../../../app/shared/image/imageCodec'
import { createIdentifierChoices } from './ModelIdentifierField'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/** Which setup card Parts shows: entity setup, or linking a part of a kind. */
type SetupCard = 'entity' | { link: NewPartKind }
export type SetupCardState = {
  card: () => SetupCard | null
  setCard: (card: SetupCard | null) => void
}

export function createSetupCardState(): SetupCardState {
  const [card, setCard] = createSignal<SetupCard | null>(null)
  return { card, setCard: next => setCard(() => next) }
}

export const PART_LABELS: Record<NewPartKind, { one: string }> = {
  animation: { one: 'animation' },
  animationController: { one: 'animation controller' },
  renderController: { one: 'render controller' }
}

/**
 * A UV template for the geometry being edited: each face filled with a
 * colour for its side. `arrange` paints it for UVs laid out without overlaps;
 * `apply` then lays the geometry's UVs out to match (one undo step), once the
 * texture is saved. Null when there is no geometry.
 */
export async function uvTemplatePng(
  api: ModelController,
  arrange: boolean
): Promise<{ bytes: Uint8Array; apply: () => void } | null> {
  const current = api.activeGeometry()
  if (!current) return null
  const hasCubes = current.bones.some(bone => bone.cubes.length)
  const options = { padding: 1, powerOfTwo: true }
  const laidOut = arrange && hasCubes ? layoutUvTemplate(current, options) : null
  const geometry = laidOut?.geometry ?? current
  const size = laidOut
    ? { width: laidOut.textureWidth, height: laidOut.textureHeight }
    : { width: api.textureWidth(), height: api.textureHeight() }
  const pixels: UvPixels = paintUvTemplate(geometry, size)
  const image = new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height)
  return {
    bytes: await imageDataToPngBytes(image),
    apply: () => {
      if (laidOut) api.generateUvTemplate({ powerOfTwo: true })
    }
  }
}

function SetupFrame(props: {
  label: string
  icon: string
  title: string
  description: string
  onClose?: () => void
  children: JSX.Element
}) {
  return (
    <section
      role="group"
      aria-label={props.label}
      class={classes(
        HOVER_SCOPE_CLASS,
        'flex flex-col gap-2 rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface)] p-2 text-2xs'
      )}
    >
      <div class="flex items-start gap-2">
        <Icon name={props.icon} class="mt-0.5 size-3.5 shrink-0 text-[var(--salp-accent)]" />
        <div class="min-w-0 flex-1">
          <p class="font-medium text-[var(--salp-text)]">{props.title}</p>
          <p class="text-[var(--salp-text-muted)]">{props.description}</p>
        </div>
        <Show when={props.onClose}>
          {close => (
            <HoverActions>
              <ToolbarButton
                label={`Close ${props.label}`}
                tooltip="Close"
                icon="x"
                size="xs"
                onClick={close()}
              />
            </HoverActions>
          )}
        </Show>
      </div>
      {props.children}
    </section>
  )
}

type OwnerKind = 'entity' | 'attachable' | 'block'

/**
 * A geometry nothing shows: make the client entity that shows it (on
 * vanilla's default render controller unless asked, with a UV template
 * texture and, if wanted, an animation file), an attachable that draws it on
 * an item (and that item), or a block that draws it.
 */
export function ModelEntitySetupCard(props: {
  api: ModelController
  preview: ModelPreviewController
  onClose: () => void
  /** Show a block or attachable the studio just made, in its own Model Studio tab. */
  onOpenOwner: (path: string) => void
}) {
  const exposed = () => props.preview.exposed
  const geometryId = () => props.api.activeGeometry()?.description.identifier ?? 'geometry.model'
  const suggested = createMemo(() =>
    suggestEntityIdentifier(geometryId(), exposed().projectNamespace())
  )
  const [kind, setKind] = createSignal<OwnerKind>('entity')
  const [identifier, setIdentifier] = createSignal<string | null>(null)
  const [texture, setTexture] = createSignal(true)
  const [arrange, setArrange] = createSignal(true)
  const [animation, setAnimation] = createSignal(false)
  const [item, setItem] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const value = () => identifier() ?? suggested()
  const identifierIssue = (text: string) =>
    kind() === 'attachable' ? attachableIdentifierIssue(text) : entityIdentifierIssue(text)
  const issue = () => (identifier() === null ? null : identifierIssue(value()))
  // Identifiers that have nothing to show them yet, for the chosen kind.
  const [suggestions, setSuggestions] = createSignal<string[] | null>(null)
  createEffect(kind, next =>
    untrack(() => {
      setSuggestions(null)
      void exposed()
        .setupSuggestions(next)
        .then(ids => next === kind() && setSuggestions(ids))
    })
  )
  const existingBlock = () => kind() === 'block' && !!suggestions()?.includes(value())
  const vanillaItem = () => value().startsWith('minecraft:')
  const showTexture = (path: string | null) => {
    if (!path) return
    props.api.setTexturePaths([...new Set([...props.api.texturePaths(), path])])
    props.api.setTexturePath(path)
  }
  const create = async () => {
    const problem = identifierIssue(value())
    if (problem) return setError(problem)
    setBusy(true)
    setError(null)
    try {
      const template = texture() ? await uvTemplatePng(props.api, arrange()) : null
      const textureBytes = template?.bytes ?? null
      if (kind() === 'block') {
        const result = await exposed().setupBlock({
          identifier: value(),
          geometryId: geometryId(),
          textureBytes
        })
        if ('error' in result) return setError(result.error)
        template?.apply()
        showTexture(result.texturePath)
        props.onClose()
        props.onOpenOwner(result.blockPath)
        return
      }
      if (kind() === 'attachable') {
        const result = await exposed().setupAttachable({
          identifier: value(),
          geometryId: geometryId(),
          item: item() && !vanillaItem(),
          textureBytes
        })
        if ('error' in result) return setError(result.error)
        template?.apply()
        showTexture(result.texturePath)
        props.onClose()
        props.onOpenOwner(result.attachablePath)
        return
      }
      const result = await exposed().setupEntity({
        identifier: value(),
        geometryId: geometryId(),
        animation: animation(),
        textureBytes
      })
      if ('error' in result) return setError(result.error)
      template?.apply()
      showTexture(result.texturePath)
      props.onClose()
    } catch (cause) {
      // The template's PNG encoding can fail too; say so instead of only stopping.
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <SetupFrame
      label="Set up entity, attachable or block"
      icon="rabbit"
      title="Use this model in the game"
      description={
        exposed().geometryBlock()
          ? 'A block shows this geometry. Make another entity, attachable or block that does.'
          : 'Nothing shows this geometry yet. Make the entity, attachable or block that does.'
      }
      onClose={props.onClose}
    >
      <SegmentedControl
        label="Show it as"
        value={kind()}
        options={[
          { value: 'entity', label: 'Entity', icon: fileTypeIcon('clientEntity') },
          { value: 'attachable', label: 'Attachable', icon: fileTypeIcon('attachable') },
          { value: 'block', label: 'Block', icon: fileTypeIcon('block') }
        ]}
        onValueChange={setKind}
      />
      <Combobox
        label={kind() === 'attachable' ? 'Item identifier' : 'Identifier'}
        size="xs"
        placeholder="namespace:name"
        options={(suggestions() ?? []).map(id => ({ value: id, label: id }))}
        value={null}
        query={value()}
        onQueryChange={next => setIdentifier(next)}
        keepTyped
        onValueChange={next => next !== null && setIdentifier(next)}
        loading={!suggestions()}
        loadingLabel="Finding identifiers…"
        emptyLabel={
          kind() === 'entity'
            ? 'No entities without a client entity'
            : kind() === 'attachable'
              ? 'No items without an attachable'
              : 'No blocks'
        }
        description={existingBlock() ? 'Adds the model to this block' : undefined}
        error={issue() ?? undefined}
        virtualization={{ rowHeight: 28, maxHeight: 220 }}
      />
      <Switch
        label="UV template texture"
        description={
          kind() === 'block' ? 'Drawn on every face, named in terrain_texture.json' : undefined
        }
        checked={texture()}
        onCheckedChange={setTexture}
      />
      <Show when={texture()}>
        <Switch
          label="Arrange UVs first"
          description="Places every face without overlaps"
          checked={arrange()}
          onCheckedChange={setArrange}
        />
      </Show>
      <Show when={kind() === 'entity'}>
        <Switch label="Animation file" checked={animation()} onCheckedChange={setAnimation} />
      </Show>
      <Show when={kind() === 'attachable' && !vanillaItem()}>
        <Switch
          label="Item in the behavior pack"
          description="Skipped when the item already exists"
          checked={item()}
          onCheckedChange={setItem}
        />
      </Show>
      <Show when={error()}>
        {message => <Alert tone="danger" variant="soft" description={message()} />}
      </Show>
      <div class="flex justify-end">
        <Button
          size="xs"
          variant="soft"
          loading={busy()}
          disabled={busy() || !!issue()}
          onClick={() => void create()}
        >
          {kind() === 'block'
            ? existingBlock()
              ? 'Add to block'
              : 'Create block'
            : kind() === 'attachable'
              ? 'Create attachable'
              : 'Create entity'}
        </Button>
      </div>
    </SetupFrame>
  )
}

/**
 * An entity or block that draws no geometry of its own: make one (named as
 * it already expects, or after it) or use one the project or vanilla has.
 */
export function ModelGeometrySetupCard(props: {
  api: ModelController
  preview: ModelPreviewController
}) {
  const exposed = () => props.preview.exposed
  const [identifier, setIdentifier] = createSignal('geometry.model')
  const block = untrack(() => exposed().isBlockSeed())
  const [name, setName] = createSignal<string | null>(null)
  const [query, setQuery] = createSignal('')
  const [existing, setExisting] = createSignal<string | null>(null)
  const choices = createIdentifierChoices(
    () => props.preview,
    () => 'geometry' as const,
    kind => exposed().identifiersOf(kind)
  )
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  // A one-off read for the card's default; it never follows later changes.
  untrack(() => {
    void exposed()
      .suggestGeometryId()
      .then(id => setIdentifier(id))
  })
  const value = () => name() ?? identifier()
  const run = async (id: string, linkExisting: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const result = await exposed().setupGeometry(id, linkExisting)
      if ('error' in result) return setError(result.error)
      await props.api.useGeometry(result.geometryPath, result.geometryId)
    } finally {
      setBusy(false)
    }
  }
  return (
    <SetupFrame
      label="Set up geometry"
      icon="box"
      title={
        props.api.missingAssets().some(({ kind }) => kind === 'geometry')
          ? 'Its geometry is missing'
          : block
            ? 'This block draws the default cube'
            : 'This entity draws no geometry'
      }
      description={
        block
          ? 'Give it a model of its own, or use one your project or vanilla has.'
          : 'Make a model for it, or use one your project or vanilla has.'
      }
    >
      <Input
        label="New geometry"
        size="xs"
        value={value()}
        onValueChange={next => setName(next)}
        inputProps={{ spellcheck: false, autocomplete: 'off' }}
      />
      <div class="flex justify-end">
        <Button
          size="xs"
          variant="soft"
          loading={busy()}
          disabled={busy() || !value().trim()}
          onClick={() => void run(value(), false)}
        >
          Create geometry
        </Button>
      </div>
      <div class="flex items-end gap-1.5">
        <Combobox
          class="min-w-0 flex-1"
          size="xs"
          label="Existing geometry"
          placeholder="Search geometries"
          options={(choices() ?? []).map(id => ({ value: id, label: id }))}
          value={existing()}
          query={query()}
          onQueryChange={setQuery}
          onValueChange={setExisting}
          loading={!choices()}
          loadingLabel="Finding geometries…"
          emptyLabel="No geometries"
          virtualization={{ rowHeight: 28, maxHeight: 280 }}
        />
        <Button
          size="xs"
          variant="ghost"
          disabled={busy() || !existing()}
          onClick={() => void run(existing()!, true)}
        >
          Use
        </Button>
      </div>
      <Show when={error()}>
        {message => <Alert tone="danger" variant="soft" description={message()} />}
      </Show>
    </SetupFrame>
  )
}

/** Use an animation, animation controller or render controller the project or vanilla has. */
export function ModelLinkPartCard(props: {
  preview: ModelPreviewController
  kind: NewPartKind
  onClose: () => void
  onLinked: (id: string) => void
}) {
  const exposed = () => props.preview.exposed
  const labels = () => PART_LABELS[props.kind]
  const choices = createIdentifierChoices(
    () => props.preview,
    () => props.kind,
    kind => exposed().identifiersOf(PART_FILE_TYPES[kind])
  )
  const [query, setQuery] = createSignal('')
  const [picked, setPicked] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  createEffect(
    () => props.kind,
    () => {
      setPicked(null)
    }
  )
  const link = async () => {
    const id = picked()
    if (!id) return
    setBusy(true)
    const notice = await exposed().linkPart(props.kind, id)
    setBusy(false)
    if (notice) return setError(notice)
    props.onLinked(id)
  }
  return (
    <SetupFrame
      label={`Link ${labels().one}`}
      icon="link"
      title={`Use an existing ${labels().one}`}
      description={
        props.kind === 'renderController'
          ? 'The entity draws it after the ones it has.'
          : props.kind === 'animationController'
            ? 'The entity names it and runs it from its scripts.'
            : 'The entity names it, so its scripts and controllers can play it.'
      }
      onClose={props.onClose}
    >
      <Combobox
        size="xs"
        ariaLabel={`Existing ${labels().one}`}
        placeholder={`Search ${labels().one}s`}
        options={(choices() ?? []).map(id => ({ value: id, label: id }))}
        value={picked()}
        query={query()}
        onQueryChange={setQuery}
        onValueChange={setPicked}
        loading={!choices()}
        loadingLabel="Finding identifiers…"
        emptyLabel="None found"
        virtualization={{ rowHeight: 28, maxHeight: 280 }}
      />
      <Show when={error()}>
        {message => <Alert tone="danger" variant="soft" description={message()} />}
      </Show>
      <div class="flex justify-end">
        <Button
          size="xs"
          variant="soft"
          loading={busy()}
          disabled={busy() || !picked()}
          onClick={() => void link()}
        >
          Link
        </Button>
      </div>
    </SetupFrame>
  )
}
