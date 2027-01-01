import {
  action,
  createEffect,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  Loading,
  Show,
  untrack
} from 'solid-js'
import {
  Alert,
  Badge,
  Empty,
  LoadingState,
  ToggleButton,
  ToolbarButton,
  TooltipArea
} from '@salplabs/ui'
import type { GitConflictResolution, GitDiff, GitTextureDiff } from '@salplabs/ide-runtime/protocol'
import { selectablePatchHunks, type GitEditorContext } from '~/workbench/editor/gitDiffSelection'
import { useDocumentStudio } from '~/workbench/studio/ui/useDocumentStudio'
import type { DocumentStudioModel } from '~/workbench/studio/ui/documentStudio'
import { TextDiff } from '~/workbench/codeEditor/ui/TextDiff'
import { TextureComparison } from '~/workbench/preview/ui/TextureComparison'
import { PatchSelection } from './PatchSelection'
import { ConflictResolution } from './ConflictResolution'

type DiffProps = {
  context?: GitEditorContext | null
  path: string
  originalPath?: string | null
  patch: string
  original?: string | null
  modified?: string | null
  staged: boolean
  texture?: GitTextureDiff | null
}
type Snapshot = {
  input: DiffProps
  value: DiffProps & { conflict?: GitDiff['conflict'] }
  error: string | null
}

export function DiffEditor(props: { model: DocumentStudioModel<DiffProps> }) {
  return (
    <Errored
      fallback={error => (
        <Alert title="Diff unavailable" description={String(error())} tone="danger" />
      )}
    >
      <Loading fallback={<LoadingState label="Loading diff" variant="fill" />}>
        <DiffContent model={props.model} />
      </Loading>
    </Errored>
  )
}
function DiffContent(props: { model: DocumentStudioModel<DiffProps> }) {
  const model = createMemo(() => props.model)
  const feature = useDocumentStudio(untrack(model)),
    p = feature.props
  feature.connect({})
  const [refresh, setRefresh] = createSignal(0)
  const [split, setSplit] = createSignal(false)
  const [editing, setEditing] = createSignal<
    | {
        path: string
        context: GitEditorContext
        resource: import('~/workbench/resources/editorResources').DocumentResource
      }
    | undefined
  >(undefined)
  const [selecting, setSelecting] = createSignal(false)
  const [selected, setSelected] = createSignal(new Set<number>())
  const [busy, setBusy] = createOptimistic(false)
  const [operationError, setOperationError] = createSignal<string | null>(null)
  const input = createMemo(() => ({
    path: p.path,
    staged: p.staged,
    originalPath: p.originalPath,
    patch: p.patch,
    original: p.original,
    modified: p.modified,
    texture: p.texture,
    context: p.context
  }))
  const initial = untrack(input)
  const snapshot = createMemo<Snapshot>(
    async previous => {
      refresh()
      const value = input()
      if (!value.context) return { input: value, value, error: null }
      try {
        const diff = await value.context.git.diff(value.path, value.staged, value.originalPath)
        return { input: value, value: { ...value, ...diff, path: value.path }, error: null }
      } catch (error) {
        // A failed refresh must not replace the displayed patch with stale tab
        // props. Solid retains the previous async result; a new input gets its
        // own fallback and cannot inherit another file's comparison.
        return {
          input: value,
          value: previous.input === value ? previous.value : value,
          error: String(error)
        }
      }
    },
    { loadingValue: { input: initial, value: initial, error: null } }
  )
  const current = () => snapshot().value,
    conflict = () => current().conflict
  const editable = () =>
    !p.staged &&
    !conflict() &&
    !current().texture &&
    current().modified != null &&
    current().original != null &&
    !/^deleted file /m.test(current().patch) &&
    !!p.context?.editSource
  const resource = () => {
    const active = editing()
    return active && editable() && active.path === p.path && active.context === p.context
      ? active.resource
      : undefined
  }
  const edit = action(function* () {
    const context = p.context,
      path = p.path
    if (!context?.editSource || !editable() || busy()) return
    setBusy(true)
    setOperationError(null)
    try {
      const current = resource()
      if (current) {
        const ok: boolean = yield current.save()
        if (!ok && current.snapshot().dirty) throw new Error('Could not save this file.')
        if (feature.current()) {
          yield context.changed(false)
          setRefresh(n => n + 1)
        }
      } else {
        const opened: Awaited<ReturnType<typeof context.editSource>> =
          yield context.editSource(path)
        if (!opened) throw new Error('This file cannot be edited.')
        if (feature.current()) setEditing({ context, path, resource: opened })
      }
    } catch (error) {
      if (feature.current()) setOperationError(String(error))
    } finally {
      if (feature.current()) setBusy(false)
    }
  })
  const hunks = createMemo(() => (conflict() ? [] : selectablePatchHunks(current().patch)))
  createEffect(
    () => [current().patch, conflict()] as const,
    () => {
      setSelected(new Set<number>())
      setSelecting(false)
    }
  )
  const run = action(function* (
    operation: (context: GitEditorContext, captured: ReturnType<typeof input>) => Promise<unknown>,
    worktree = false
  ) {
    const captured = input(),
      context = captured.context
    if (!context || busy() || !feature.current()) return
    setBusy(true)
    setOperationError(null)
    try {
      const execute = async () => {
        if (feature.current()) await operation(context, captured)
      }
      if (worktree) {
        const allowed: boolean = yield context.guard(execute)
        if (!allowed) return
      } else yield execute()
      if (!feature.current()) return
      yield context.changed(worktree)
      if (feature.current()) setRefresh(value => value + 1)
    } catch (error) {
      if (feature.current()) setOperationError(String(error))
    } finally {
      setBusy(false)
    }
  })
  const resolve = (resolution: GitConflictResolution) =>
    run((context, captured) => context.git.resolveConflict(captured.path, resolution), true)
  const apply = () => {
    const patch = current().patch,
      lines = [...selected()]
    return run((context, captured) =>
      context.git.applySelection(captured.path, patch, lines, captured.staged)
    )
  }
  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden" aria-label="Git diff">
      {/* One slim row: the tab already names the file, so only state, location and actions remain. */}
      <header class="flex h-8 shrink-0 items-center gap-2 ps-3 pe-1.5 text-2xs text-[var(--salp-text-muted)]">
        <Badge
          size="xs"
          tone={p.staged ? 'success' : 'warning'}
          label={p.staged ? 'Staged' : 'Working tree'}
        />
        <TooltipArea content={p.path} class="min-w-0 truncate">
          {p.path.split('/').slice(0, -1).join('/') || p.path}
        </TooltipArea>
        <Show when={p.originalPath}>
          {original => (
            <span class="min-w-0 shrink truncate text-[var(--salp-text-dimmed)]">{`renamed from ${original()}`}</span>
          )}
        </Show>
        <span class="flex-1" />
        <Show
          when={!conflict() && !current().texture && !selecting() && current().modified != null}
        >
          <ToggleButton pressed={split()} onPressedChange={setSplit} size="xs" icon="columns-2">
            Side by side
          </ToggleButton>
          <Show when={editable()}>
            <ToolbarButton
              label={resource() ? 'Save file' : 'Edit working tree'}
              tooltip={resource() ? 'Save file' : 'Edit working tree'}
              icon={resource() ? 'save' : 'pencil'}
              size="xs"
              disabled={busy()}
              onClick={() => void edit()}
            />
          </Show>
        </Show>
        <Show when={p.context}>
          <Show when={hunks().length}>
            <ToggleButton
              pressed={selecting()}
              onPressedChange={setSelecting}
              size="xs"
              icon="list-checks"
              disabled={busy()}
            >
              Select changes
            </ToggleButton>
          </Show>
          <ToolbarButton
            label="Refresh diff"
            tooltip="Refresh"
            icon="refresh-cw"
            size="xs"
            disabled={busy()}
            onClick={() => setRefresh(value => value + 1)}
          />
        </Show>
      </header>
      <Show when={operationError() || snapshot().error}>
        {error => <Alert title="Git operation failed" tone="danger" description={error()} />}
      </Show>
      <Show
        when={conflict()}
        fallback={
          <Show
            when={selecting() && hunks().length}
            fallback={
              <DiffComparison value={current()} split={split()} document={resource()?.document} />
            }
          >
            <PatchSelection
              hunks={hunks()}
              selected={selected()}
              busy={busy()}
              staged={p.staged}
              onSelect={setSelected}
              onApply={() => void apply()}
            />
          </Show>
        }
      >
        {value => (
          <ConflictResolution
            conflict={value()}
            disabled={!p.context || busy()}
            busy={busy()}
            onResolve={side => void resolve(side)}
            onEdit={() => {
              if (feature.current()) p.context?.openSource(p.path)
            }}
          />
        )}
      </Show>
    </div>
  )
}
function DiffComparison(props: {
  value: DiffProps
  split: boolean
  document?: import('@salplabs/pegea').EditorDocument
}) {
  return (
    <Show
      when={props.value.texture}
      fallback={
        <Show
          when={props.value.original != null && props.value.modified != null}
          fallback={
            <div class="min-h-0 flex-1 overflow-auto p-3">
              <Empty
                icon="file-warning"
                title="Binary diff"
                description="This file cannot be rendered as a text comparison."
              />
              <pre class="whitespace-pre-wrap font-mono text-xs text-[var(--salp-text-muted)]">
                {props.value.patch || 'Git did not provide a textual patch for this binary file.'}
              </pre>
            </div>
          }
        >
          <TextDiff
            document={props.document}
            split={props.split}
            path={props.value.path}
            original={props.value.original!}
            modified={props.value.modified!}
          />
        </Show>
      }
    >
      {texture => <TextureComparison path={props.value.path} texture={texture()} />}
    </Show>
  )
}
