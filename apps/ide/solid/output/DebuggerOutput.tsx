import { createMemo, createEffect, createSignal, Show } from 'solid-js'
import { Empty, SidebarNotice, ToolbarButton } from '@salplabs/ui'
import { useOutput } from './OutputContext'
import { outputColumn } from './OutputParts'
import { DebuggerSetup } from './DebuggerSetup'
import { DebuggerInspection } from './DebuggerInspection'
import { DebuggerToolbar } from './DebuggerToolbar'

/** How long a step may take before the panel shows that scripts run again. */
const STEP_LIMIT = 500

export function DebuggerOutput() {
  const { debugger: debug } = useOutput()
  const paused = () => debug.status() === 'paused'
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
  const inspecting = () => paused() || (stepping() && debug.frames().length > 0)
  return (
    <div class={outputColumn} aria-label="Script debugger">
      <Show
        when={debug.available()}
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
        <Show when={debug.connected()}>
          <DebuggerToolbar inspecting={inspecting()} />
        </Show>
        <Show when={debug.error()}>
          <SidebarNotice
            tone="danger"
            actions={
              <ToolbarButton
                icon="x"
                label="Dismiss debugger error"
                size="xs"
                variant="ghost"
                onClick={() => debug.applyState({ error: '' })}
              />
            }
          >
            {debug.error()}
          </SidebarNotice>
        </Show>
        <ForWarnings />
        <Show when={debug.connected()} fallback={<DebuggerSetup />}>
          <DebuggerInspection inspecting={inspecting()} />
        </Show>
      </Show>
    </div>
  )
}
function ForWarnings() {
  const { debugger: debug } = useOutput()
  return (
    <Show when={debug.warnings().length}>
      <SidebarNotice tone="warning">{debug.warnings().join('\n')}</SidebarNotice>
    </Show>
  )
}
