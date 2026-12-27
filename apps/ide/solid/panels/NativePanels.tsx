import { usePanelDraft } from './panelDrafts'
import { createComponent, createSignal, Match, Show, Switch, type Component } from 'solid-js'
import { Button, Empty } from '@salpland/ui'
import type { NativePanelId, NativePanelsCommands, NativePanelsSnapshot } from './contracts'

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
            <Empty
              tone="danger"
              title="Could not load this panel"
              description={errorMessage(box().error)}
              actions={
                <Button
                  label="Try again"
                  size="sm"
                  onClick={() => {
                    setBox({})
                    start()
                  }}
                />
              }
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

export const preloadNativePanels = () =>
  Promise.all([
    AgentPanel.preload(),
    ExtensionsPanel.preload(),
    SearchPanel.preload(),
    SourceControlPanel.preload(),
    WorldsPanel.preload()
  ]).then(() => undefined)

/** The session bridge owns model lifetime; either sidebar region may host its view. */
export function NativePanels(props: {
  pane: NativePanelId
  workspaceKey?: string | null
  state: NativePanelsSnapshot
  commands: NativePanelsCommands
}) {
  usePanelDraft(props)
  return (
    <Switch>
      <Match when={props.pane === 'search'}>
        <SearchPanel state={props.state.search} commands={props.commands.search} />
      </Match>
      <Match when={props.pane === 'sourceControl'}>
        <SourceControlPanel
          state={props.state.sourceControl}
          commands={props.commands.sourceControl}
        />
      </Match>
      <Match when={props.pane === 'agent'}>
        <AgentPanel state={props.state.agent} commands={props.commands.agent} />
      </Match>
      <Match when={props.pane === 'worlds'}>
        <WorldsPanel state={props.state.worlds} commands={props.commands.worlds} />
      </Match>
      <Match when={props.pane === 'extensions'}>
        <ExtensionsPanel state={props.state.extensions} commands={props.commands.extensions} />
      </Match>
    </Switch>
  )
}
