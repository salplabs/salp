import { createEffect, createMemo, createSignal, lazy, Loading, Show } from 'solid-js'
import type { NativeOutputCommands, NativeOutputSnapshot } from './contracts'
import { OutputProvider } from './OutputContext'

const BuildOutput = lazy(() => import('./BuildOutput').then(m => ({ default: m.BuildOutput })))
const ProblemsOutput = lazy(() =>
  import('./ProblemsOutput').then(m => ({ default: m.ProblemsOutput }))
)
const LanguageOutput = lazy(() =>
  import('./LanguageOutput').then(m => ({ default: m.LanguageOutput }))
)
const TerminalOutput = lazy(() =>
  import('./TerminalOutput').then(m => ({ default: m.TerminalOutput }))
)
const DebuggerOutput = lazy(() =>
  import('./DebuggerOutput').then(m => ({ default: m.DebuggerOutput }))
)
const PerformanceOutput = lazy(() =>
  import('./PerformanceOutput').then(m => ({ default: m.PerformanceOutput }))
)
const ServerOutput = lazy(() => import('./ServerOutput').then(m => ({ default: m.ServerOutput })))

export const preloadNativeOutputs = () =>
  Promise.all([
    BuildOutput.preload(),
    ProblemsOutput.preload(),
    LanguageOutput.preload(),
    TerminalOutput.preload(),
    DebuggerOutput.preload(),
    ServerOutput.preload()
  ]).then(() => undefined)
/** Views mount on first display and retain presentation state across tab switches; session replacement disposes it. */
export function NativeOutput(props: {
  state: NativeOutputSnapshot | null
  commands: NativeOutputCommands | null
  activeTab: string | null
  visible: boolean
  actionsTarget?: HTMLElement
}) {
  const owner = createMemo(() => props.commands)
  const [visited, setVisited] = createSignal<ReadonlySet<string>>(new Set())
  createEffect(
    () => [props.state?.revision ?? null, props.visible ? props.activeTab : null] as const,
    ([revision, tab], previous) => {
      if (previous && previous[0] !== revision) {
        setVisited(tab ? new Set<string>([tab]) : new Set<string>())
        return
      }
      if (!tab) return
      setVisited(prev => (prev.has(tab) ? prev : new Set([...prev, tab])))
    }
  )
  const mounted = (tab: string) => (props.visible && props.activeTab === tab) || visited().has(tab)
  return (
    <Show when={owner()} keyed>
      {commands => (
        <Show when={props.state ? String(props.state.revision) : undefined} keyed>
          <OutputProvider
            state={props.state!}
            commands={commands}
            activeTab={props.activeTab}
            visible={props.visible}
            actionsTarget={props.actionsTarget}
          >
            <div class="h-full min-h-0" aria-label="Output panel content">
              <div
                class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                hidden={props.activeTab !== 'compiler'}
              >
                <Show when={mounted('compiler')}>
                  <Loading>
                    <BuildOutput />
                  </Loading>
                </Show>
              </div>
              <div
                class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                hidden={props.activeTab !== 'problems'}
              >
                <Show when={mounted('problems')}>
                  <Loading>
                    <ProblemsOutput />
                  </Loading>
                </Show>
              </div>
              <div
                class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                hidden={props.activeTab !== 'language'}
              >
                <Show when={mounted('language')}>
                  <Loading>
                    <LanguageOutput />
                  </Loading>
                </Show>
              </div>
              <div
                class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                hidden={props.activeTab !== 'terminal'}
              >
                <Show when={mounted('terminal')}>
                  <Loading>
                    <TerminalOutput />
                  </Loading>
                </Show>
              </div>
              <div
                class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                hidden={props.activeTab !== 'debugger'}
              >
                <Show when={mounted('debugger')}>
                  <Loading>
                    <DebuggerOutput />
                  </Loading>
                </Show>
              </div>
              <div
                class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                hidden={props.activeTab !== 'performance'}
              >
                <Show when={mounted('performance')}>
                  <Loading>
                    <PerformanceOutput
                      active={props.visible && props.activeTab === 'performance'}
                      send={commands.debugger.performance}
                      sessionId={props.state!.debugger.sessionId}
                    />
                  </Loading>
                </Show>
              </div>
              <div
                class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                hidden={props.activeTab !== 'server'}
              >
                <Show when={mounted('server')}>
                  <Loading>
                    <ServerOutput />
                  </Loading>
                </Show>
              </div>
            </div>
          </OutputProvider>
        </Show>
      )}
    </Show>
  )
}
