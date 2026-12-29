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
  Input,
  NumberScrubField,
  Select,
  Textarea,
  ToolbarButton
} from '@salpland/ui'
import {
  type controllerEdits,
  type ControllerGraph,
  type ControllerState
} from '@salpland/editor-model'
import type { TransitionInspection } from '@salpland/model-viewer/core'
import { ControllerCanvas, type Positions } from '../../../app/features/shared/controllerCanvas'
export type TransitionOrder = { name: string; revision: number; keys: object[] }
export type TransitionEdit = { order?: { before: object[]; after: object[] } }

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

/** The state machine shared by Model Studio's live entity and Flow's source document. */
export function ControllerEditor(props: {
  graph: ControllerGraph | null
  onMountCanvas?: (canvas: ControllerCanvas) => void
  positions: Positions
  onMove: (positions: Positions) => void
  selected: string | null
  onSelect: (name: string | null) => void
  live?: { state: string | null; transitions: TransitionInspection[] }
  canEdit: boolean
  server?: boolean
  onEdit: (
    edit: (controller: Edits, text: string) => string | null,
    transition?: TransitionEdit & { from: string }
  ) => void
  revision: number
  order?: TransitionOrder
  openAnimation?: (name: string) => void
}) {
  let inspector: HTMLElement | undefined
  const byName = createMemo(() => new Map(props.graph?.states.map(state => [state.name, state])))
  const selectedState = () => byName().get(props.selected ?? '') ?? null
  const canvas = new ControllerCanvas({
    edit: (edit, from) => props.onEdit(edit, from === undefined ? undefined : { from }),
    moved: positions => props.onMove(positions),
    select: name => {
      // The canvas selects on pointer-down, before the browser blurs the field.
      const active = inspector?.ownerDocument.activeElement
      if (active instanceof HTMLElement && inspector?.contains(active)) active.blur()
      props.onSelect(name)
    }
  })
  onSettled(() => props.onMountCanvas?.(canvas))
  onCleanup(() => canvas.dispose())
  createEffect(
    () => [props.graph, props.positions] as const,
    ([value, saved]) => canvas.show(value, saved ?? {})
  )
  createEffect(
    () => props.live,
    value => canvas.setLive(value?.state ?? null, value?.transitions ?? [])
  )
  const canEdit = () => props.canEdit
  createEffect(canEdit, value => canvas.setReadonly(!value))
  // The picked state edits in a panel beside its card, not in a column of the dock.
  const popover = createDockPopover({
    pick: () => selectedState()?.name ?? null,
    selected: () => canvas.selectedRect(),
    pickable: '[role="application"]'
  })

  return (
    <>
      <div class="flex items-center gap-1 border-b border-[var(--salp-border)] px-2 py-1">
        <Select
          size="xs"
          class="min-w-0 max-w-48 flex-1"
          ariaLabel="Go to state"
          placeholder="Go to state…"
          value={props.selected}
          options={Array.from(byName().keys(), value => ({ value, label: value }))}
          onValueChange={name => {
            if (name !== null) canvas.focusState(name)
          }}
        />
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

        <ToolbarButton
          icon="scan"
          size="xs"
          label="Show everything"
          onClick={() => canvas.view.fit()}
        />
      </div>
      <div ref={popover.root} class="flex min-h-0 flex-1" onClick={popover.onClick}>
        <CanvasMount canvas={canvas} />
        <Show when={selectedState()}>
          {state => (
            <DockPopover popover={popover} ariaLabel="State editor">
              <fieldset disabled={!canEdit()} class="flex min-h-0 flex-col">
                <StateInspector
                  ref={element => {
                    inspector = element
                  }}
                  state={state()}
                  states={props.graph?.states.map(entry => entry.name) ?? []}
                  initial={props.graph?.initial === state().name}
                  live={props.live?.state === state().name ? props.live!.transitions : null}
                  transitionRevision={props.revision}
                  order={props.order}
                  onEdit={(edit, transition) => {
                    const name = state().name
                    props.onEdit(
                      (controller, text) => edit(controller, text, name),
                      transition && { from: name, ...transition }
                    )
                  }}
                  onRenamed={name => props.onSelect(name)}
                  server={props.server}
                  openAnimation={props.openAnimation}
                  onRemove={() => canvas.remove()}
                />
              </fieldset>
            </DockPopover>
          )}
        </Show>
      </div>
    </>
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
  server?: boolean
  openAnimation?: (name: string) => void
  states: string[]
  initial: boolean
  live: TransitionInspection[] | null
  transitionRevision: number
  order?: TransitionOrder
  onEdit: (
    edit: (edits: Edits, text: string, state: string) => string | null,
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
        description="One per line. For a weight, use walk: query.modified_move_speed"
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
      <Show when={props.openAnimation}>
        <For each={props.state.animations}>
          {animation => (
            <Button
              size="xs"
              variant="ghost"
              icon="arrow-up-right"
              label={`Open ${animation.name}`}
              onClick={() => props.openAnimation?.(animation.name)}
            />
          )}
        </For>
      </Show>
      <section aria-label="Transitions" class="flex flex-col gap-1">
        <span class="text-2xs font-medium text-[var(--salp-text-muted)]">
          Transitions, tried in order
        </span>
        <For each={transitionKeys().keys}>
          {(_key, index) => {
            const transition = () => props.state.transitions[index()]!
            function edit(
              change: (edits: Edits, text: string, state: string, at: number) => string | null,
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
      <Show
        when={
          !props.server && (props.state.blend === null || typeof props.state.blend === 'number')
        }
      >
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
      </Show>
      <Textarea
        description={
          props.server ? 'One command or event per line' : 'One Molang expression per line'
        }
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
