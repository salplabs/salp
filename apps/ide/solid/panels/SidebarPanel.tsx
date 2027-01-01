import {
  createComponent,
  createEffect,
  createMemo,
  createSignal,
  Match,
  Show,
  Switch,
  type Component
} from 'solid-js'
import { Button, Empty } from '@salplabs/ui'
import type { LatePart } from '~/runtime/latePart'
import type { Panels } from '../runtime/panels'
import { agentSettled } from '../runtime/agent/agentSettled'
import type { AgentThreads } from '../runtime/panels/agentThreads'
import type { PanelId } from './contracts'

function FailedPanel(props: { message: string; retry(): void }) {
  return (
    <Empty
      tone="danger"
      title="Could not load this panel"
      description={props.message}
      actions={<Button label="Try again" size="sm" onClick={() => props.retry()} />}
    />
  )
}

/** Stands in for a panel whose model is not there. */
function MissingModel(props: { part: LatePart<object> }) {
  return (
    <Show when={props.part.error()}>
      {message => <FailedPanel message={message()} retry={props.part.show} />}
    </Show>
  )
}

/** Loads a panel on first render; a failed chunk shows a retry instead of a blank pane. */
export function lazyPanel<P extends object>(load: () => Promise<Component<P>>) {
  let loaded: Component<P> | undefined
  let inflight: Promise<Component<P>> | undefined
  const preload = () =>
    (inflight ??= load().then(
      component => {
        loaded = component
        return component
      },
      cause => {
        // Let the next render or preload retry the import.
        inflight = undefined
        throw cause
      }
    ))
  function Lazy(props: P) {
    if (loaded) return createComponent(loaded, props)
    const [box, setBox] = createSignal<{ component?: Component<P>; error?: unknown }>(
      {},
      { ownedWrite: true }
    )
    const start = () =>
      void preload().then(
        component => setBox({ component }),
        error => setBox({ error })
      )
    start()
    return (
      <Show
        when={box().component}
        keyed
        fallback={
          <Show when={'error' in box()}>
            <FailedPanel
              message={errorMessage(box().error)}
              retry={() => {
                setBox({})
                start()
              }}
            />
          </Show>
        }
      >
        {Comp => createComponent(Comp, props)}
      </Show>
    )
  }
  Lazy.preload = preload
  return Lazy
}

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const AgentPanel = lazyPanel(() => import('./AgentPanel').then(m => m.AgentPanel))
const ExtensionsPanel = lazyPanel(() => import('./ExtensionsPanel').then(m => m.ExtensionsPanel))
const SearchPanel = lazyPanel(() => import('./SearchPanel').then(m => m.SearchPanel))
const SourceControlPanel = lazyPanel(() =>
  import('./SourceControlPanel').then(m => m.SourceControlPanel)
)
const WorldsPanel = lazyPanel(() => import('./WorldsPanel').then(m => m.WorldsPanel))

const PANELS: Record<PanelId, { preload(): Promise<unknown> }> = {
  search: SearchPanel,
  sourceControl: SourceControlPanel,
  agent: AgentPanel,
  worlds: WorldsPanel,
  extensions: ExtensionsPanel
}
/** Fetches the code of a panel; undefined for a pane that is none of them. */
export const preloadPanel = (pane: string) => PANELS[pane as PanelId]?.preload()

/** The session owns the models; either sidebar region may show one. */
export function SidebarPanel(props: { pane: PanelId; panels: Panels }) {
  // It opens in its final shape, and stays when it loads its changes again later.
  const settledAgent = createMemo<AgentThreads | null>(shown => {
    const threads = props.panels.agent()
    return threads && (shown === threads || agentSettled(threads.agent)) ? threads : null
  })
  // Load the code of the panel in parallel with its model.
  createEffect(
    () => props.pane,
    pane => void preloadPanel(pane)?.catch(() => {})
  )
  return (
    <Switch>
      <Match when={props.pane === 'search'}>
        <SearchPanel search={props.panels.search} />
      </Match>
      <Match when={props.pane === 'sourceControl'}>
        <SourceControlPanel scm={props.panels.sourceControl} />
      </Match>
      <Match when={props.pane === 'agent'}>
        <Show when={settledAgent()} fallback={<MissingModel part={props.panels.agent} />}>
          {threads => <AgentPanel threads={threads()} />}
        </Show>
      </Match>
      <Match when={props.pane === 'worlds'}>
        <Show when={props.panels.worlds()} fallback={<MissingModel part={props.panels.worlds} />}>
          {worlds => <WorldsPanel worlds={worlds()} />}
        </Show>
      </Match>
      <Match when={props.pane === 'extensions'}>
        <ExtensionsPanel extensions={props.panels.extensions} />
      </Match>
    </Switch>
  )
}
