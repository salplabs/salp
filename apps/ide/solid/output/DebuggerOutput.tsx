import { createMemo, Show } from 'solid-js'
import {
  Badge,
  Empty,
  Icon,
  SidebarNotice,
  Switch,
  type SidebarAction,
  TooltipArea,
  ToolbarButton
} from '@salpland/ui'
import { DEBUG_STEPS } from '../../app/workbench/debugger/debuggerActions'
import { useOutput } from './OutputContext'
import { OutputToolbar } from './OutputToolbar'
import { OutputSubbar, outputColumn } from './OutputParts'
import { DebuggerSetup } from './DebuggerSetup'
import { DebuggerInspection } from './DebuggerInspection'

export function DebuggerOutput() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const paused = () => debug().status === 'paused'
  const control = (action: 'continue' | 'pause' | 'next' | 'stepIn' | 'stepOut') =>
    current()?.debugger.control(state().revision, debug().sessionId, action)
  const actions = createMemo<SidebarAction[]>(() => {
    if (!debug().available) return []
    // Idle: the setup row owns Start (it also copies the connect command), so the toolbar stays empty.
    if (debug().status === 'idle') return []
    if (!debug().connected)
      return [
        {
          id: 'stop',
          label: 'Cancel',
          icon: 'square',
          kbds: debug().shortcuts.stop,
          run: () => current()?.debugger.stop(state().revision, debug().sessionId)
        }
      ]
    return [
      {
        id: 'control',
        label: paused() ? 'Continue' : 'Pause',
        icon: paused() ? 'play' : 'pause',
        color: paused() ? 'primary' : 'neutral',
        kbds: debug().shortcuts[paused() ? 'continue' : 'pause'],
        run: () => control(paused() ? 'continue' : 'pause')
      },
      ...DEBUG_STEPS.map(step => ({
        id: step.action,
        label: step.title,
        icon: step.icon,
        kbds: debug().shortcuts[step.action],
        disabled: !paused(),
        run: () => control(step.action)
      })),
      {
        id: 'reload',
        label: 'Reload Minecraft Scripts',
        icon: 'refresh-cw',
        run: () => current()?.debugger.reload(state().revision, debug().sessionId)
      },
      {
        id: 'reloadWorld',
        label: 'Reload Minecraft World',
        icon: 'globe',
        run: () => current()?.debugger.reloadWorld(state().revision, debug().sessionId)
      },
      {
        id: 'stop',
        label: 'Stop Debugging',
        icon: 'square',
        color: 'error',
        kbds: debug().shortcuts.stop,
        run: () => current()?.debugger.stop(state().revision, debug().sessionId)
      },
      {
        id: 'breakpoints',
        label: debug().breakpointsActive ? 'Deactivate Breakpoints' : 'Activate Breakpoints',
        icon: 'circle-slash',
        overflow: true,
        run: () =>
          current()?.debugger.settings(state().revision, {
            breakpointsActive: !debug().breakpointsActive
          })
      },
      {
        id: 'clearBreakpoints',
        label: 'Remove All Breakpoints',
        icon: 'trash-2',
        overflow: true,
        disabled: !Object.values(debug().breakpoints).some(lines => lines.length),
        run: () => current()?.debugger.clearBreakpoints(state().revision)
      },
      {
        id: 'clearConsole',
        label: 'Clear Console',
        icon: 'list-x',
        overflow: true,
        run: () => current()?.debugger.clearConsole(state().revision)
      }
    ]
  })
  return (
    <div class={outputColumn} aria-label="Script debugger">
      <OutputToolbar id="debugger" actions={actions()} />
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
          <OutputSubbar>
            <span
              role="status"
              class="flex items-center gap-1.5 text-[var(--salp-text-highlighted)]"
            >
              <Icon
                name={paused() ? 'pause' : 'play'}
                size={14}
                class={paused() ? 'text-[var(--salp-warning)]' : 'text-[var(--salp-success)]'}
              />
              {debug().statusLabel}
            </span>
            <span class="min-w-0 flex-1 truncate">
              {
                debug().plugins.find(
                  plugin => plugin.moduleUuid.toLowerCase() === debug().target.toLowerCase()
                )?.name
              }
            </span>
            <TooltipArea
              content={debug().mappingCount ? 'Source maps available' : 'No source maps'}
              class="inline-flex shrink-0"
            >
              <Badge size="xs" tone={debug().mappingCount ? 'default' : 'warning'}>
                {`${debug().mappingCount} source ${debug().mappingCount === 1 ? 'map' : 'maps'}`}
              </Badge>
            </TooltipArea>
            <Switch
              size="xs"
              label="Pause on exceptions"
              checked={debug().pauseOnExceptions}
              onCheckedChange={pauseOnExceptions =>
                current()?.debugger.settings(state().revision, { pauseOnExceptions })
              }
            />
          </OutputSubbar>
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
          <DebuggerInspection />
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
