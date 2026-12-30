import { ServerTimeline } from './ServerTimeline'
import { createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import { Button, Input, Select, ToolbarButton } from '@salpland/ui'
import { changesTo } from '@salpland/pegea/document'
import { controllerEdits } from '@salpland/editor-model'
import { appendJsoncObjectProperty, jsoncObjectKeys, jsoncValueKind } from '@salpland/json-source'
import type { DocumentResource } from '../../../app/workbench/resources/editorResources'
import type { ModelPreviewContext } from '../../../app/shared/preview/previewContext'
import type { ControllerSide } from '../../../app/features/flow/controllerFiles'
import { controllerLinks, type ControllerLink } from '../../../app/features/flow/controllerLinks'
import { readLayouts, writeLayout } from '../../../app/features/shared/controllerLayout'
import { ControllerEditor, type TransitionOrder } from '../studio/ControllerEditor'

export interface ControllerFlowModel {
  source: DocumentResource<unknown>
  layout?: DocumentResource<unknown>
  side: ControllerSide | 'timeline'
  controllerFocus?: { id: string }
  readonly: boolean
  project?: ModelPreviewContext | null
  openSource(): void
  openFile(link: ControllerLink): void
  focus?: () => void
}

const ROOT = 'animation_controllers'
export function ControllerFlow(props: { model: ControllerFlowModel }) {
  const model = untrack(() => props.model)
  const { document } = model.source
  const [revision, setRevision] = createSignal(document.version)
  onCleanup(document.subscribe(() => setRevision(document.version)))
  const text = createMemo(() => {
    revision()
    return document.text.toString()
  })
  const focus = createMemo(() => model.controllerFocus)
  const [chosen, choose] = createSignal<string | null>(() => focus()?.id ?? null)

  const timeline = model.side === 'timeline'
  const ids = createMemo(() => jsoncObjectKeys(text(), timeline ? '/animations' : '/' + ROOT))
  const current = createMemo(() => (ids().includes(chosen() ?? '') ? chosen() : (ids()[0] ?? null)))
  const [error, setError] = createSignal<string | null>(() => (current(), null))
  const [selected, select] = createSignal<string | null>(() => (current(), null))
  const [order, setOrder] = createSignal<TransitionOrder>()
  const edits = createMemo(() => controllerEdits(ROOT, current() ?? ''))
  const problem = createMemo(() =>
    timeline
      ? null
      : jsoncValueKind(text(), '/' + ROOT) !== 'object'
        ? 'Expected an animation_controllers object in valid JSON or JSONC.'
        : current()
          ? edits().problem(text())
          : null
  )
  if (timeline)
    return (
      <ServerTimeline
        model={model}
        text={text()}
        ids={ids()}
        current={current()}
        choose={choose}
        apply={apply}
      />
    )
  const layout = model.layout!
  const graph = createMemo(() => (current() && !problem() ? edits().read(text()) : null))
  const warning = createMemo(() => {
    const data = graph()
    if (!data) return null
    if (!data.states.length) return 'Add a state to start this controller.'
    const names = new Set(data.states.map(state => state.name))
    if (!names.has(data.initial)) return 'Missing initial state ' + data.initial
    for (const state of data.states)
      for (const { target } of state.transitions)
        if (!names.has(target)) return 'Missing transition target ' + target + ' in ' + state.name
    return null
  })
  const layouts = createMemo(() => readLayouts(layout.source.value))
  const layoutKey = () => (model.side === 'client' ? current()! : 'server:' + current())
  const [links, setLinks] = createSignal<ControllerLink[]>(() => (current(), []))
  let request = 0
  onCleanup(() => {
    request++
    model.focus = undefined
  })
  async function navigate(animation?: string) {
    const project = model.project
    const id = current()
    if (!project || !id || model.side === 'timeline') return
    const token = ++request
    const version = document.version
    setLinks([])
    setError(null)
    try {
      const targets = await controllerLinks(project, model.side, id, animation)
      if (
        token !== request ||
        document.version !== version ||
        current() !== id ||
        project !== model.project
      )
        return
      if (targets.length === 1) model.openFile(targets[0]!)
      else if (targets.length) setLinks(targets)
      else setError('No project definition found for ' + (animation ?? id) + '.')
    } catch (cause) {
      if (token === request && current() === id) setError(String(cause))
    }
  }
  function apply(next: string | null) {
    if (model.readonly || problem() || document.version !== revision()) return false
    if (next === null) {
      setError('That change does not fit the current controller.')
      return false
    }
    setError(null)
    return document.edit({ changes: changesTo(document.text, next) })
  }
  const [draft, setDraft] = createSignal<string | null>(() => (current(), null))
  const startController = () => {
    let n = 1
    while (ids().includes('controller.animation.new_' + n)) n++
    setDraft('controller.animation.new_' + n)
  }
  const addController = () => {
    const name = draft()?.trim()
    if (!name || !/^controller\.animation\..+/.test(name) || ids().includes(name)) {
      setError('Use a unique name starting with controller.animation.')
      return
    }
    if (
      apply(
        appendJsoncObjectProperty(text(), '/' + ROOT, name, {
          initial_state: 'default',
          states: { default: {} }
        })
      )
    ) {
      choose(name)
      setDraft(null)
      setLinks([])
    }
  }
  return (
    <div class="@container flex h-full min-h-0 min-w-0 flex-col bg-[var(--salp-surface)] text-[var(--salp-text)]">
      <div class="flex items-center gap-2 border-b border-[var(--salp-border)] px-3 py-2">
        <span class="text-xs">{model.side === 'client' ? 'Client' : 'Server'}</span>
        <Select
          ariaLabel="Animation controller"
          class="min-w-0 max-w-80 flex-1"
          size="xs"
          value={current()}
          options={ids().map(id => ({ value: id, label: id }))}
          onValueChange={id => {
            request++
            setLinks([])
            setError(null)
            choose(id)
          }}
        />
        <Button
          label="Add controller"
          icon="plus"
          size="xs"
          disabled={model.readonly || !!problem()}
          onClick={startController}
        />
        <span class="ms-auto" />
        <Show when={model.project && current()}>
          <span class="@2xl:hidden">
            <ToolbarButton
              size="xs"
              icon={model.side === 'client' ? 'box' : 'external-link'}
              label={model.side === 'client' ? 'Preview in Model Studio' : 'Open entity'}
              tooltip={model.side === 'client' ? 'Preview' : 'Open entity'}
              onClick={() => void navigate()}
            />
          </span>
          <span class="hidden @2xl:inline-flex">
            <Button
              size="xs"
              label={model.side === 'client' ? 'Preview in Model Studio' : 'Open entity'}
              onClick={() => void navigate()}
            />
          </span>
        </Show>
        <ToolbarButton
          size="xs"
          icon="file-code"
          label="Text editor"
          onClick={() => model.openSource()}
        />
      </div>
      <Show when={draft() !== null}>
        <form
          class="flex items-center gap-1 px-2 py-1"
          onSubmit={event => {
            event.preventDefault()
            addController()
          }}
        >
          <Input
            size="xs"
            class="min-w-0 flex-1"
            ariaLabel="Controller name"
            value={draft() ?? ''}
            onValueChange={setDraft}
          />
          <Button size="xs" label="Create" onClick={addController} />
          <Button
            size="xs"
            label="Cancel"
            onClick={() => {
              setDraft(null)
              setError(null)
            }}
          />
        </form>
      </Show>
      <Show
        when={
          problem() ??
          error() ??
          warning() ??
          (!layouts() ? 'Invalid controller layout. Positions cannot be saved.' : null)
        }
      >
        {message => (
          <p role="status" class="px-2 py-1 text-xs text-[var(--salp-warning)]">
            {message()}
          </p>
        )}
      </Show>
      <For each={links()}>
        {link => <Button label={link.path} size="xs" onClick={() => model.openFile(link)} />}
      </For>
      <Show when={current() && !problem() ? current() : null} keyed>
        {_id => (
          <ControllerEditor
            docked
            graph={graph()}
            selected={selected()}
            onSelect={select}
            server={model.side === 'server'}
            canEdit={!model.readonly}
            positions={layouts()?.[layoutKey()] ?? {}}
            onMountCanvas={canvas => {
              model.focus = () => canvas.view.element.focus()
            }}
            openAnimation={model.project ? name => void navigate(name) : undefined}
            onMove={positions => {
              const key = layoutKey()
              if (model.readonly || !layouts()) return
              void layout
                .transform(source => writeLayout(source, key, positions), { addHistory: false })
                .then(
                  saved => {
                    if (!saved && layoutKey() === key)
                      setError('Could not save controller positions.')
                  },
                  cause => {
                    if (layoutKey() === key) setError(String(cause))
                  }
                )
            }}
            revision={revision()}
            order={order()}
            onEdit={(edit, transition) => {
              const next = edit(edits(), text())
              if (apply(next) && transition?.order)
                setOrder({
                  name: transition.from,
                  revision: document.version,
                  keys: transition.order.after
                })
            }}
          />
        )}
      </Show>
    </div>
  )
}
