import { createMemo, createEffect, createSignal, Show } from 'solid-js'
import { Empty, SidebarNotice, ToolbarButton } from '@salpland/ui'
import { useOutput } from './OutputContext'
import { outputColumn } from './OutputParts'
import { DebuggerSetup } from './DebuggerSetup'
import { DebuggerInspection } from './DebuggerInspection'
import { DebuggerToolbar } from './DebuggerToolbar'

/** How long a step may take before the panel shows that scripts run again. */
const STEP_LIMIT = 500

export function DebuggerOutput() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const paused = () => debug().status === 'paused'
  // A step runs for a moment and pauses again; the panel must not jump meanwhile.
  const [stepping, setStepping] = createSignal(false)
  createEffect(createMemo(paused), now => {
    if (now) {
      setStepping(true)
      return
    }
    const timer = setTimeout(() => setStepping(false), STEP_LIMIT)
    return () => clearTimeout(timer)
  })
  const inspecting = () => paused() || (stepping() && debug().frames.length > 0)
  return (
    <div class={outputColumn} aria-label="Script debugger">
      <Show
        when={debug().available}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="bug-off"
            title="Script debugging needs Salp Desktop"
            description="Browsers cannot open the TCP connection Minecraft’s debugger uses."
          />
        }
      >
        <Show when={debug().connected}>
          <DebuggerToolbar inspecting={inspecting()} />
        </Show>
        <Show when={debug().error}>
          <SidebarNotice
            tone="danger"
            actions={
              <ToolbarButton
                icon="x"
                label="Dismiss debugger error"
                size="xs"
                variant="ghost"
                onClick={() => current()?.debugger.dismissError(state().revision)}
              />
            }
          >
            {debug().error}
          </SidebarNotice>
        </Show>
        <ForWarnings />
        <Show when={debug().connected} fallback={<DebuggerSetup />}>
          <DebuggerInspection inspecting={inspecting()} />
        </Show>
      </Show>
    </div>
  )
}
function ForWarnings() {
  const { state } = useOutput()
  return (
    <Show when={state().debugger.warnings.length}>
      <SidebarNotice tone="warning">{state().debugger.warnings.join('\n')}</SidebarNotice>
    </Show>
  )
}
