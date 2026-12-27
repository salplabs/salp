import { createEffect, createSignal, Match, Switch, untrack } from 'solid-js'
import type { FeatureGroup, FileReferences, ProjectFiles } from '@salpland/ide-extension-api'
import { Button, Empty, SegmentedControl, Spinner } from '@salpland/ui'
import { DependencyGraph } from './dependency-graph'
import { UsageView } from './usage-view'
import type { Direction } from './usage-model'

export type DependencyMode = 'graph' | Direction

type LoadState<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; value: T }

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * `load(path)` whenever `path` names a path not requested yet; `undefined`
 * defers the load (a view not shown yet) and keeps what loaded, or is
 * loading, before. Only an answer for the latest requested path is kept. A
 * failed load is asked again on `retry()`, which does nothing otherwise.
 */
function useLoad<T>(path: () => string | undefined, load: (path: string) => Promise<T>) {
  const [state, setState] = createSignal<LoadState<T>>({ status: 'loading' })
  const [attempt, setAttempt] = createSignal(0)
  // The path of the latest request, and its number: only that request's
  // answer counts, so a slower earlier one for the same path never wins.
  let requested: string | undefined
  let latest = 0
  createEffect(
    () => ({ path: path(), attempt: attempt() }),
    ({ path }) => {
      if (path === undefined || path === requested) return
      requested = path
      const request = ++latest
      setState({ status: 'loading' })
      // A loader that throws instead of rejecting fails the same way.
      void Promise.resolve()
        .then(() => untrack(() => load(path)))
        .then(
          value => {
            if (request === latest) setState({ status: 'ready', value })
          },
          cause => {
            if (request !== latest) return
            // Forget the failed request, so a retry asks again.
            requested = undefined
            setState({ status: 'error', message: message(cause) })
          }
        )
    }
  )
  const retry = () => {
    if (untrack(state).status === 'error') setAttempt(value => value + 1)
  }
  return Object.assign(state, { retry })
}

function Loading(props: { label: string }) {
  return (
    <div
      role="status"
      class="flex flex-1 items-center justify-center gap-2 text-ui text-[var(--salp-text-muted)]"
    >
      <Spinner size="sm" />
      {props.label}
    </div>
  )
}

function Failed(props: { title: string; message: string; retry(): void }) {
  return (
    <Empty
      role="alert"
      class="flex-1"
      tone="danger"
      icon="circle-alert"
      title={props.title}
      description={props.message}
      actions={
        <Button size="xs" variant="ghost" icon="rotate-cw" onClick={() => props.retry()}>
          Retry
        </Button>
      }
    />
  )
}

/** A file's feature graph, the files that use it and the files it uses. */
export function DependencyView(props: {
  path: string
  mode?: DependencyMode
  load(path: string): Promise<FeatureGroup | null>
  references(path: string): Promise<FileReferences>
  files: Pick<ProjectFiles, 'icon' | 'open'>
}) {
  const [mode, setMode] = createSignal<DependencyMode>(untrack(() => props.mode ?? 'graph'))
  // The graph loads once it is first shown; references always load, since
  // they name the modes (a function's callers and callees).
  const group = useLoad(
    () => (mode() === 'graph' ? props.path : undefined),
    path => untrack(() => props.load(path))
  )
  const references = useLoad(
    () => props.path,
    path => untrack(() => props.references(path))
  )
  const ready = <T,>(state: LoadState<T>) => (state.status === 'ready' ? state.value : undefined)
  const failed = <T,>(state: LoadState<T>) => (state.status === 'error' ? state.message : undefined)
  const isFunction = () => ready(references())?.kind === 'function'
  const options = () =>
    [
      { value: 'graph', label: 'Graph', icon: 'network' },
      { value: 'incoming', label: isFunction() ? 'Callers' : 'Used by', icon: 'arrow-down-left' },
      { value: 'outgoing', label: isFunction() ? 'Callees' : 'Uses', icon: 'arrow-up-right' }
    ] as const
  const graph = () => {
    const value = ready(group())
    return value?.connections.length ? value : undefined
  }
  return (
    <div class="flex h-full min-h-0 min-w-0 flex-col">
      <header class="flex shrink-0 items-center gap-2 border-b border-[var(--salp-border)] px-3 py-1.5">
        <SegmentedControl
          label="View"
          value={mode()}
          options={options()}
          onValueChange={value => {
            setMode(value)
            // Showing a mode again asks again for what failed to load.
            group.retry()
            references.retry()
          }}
        />
      </header>
      <Switch>
        <Match when={mode() === 'graph'}>
          <Switch>
            <Match when={group().status === 'loading'}>
              <Loading label="Loading dependencies…" />
            </Match>
            <Match when={failed(group())}>
              {text => (
                <Failed title="Could not load dependencies" message={text()} retry={group.retry} />
              )}
            </Match>
            <Match when={graph()} keyed>
              {value => <DependencyGraph group={value} files={props.files} />}
            </Match>
            <Match when={true}>
              <Empty
                class="flex-1"
                icon="network"
                title="No connected files"
                description="The project index found no direct connections from this file."
              />
            </Match>
          </Switch>
        </Match>
        <Match when={true}>
          <Switch>
            <Match when={references().status === 'loading'}>
              <Loading label="Loading references…" />
            </Match>
            <Match when={failed(references())}>
              {text => (
                <Failed
                  title="Could not load references"
                  message={text()}
                  retry={references.retry}
                />
              )}
            </Match>
            <Match when={ready(references())} keyed>
              {value => (
                <UsageView
                  references={value}
                  direction={mode() === 'outgoing' ? 'outgoing' : 'incoming'}
                  load={path => props.references(path)}
                  files={props.files}
                />
              )}
            </Match>
          </Switch>
        </Match>
      </Switch>
    </div>
  )
}
