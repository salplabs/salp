import { Jsonc } from '@salplabs/json-source'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import {
  Badge,
  Button,
  createDockPopover,
  DockPopover,
  Icon,
  Input,
  NumberScrubField,
  Select,
  Textarea,
  ToolbarButton
} from '@salplabs/ui'
import { controllerEdits, type ControllerState } from '@salplabs/editor-model'
import type { TransitionInspection } from '@salplabs/model-viewer/core'
import { ControllerCanvas, type Positions } from '../../../app/features/model/controllerCanvas'
import { createControllerInspection } from './controllerInspection'
import type { ModelPreviewController } from './useModelRuntime'

const LAYOUT_FILE = 'salp/controller-layouts.json'
const ROOT = 'animation_controllers'

type TransitionOrder = { name: string; revision: number; keys: object[] }
type TransitionEdit = { order?: { before: object[]; after: object[] } }

type Layouts = Record<string, Positions>

/** Animation lines as the inspector edits them: `walk` or `walk: query.modified_move_speed`. */
function animationLines(state: ControllerState) {
  return state.animations
    .map(entry => (entry.weight === null ? entry.name : `${entry.name}: ${entry.weight}`))
    .join('\n')
}

function parseAnimationLines(text: string) {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const separator = line.indexOf(':')
      return separator < 0
        ? { name: line, weight: null }
        : {
            name: line.slice(0, separator).trim(),
            weight: line.slice(separator + 1).trim() || null
          }
    })
}

/**
 * The entity's animation controllers as editable state graphs: states and
 * their transitions, the state each controller is in now, and whether each
 * transition out of it would fire.
 */
export function ModelLogic(props: {
  preview: ModelPreviewController
  /** The controller to show, chosen elsewhere (Parts); its own picker hides. */
  controller?: string | null
}) {
  const exposed = () => props.preview.exposed
  // The entity runs while Logic is open, so its states show live.
  const controllerIds = createMemo(() =>
    Object.keys(exposed().entity()?.definition?.controllers ?? {})
  )
  const [controllerId, setControllerId] = createSignal<string | null>(null)
  const current = () => props.controller ?? controllerId() ?? controllerIds()[0] ?? null
  const [path, setPath] = createSignal<string | null>(null)
  const [source, setSource] = createSignal<Jsonc | null>(null)
  const [writeError, setWriteError] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [layouts, setLayouts] = createSignal<Layouts>({})
  const live = createControllerInspection(exposed, current)
  const edits = createMemo(() => (current() ? controllerEdits(ROOT, current()!) : null))
  const graph = createMemo(() => {
    const file = source()
    const edit = edits()
    return file && edit ? edit.read(file) : null
  })

  const readLayouts = (text: string): Layouts => {
    try {
      return (JSON.parse(text) as { layouts?: Layouts } | null)?.layouts ?? {}
    } catch {
      return {}
    }
  }
  // Read again when a file this tab edits changes: a revert puts the saved layout back.
  createEffect(
    () => exposed().filesRevision(),
    () => {
      let alive = true
      untrack(() => exposed().readProjectText(LAYOUT_FILE)).then(
        text => alive && setLayouts(readLayouts(text)),
        () => undefined
      )
      return () => (alive = false)
    }
  )

  // The pending order belongs to the controller. An inspector can close and
  // reopen while the write is pending, including before a rollback.
  const [order, setOrder] = createSignal<TransitionOrder>()
  const [transitionRevision, resetTransitions] = createSignal(0)
  function showFile(file: Jsonc) {
    const before = untrack(source)
    const name = untrack(selected)
    if (
      before &&
      file.source !== before.source &&
      name &&
      !untrack(edits)?.sameTransitions(before, file, name)
    )
      resetTransitions(value => value + 1)
    setSource(file)
  }

  // The controller's file, read again whenever the entity reloads (an undo, an edit elsewhere).
  let shown: string | null = null
  createEffect(
    () => [current(), exposed().entity()] as const,
    ([id]) => {
      if (id !== shown) {
        shown = id
        setWriteError(null)
        setSource(null)
        setPath(null)
        setSelected(null)
      }
      if (!id) return
      let alive = true
      void (async () => {
        const file = await exposed().controllerFile(id)
        if (!alive) return
        if (!file) {
          setError(`No file declares ${id}.`)
          return
        }
        try {
          const text = await exposed().readProjectText(file)
          if (!alive) return
          setPath(file)
          showFile(new Jsonc(text))
          setError(null)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      })()
      return () => {
        alive = false
      }
    }
  )

  /** Apply an edit to the controller file, save it and run the entity again. */
  const apply = async (
    edit: (controller: Edits, text: Jsonc) => Jsonc | null,
    transition?: TransitionEdit & { from: string }
  ) => {
    const file = path()
    const id = current()
    const controller = edits()
    const before = source()
    if (!file || !controller || !before) return
    // Reflect the edit before another input or click can target the old field or row.
    setWriteError(null)
    const preview = edit(controller, before)
    if (preview === null) {
      setError('That change does not fit the controller as it is now.')
      return
    }
    const revision = transitionRevision()
    const reorder = (keys: object[]) => setOrder({ name: transition!.from, revision, keys })
    if (transition?.order && preview !== before) reorder(transition.order.after)
    setSource(preview)
    const visible = () => file === path() && id === current() && source() === preview
    let applied = preview
    let original = before.source
    try {
      // An earlier queued edit or another editor may have changed the file.
      await exposed().writeProjectText(file, text => {
        if (text === before.source) return preview.source
        const now = new Jsonc(text)
        original = text
        // A queued undo can put a different transition at the same index.
        if (transition && !controller.sameTransitions(before, now, transition.from))
          throw new Error('The transition changed before it could be edited.')
        const next = edit(controller, now)
        if (next === null) throw new Error('That change does not fit the controller as it is now.')
        applied = next
        return next.source
      })
    } catch (cause) {
      if (file === path() && id === current())
        setWriteError(cause instanceof Error ? cause.message : String(cause))
      if (!visible()) return
      // More than one optimistic write may have failed before reaching its updater.
      const saved = await exposed()
        .readProjectText(file)
        .catch(() => original)
      if (!visible()) return
      if (saved === before.source) {
        if (transition?.order) reorder(transition.order.before)
        setSource(before)
      } else showFile(new Jsonc(saved))
      return
    }
    if (!visible()) return
    showFile(applied)
    setError(null)
    try {
      await exposed().reloadEntity()
    } catch (cause) {
      if (file === path() && id === current())
        setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  let inspector: HTMLElement | undefined
  const selectedState = () => graph()?.states.find(state => state.name === selected()) ?? null
  const saveLayout = (layout: Positions) => {
    const id = untrack(current)
    if (!id) return
    setLayouts({ ...untrack(layouts), [id]: layout })
    if (exposed().canWriteProject())
      // Arranging the graph is not an edit to undo.
      void exposed()
        .updateProjectSidecar(
          LAYOUT_FILE,
          text =>
            `${JSON.stringify({ version: 1, layouts: { ...readLayouts(text), [id]: layout } }, null, 2)}\n`
        )
        .catch(() => undefined)
  }
  const canvas = new ControllerCanvas({
    edit: (edit, from) => void apply(edit, from === undefined ? undefined : { from }),
    moved: saveLayout,
    select: name => {
      // The canvas selects on pointer-down, before the browser blurs the field.
      const active = inspector?.ownerDocument.activeElement
      if (active instanceof HTMLElement && inspector?.contains(active)) active.blur()
      setSelected(name)
    }
  })
  onCleanup(() => canvas.dispose())
  createEffect(
    () => [graph(), layouts()[current() ?? '']] as const,
    ([value, saved]) => canvas.show(value, saved ?? {})
  )
  createEffect(live, ({ state, transitions }) => canvas.setLive(state, transitions))
  const canEdit = () => !!source() && exposed().canWriteProject()
  createEffect(canEdit, value => canvas.setReadonly(!value))
  // The picked state edits in a panel beside its card, not in a column of the dock.
  const popover = createDockPopover({
    pick: () => selectedState()?.name ?? null,
    selected: () => canvas.selectedRect(),
    pickable: '[role="application"]'
  })

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <Show
        when={controllerIds().length}
        fallback={
          <div class="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-4 text-center">
            <Icon name="workflow" size="md" class="text-[var(--salp-text-dimmed)]" />
            <p class="text-2xs text-[var(--salp-text-muted)]">
              No client entity shows this model, or it runs no animation controllers.
            </p>
          </div>
        }
      >
        <div class="flex items-center gap-1 border-b border-[var(--salp-border)] px-2 py-1">
          <Show when={props.controller === undefined} fallback={<span class="min-w-0 flex-1" />}>
            <Select
              ariaLabel="Animation controller"
              class="min-w-0 max-w-80 flex-1"
              size="xs"
              value={current()}
              options={controllerIds().map(id => ({
                value: id,
                label: id.replace(/^controller\.animation\./, '')
              }))}
              onValueChange={id => setControllerId(id)}
            />
          </Show>
          <Button
            label="Add state"
            icon="plus"
            size="xs"
            variant="soft"
            disabled={!canEdit()}
            onClick={() => canvas.addState()}
          />
          <span class="ms-auto text-3xs text-[var(--salp-text-dimmed)]">
            Drag from the pin beside a name to add a transition
          </span>
        </div>
        <Show when={writeError() ?? error()}>
          {message => <p class="px-2 py-1 text-3xs text-[var(--salp-danger)]">{message()}</p>}
        </Show>
        <div ref={popover.root} class="flex min-h-0 flex-1" onClick={popover.onClick}>
          <CanvasMount canvas={canvas} />
          <Show when={selectedState()}>
            {state => (
              <DockPopover popover={popover} ariaLabel="State editor">
                <StateInspector
                  ref={element => {
                    inspector = element
                  }}
                  state={state()}
                  states={graph()?.states.map(entry => entry.name) ?? []}
                  initial={graph()?.initial === state().name}
                  live={live().state === state().name ? live().transitions : null}
                  transitionRevision={transitionRevision()}
                  order={order()}
                  onEdit={(edit, transition) => {
                    const name = state().name
                    void apply(
                      (controller, text) => edit(controller, text, name),
                      transition && { from: name, ...transition }
                    )
                  }}
                  onRenamed={setSelected}
                  onRemove={() => canvas.remove()}
                />
              </DockPopover>
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}

/** The canvas draws itself. It only needs a place, which comes and goes with the controllers. */
function CanvasMount(props: { canvas: ControllerCanvas }) {
  let place!: HTMLDivElement
  onSettled(() => {
    const { view } = props.canvas
    place.append(view.element)
    view.measure()
  })
  return (
    <div ref={place} class="min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--salp-graph-canvas)]" />
  )
}

type Edits = ReturnType<typeof controllerEdits>

function StateInspector(props: {
  ref: (element: HTMLElement) => void
  state: ControllerState
  states: string[]
  initial: boolean
  live: TransitionInspection[] | null
  transitionRevision: number
  order?: TransitionOrder
  onEdit: (
    edit: (edits: Edits, text: Jsonc, state: string) => Jsonc | null,
    transition?: TransitionEdit
  ) => void
  onRenamed: (name: string) => void
  onRemove: () => void
}) {
  const [name, setName] = createSignal(untrack(() => props.state.name))
  // Keep only unsubmitted typing. After blur the file owns the value, including undo.
  const [animations, setAnimations] = createSignal<string | null>(null)
  const [entry, setEntry] = createSignal<string | null>(null)
  const [exit, setExit] = createSignal<string | null>(null)
  // Local moves and removals carry their inputs with them, including on rollback.
  // An external edit to this transition list invalidates those identities.
  const transitionKeys = createMemo<TransitionOrder & { local?: TransitionOrder }>(previous => {
    const { name, transitions } = props.state
    const revision = props.transitionRevision
    const local = props.order
    const current =
      local?.name === name && (local !== previous?.local || previous?.name !== name)
        ? local
        : previous
    const keys = current?.name === name && current.revision === revision ? current.keys : []
    return { name, revision, local, keys: transitions.map((_, i) => keys[i] ?? {}) }
  })
  const [newTarget, setNewTarget] = createSignal<string | null>(null)
  createEffect(
    () => props.state.name,
    (state, previous) => {
      if (state === previous) return
      setName(state)
      setAnimations(null)
      setEntry(null)
      setExit(null)
    },
    { defer: true }
  )
  const lines = (text: string) =>
    text
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
  return (
    <aside
      ref={props.ref}
      aria-label={`State ${props.state.name}`}
      class="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto p-3"
    >
      <div class="flex items-center gap-1">
        <Input
          ariaLabel="State name"
          class="min-w-0 flex-1"
          size="xs"
          value={name()}
          onValueChange={setName}
          inputProps={{
            onBlur: () => {
              const next = name().trim()
              if (next && next !== props.state.name) {
                props.onEdit((edits, text, state) => edits.renameState(text, state, next))
                props.onRenamed(next)
              }
            }
          }}
        />
        <Show
          when={props.initial}
          fallback={
            <Button
              label="Make initial"
              size="xs"
              variant="soft"
              onClick={() =>
                props.onEdit((edits, text, state) => edits.setInitialState(text, state))
              }
            />
          }
        >
          <Badge label="Initial" size="xs" tone="primary" />
        </Show>
        <ToolbarButton
          label={`Remove state ${props.state.name}`}
          tooltip="Remove"
          icon="trash-2"
          size="xs"
          tone="danger"
          onClick={props.onRemove}
        />
      </div>
      <Textarea
        label="Animations"
        description="One per line; add a weight after a colon: walk: query.modified_move_speed"
        size="xs"
        rows={3}
        value={animations() ?? animationLines(props.state)}
        onValueChange={setAnimations}
        inputProps={{
          onBlur: () => {
            const value = animations()
            setAnimations(null)
            if (value !== null && value !== animationLines(props.state))
              props.onEdit((edits, text, state) =>
                edits.setStateAnimations(text, state, parseAnimationLines(value))
              )
          }
        }}
      />
      <section aria-label="Transitions" class="flex flex-col gap-1">
        <span class="text-2xs font-medium text-[var(--salp-text-muted)]">
          Transitions, tried in order
        </span>
        <For each={transitionKeys().keys}>
          {(_key, index) => {
            const transition = () => props.state.transitions[index()]!
            function edit(
              change: (edits: Edits, text: Jsonc, state: string, at: number) => Jsonc | null,
              order?: TransitionEdit['order']
            ) {
              const at = index()
              props.onEdit((edits, text, state) => change(edits, text, state, at), { order })
            }
            function changeOrder(delta?: -1 | 1) {
              const original = transitionKeys().keys
              const keys = original.filter(key => key !== _key)
              if (delta) keys.splice(index() + delta, 0, _key)
              edit(
                (edits, text, state, at) =>
                  delta
                    ? edits.moveTransition(text, state, at, delta)
                    : edits.removeTransition(text, state, at),
                { before: original, after: keys }
              )
            }
            return (
              <TransitionRow
                target={transition().target}
                condition={transition().condition}
                value={props.live?.[index()]?.value}
                first={index() === 0}
                last={index() === props.state.transitions.length - 1}
                onCondition={condition =>
                  edit((edits, text, state, at) =>
                    edits.setTransitionCondition(text, state, at, condition)
                  )
                }
                onMove={changeOrder}
                onRemove={() => changeOrder()}
              />
            )
          }}
        </For>
        <div class="flex items-center gap-1">
          <Select
            ariaLabel="New transition target"
            class="min-w-0 flex-1"
            size="xs"
            placeholder="Add transition to…"
            value={newTarget()}
            options={props.states.map(state => ({ value: state, label: state }))}
            onValueChange={setNewTarget}
          />
          <Button
            label="Add"
            size="xs"
            variant="soft"
            disabled={!newTarget()}
            onClick={() => {
              const target = newTarget()
              if (target)
                props.onEdit((edits, text, state) => edits.addTransition(text, state, target))
              setNewTarget(null)
            }}
          />
        </div>
      </section>
      <NumberScrubField
        label="Blend out"
        ariaLabel="Blend transition seconds"
        value={typeof props.state.blend === 'number' ? props.state.blend : 0}
        step={0.05}
        min={0}
        digits={2}
        unit="s"
        onValueChange={seconds =>
          props.onEdit((edits, text, state) =>
            edits.setBlendTransition(text, state, seconds || null)
          )
        }
      />
      <Textarea
        label="On entry"
        size="xs"
        rows={2}
        value={entry() ?? props.state.onEntry.join('\n')}
        onValueChange={setEntry}
        inputProps={{
          onBlur: () => {
            const value = entry()
            setEntry(null)
            if (value !== null && value !== props.state.onEntry.join('\n'))
              props.onEdit((edits, text, state) =>
                edits.setStateScript(text, state, 'on_entry', lines(value))
              )
          }
        }}
      />
      <Textarea
        label="On exit"
        size="xs"
        rows={2}
        value={exit() ?? props.state.onExit.join('\n')}
        onValueChange={setExit}
        inputProps={{
          onBlur: () => {
            const value = exit()
            setExit(null)
            if (value !== null && value !== props.state.onExit.join('\n'))
              props.onEdit((edits, text, state) =>
                edits.setStateScript(text, state, 'on_exit', lines(value))
              )
          }
        }}
      />
    </aside>
  )
}

function TransitionRow(props: {
  target: string
  condition: string
  value: number | null | undefined
  first: boolean
  last: boolean
  onCondition: (condition: string) => void
  onMove: (delta: -1 | 1) => void
  onRemove: () => void
}) {
  const [draft, setDraft] = createSignal<string | null>(null)
  return (
    <div class="flex min-w-0 flex-col gap-0.5 rounded border border-[var(--salp-border)] p-1">
      <div class="flex items-center gap-1">
        <span class="min-w-0 flex-1 truncate text-2xs">→ {props.target}</span>
        <Show when={props.value !== undefined}>
          <Badge
            label={props.value === null ? 'error' : props.value !== 0 ? 'true' : 'false'}
            size="xs"
            variant="soft"
            tone={props.value === null ? 'danger' : props.value !== 0 ? 'success' : 'default'}
          />
        </Show>
        <ToolbarButton
          label={`Try ${props.target} earlier`}
          tooltip="Earlier"
          icon="arrow-up"
          size="xs"
          disabled={props.first}
          onClick={() => props.onMove(-1)}
        />
        <ToolbarButton
          label={`Try ${props.target} later`}
          tooltip="Later"
          icon="arrow-down"
          size="xs"
          disabled={props.last}
          onClick={() => props.onMove(1)}
        />
        <ToolbarButton
          label={`Remove transition to ${props.target}`}
          tooltip="Remove"
          icon="trash-2"
          size="xs"
          tone="danger"
          onClick={props.onRemove}
        />
      </div>
      <Input
        ariaLabel={`Condition for ${props.target}`}
        size="xs"
        value={draft() ?? props.condition}
        onValueChange={setDraft}
        inputProps={{
          onBlur: () => {
            const value = draft()
            setDraft(null)
            if (value !== null && value !== props.condition) props.onCondition(value)
          }
        }}
      />
    </div>
  )
}
