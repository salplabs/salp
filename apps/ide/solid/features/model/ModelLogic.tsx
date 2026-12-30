import { createEffect, createMemo, createSignal, Show, untrack } from 'solid-js'
import { Icon, Select } from '@salpland/ui'
import { controllerEdits } from '@salpland/editor-model'
import type { Positions } from '../../../app/features/shared/controllerCanvas'
import {
  ControllerEditor,
  type TransitionEdit,
  type TransitionOrder
} from '../studio/ControllerEditor'
import { createControllerInspection } from './controllerInspection'
import type { ModelPreviewController } from './useModelRuntime'
import {
  CONTROLLER_LAYOUT as LAYOUT_FILE,
  readLayouts,
  writeLayout,
  type Layouts
} from '../../../app/features/shared/controllerLayout'

const ROOT = 'animation_controllers'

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
  const [source, setSource] = createSignal<string | null>(null)
  const [writeError, setWriteError] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [layouts, setLayouts] = createSignal<Layouts>({})
  const live = createControllerInspection(exposed, current)
  const edits = createMemo(() => (current() ? controllerEdits(ROOT, current()!) : null))
  const problem = createMemo(() => (source() ? edits()?.problem(source()!) : null))
  const graph = createMemo(() => {
    const text = source()
    const edit = edits()
    return text && edit && !problem() ? edit.read(text) : null
  })

  // Read again when a file this tab edits changes: a revert puts the saved layout back.
  createEffect(
    () => exposed().filesRevision(),
    () => {
      let alive = true
      untrack(() => exposed().readProjectText(LAYOUT_FILE)).then(
        text => alive && setLayouts(readLayouts(text) ?? {}),
        () => undefined
      )
      return () => (alive = false)
    }
  )

  // The pending order belongs to the controller. An inspector can close and
  // reopen while the write is pending, including before a rollback.
  const [order, setOrder] = createSignal<TransitionOrder>()
  const [transitionRevision, resetTransitions] = createSignal(0)
  function showFile(text: string) {
    const before = untrack(source)
    const name = untrack(selected)
    if (before && text !== before && name && !untrack(edits)?.sameTransitions(before, text, name))
      resetTransitions(value => value + 1)
    setSource(text)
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
          showFile(text)
          setError(null)
        } catch (cause) {
          if (!alive) return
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
    edit: (controller: Edits, text: string) => string | null,
    transition?: TransitionEdit & { from: string }
  ) => {
    const file = path()
    const id = current()
    const controller = edits()
    const before = source()
    if (!file || !controller || !before || problem() || !exposed().canWriteProject()) return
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
    let original = before
    try {
      // An earlier queued edit or another editor may have changed the file.
      await exposed().writeProjectText(file, text => {
        if (text === before) return preview
        original = text
        // A queued undo can put a different transition at the same index.
        if (transition && !controller.sameTransitions(before, text, transition.from))
          throw new Error('The transition changed before it could be edited.')
        const next = edit(controller, text)
        if (next === null) throw new Error('That change does not fit the controller as it is now.')
        applied = next
        return next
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
      if (saved === before) {
        if (transition?.order) reorder(transition.order.before)
        setSource(saved)
      } else showFile(saved)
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

  const saveLayout = (layout: Positions) => {
    const id = untrack(current)
    if (!id) return
    setLayouts({ ...untrack(layouts), [id]: layout })
    if (exposed().canWriteProject())
      // Arranging the graph is not an edit to undo.
      void exposed()
        .updateProjectSidecar(LAYOUT_FILE, text => writeLayout(text, id, layout))
        .catch(cause => {
          if (current() === id) setWriteError(String(cause))
        })
  }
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
        <Show when={props.controller === undefined}>
          <div class="flex items-center gap-1 border-b border-[var(--salp-border)] px-2 py-1">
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
          </div>
        </Show>
        <Show when={writeError() ?? error() ?? problem()}>
          {message => <p class="px-2 py-1 text-3xs text-[var(--salp-danger)]">{message()}</p>}
        </Show>

        <ControllerEditor
          graph={graph()}
          positions={layouts()[current() ?? ''] ?? {}}
          onMove={saveLayout}
          selected={selected()}
          onSelect={setSelected}
          live={live()}
          canEdit={!!source() && !problem() && exposed().canWriteProject()}
          onEdit={apply}
          revision={transitionRevision()}
          order={order()}
        />
      </Show>
    </div>
  )
}

type Edits = ReturnType<typeof controllerEdits>
