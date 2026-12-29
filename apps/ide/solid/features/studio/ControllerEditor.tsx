import { StateAnimations } from './StateAnimations'
import { BlendCurve } from './BlendCurve'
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
  InspectorSection,
  TabsRoot,
  TabList,
  TabTrigger,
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
    .map(entry =>
      entry.weight === null
        ? entry.name
        : `${entry.grouped ? '+ ' : ''}${entry.name}: ${entry.weight}`
    )
    .join('\n')
}

function parseAnimationLines(text: string) {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const grouped = line.startsWith('+ ')
      if (grouped) line = line.slice(2).trim()
      const separator = line.indexOf(':')
      return separator < 0
        ? { name: line, weight: null, grouped }
        : {
            grouped,
            name: line.slice(0, separator).trim(),
            weight: line.slice(separator + 1).trim() || null
          }
    })
}

/** The state machine shared by Model Studio's live entity and Flow's source document. */
export function ControllerEditor(props: {
  graph: ControllerGraph | null
  docked?: boolean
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
  // Reframe once when the inspector takes space, preserving manual zoom between picks.
  createEffect(
    () => !!props.docked && !!selectedState(),
    () => {
      canvas.view.measure()
      canvas.view.fit(false, false, canvas.view.startScale)
    },
    { defer: true }
  )
  const popover = createDockPopover({
    pick: () => selectedState()?.name ?? null,
    selected: () => canvas.selectedRect(),
    pickable: '[role="application"]'
  })

  const inspectorContents = () => {
    return (
      <Show when={selectedState()}>
        {state => (
          <div class="flex min-h-0 min-w-0 flex-1 flex-col">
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
              docked={props.docked}
              onClose={() => canvas.clearSelection()}
              locked={!canEdit()}
              server={props.server}
              openAnimation={props.openAnimation}
              onRemove={() => canvas.remove()}
            />
          </div>
        )}
      </Show>
    )
  }
  return (
    <>
      <div class="@container flex items-center gap-1 border-b border-[var(--salp-border)] px-3 py-1.5">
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
        <span class="ms-auto hidden text-3xs text-[var(--salp-text-dimmed)] @3xl:block">
          Drag from the pin beside a name to add a transition
        </span>

        <ToolbarButton
          icon="scan"
          size="xs"
          label="Show everything"
          onClick={() => canvas.view.fit()}
        />
      </div>
      <div ref={popover.root} class="@container flex min-h-0 flex-1" onClick={popover.onClick}>
        <div class="flex min-h-0 w-full flex-col @3xl:flex-row">
          <CanvasMount canvas={canvas} />
          <Show when={selectedState()}>
            <Show
              when={props.docked}
              fallback={
                <DockPopover popover={popover} ariaLabel="State editor">
                  {inspectorContents()}
                </DockPopover>
              }
            >
              <div class="flex h-[54%] min-h-0 min-w-0 shrink-0 flex-col border-t border-[var(--salp-border)] @3xl:h-auto @3xl:w-[min(44%,24rem)] @3xl:border-t-0 @3xl:border-l">
                {inspectorContents()}
              </div>
            </Show>
          </Show>
        </div>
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
  docked?: boolean
  onClose: () => void
  locked: boolean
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
  const [section, setSection] = createSignal('State')
  const [bulk, setBulk] = createSignal(false)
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
      setNewTarget(null)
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
      class="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div class="flex shrink-0 items-center gap-1 px-3 pt-3 pb-2">
        <Input
          disabled={props.locked}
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
              disabled={props.locked}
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
          disabled={props.locked}
          label={`Remove state ${props.state.name}`}
          tooltip="Remove"
          icon="trash-2"
          size="xs"
          tone="danger"
          onClick={props.onRemove}
        />
        <Show when={props.docked}>
          <ToolbarButton size="xs" label="Close inspector" icon="x" onClick={props.onClose} />
        </Show>
      </div>
      <Show when={props.docked}>
        <TabsRoot class="shrink-0 px-3 pb-2" value={section()} onValueChange={setSection}>
          <TabList ariaLabel="State properties" variant="panel" size="sm">
            <For each={props.server ? ['State', 'Scripts'] : ['State', 'Blend', 'Scripts']}>
              {tab => (
                <TabTrigger class="flex-1" value={tab}>
                  {tab}
                </TabTrigger>
              )}
            </For>
          </TabList>
        </TabsRoot>
      </Show>
      <fieldset
        disabled={props.locked}
        class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3 [&>*]:shrink-0"
      >
        <Show when={!props.docked || section() === 'State'}>
          <InspectorSection
            label="Animations"
            class="-mx-3"
            density="dense"
            actions={
              <Show when={props.docked}>
                <ToolbarButton
                  size="xs"
                  icon={bulk() ? 'list' : 'file-pen'}
                  label={bulk() ? 'Show rows' : 'Edit as text'}
                  onClick={() => setBulk(!bulk())}
                />
              </Show>
            }
          >
            <Show
              when={!props.docked || bulk()}
              fallback={
                <StateAnimations
                  rows={props.state.animations}
                  open={props.openAnimation}
                  change={rows =>
                    props.onEdit((edits, text, state) =>
                      edits.setStateAnimations(text, state, rows)
                    )
                  }
                />
              }
            >
              <Textarea
                label="Animations"
                description="Use walk: query.modified_move_speed for a weight. Start the next line with + and a space to group weights."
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
            </Show>
          </InspectorSection>
          <InspectorSection label="Transitions" class="-mx-3" density="dense">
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
          </InspectorSection>
        </Show>
        <Show when={!props.server && (!props.docked || section() === 'Blend')}>
          <Show
            when={
              props.state.blend && typeof props.state.blend === 'object' ? props.state.blend : null
            }
            fallback={
              <>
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
                <Button
                  size="xs"
                  label="Use blend curve"
                  onClick={() =>
                    props.onEdit((edits, text, state) => edits.startBlendCurve(text, state))
                  }
                />
              </>
            }
          >
            {curve => (
              <BlendCurve
                locked={props.locked}
                curve={curve()}
                name={props.state.name}
                edit={change =>
                  props.onEdit((edits, text, state) => edits.editBlendPoint(text, state, change))
                }
                linear={seconds =>
                  props.onEdit((edits, text, state) =>
                    edits.setBlendTransition(text, state, seconds)
                  )
                }
              />
            )}
          </Show>
        </Show>
        <Show when={!props.docked || section() === 'Scripts'}>
          <Textarea
            description={
              props.server ? 'One command or event per line' : 'One Molang expression per line'
            }
            label="On entry"
            size="xs"
            rows={props.docked ? 4 : 2}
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
            rows={props.docked ? 4 : 2}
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
        </Show>
      </fieldset>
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
