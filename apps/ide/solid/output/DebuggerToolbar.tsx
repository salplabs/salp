import { createMemo, createSignal, For, Show } from 'solid-js'
import {
  Button,
  DropdownMenu,
  Kbd,
  Popover,
  Switch,
  ToolbarButton,
  TreeActionButton,
  classes
} from '@salpland/ui'
import { DEBUG_STEPS } from '../../app/workbench/debugger/debuggerActions'
import { baseName } from '../../app/workbench/debugger/debuggerView'
import { useOutput } from './OutputContext'
import { OutputToolbarSlot } from './OutputToolbar'

/** Everything that acts on a debugged game, in the panel's header. */
export function DebuggerToolbar(props: { inspecting: boolean }) {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const paused = () => debug().status === 'paused'
  const control = (action: 'continue' | 'pause' | 'next' | 'stepIn' | 'stepOut') =>
    current()?.debugger.control(state().revision, debug().sessionId, action)
  const main = () => (paused() ? 'continue' : 'pause')
  return (
    <OutputToolbarSlot id="debugger">
      <div class="flex items-center gap-1.5 text-xs text-[var(--salp-text)]">
        <span
          role="status"
          class="hidden shrink-0 items-center gap-1.5 pe-1 text-[11px] text-[var(--salp-text-muted)] @xl/output-header:flex"
        >
          <span
            class={classes(
              'size-1.5 rounded-full',
              paused() ? 'bg-[var(--salp-warning)]' : 'bg-[var(--salp-success)]'
            )}
          />
          {paused() ? 'Paused' : 'Running'}
        </span>
        <Button
          size="xs"
          variant={paused() ? 'solid' : 'outline'}
          tone={paused() ? 'primary' : undefined}
          icon={paused() ? 'play' : 'pause'}
          onClick={() => control(main())}
          trailing={
            <Show when={debug().shortcuts[main()].length}>
              <Kbd keys={debug().shortcuts[main()]} size="xs" />
            </Show>
          }
        >
          {paused() ? 'Continue' : 'Pause'}
        </Button>
        <Show when={props.inspecting}>
          <div class="flex items-center">
            <For each={DEBUG_STEPS}>
              {step => (
                <ToolbarButton
                  size="xs"
                  variant="ghost"
                  icon={step.icon}
                  label={step.title}
                  shortcuts={debug().shortcuts[step.action]}
                  disabled={!paused()}
                  onClick={() => control(step.action)}
                />
              )}
            </For>
          </div>
        </Show>
        <Breakpoints />
        <DropdownMenu
          ariaLabel="Reload Minecraft"
          groups={[
            [
              {
                id: 'scripts',
                label: 'Reload Scripts',
                description: 'Scripts and functions. You stay in the world.',
                iconName: 'refresh-cw',
                onSelect: () => current()?.debugger.reload(state().revision, debug().sessionId)
              },
              {
                id: 'world',
                label: 'Reload World',
                description: 'Everything. Minecraft opens the world again.',
                iconName: 'globe',
                onSelect: () => current()?.debugger.reloadWorld(state().revision, debug().sessionId)
              }
            ]
          ]}
          renderTrigger={attributes => (
            <Button
              {...attributes}
              size="xs"
              variant="ghost"
              icon="refresh-cw"
              trailingIcon="chevron-down"
              aria-label="Reload Minecraft"
            >
              <span class="hidden @2xl/output-header:inline">Reload</span>
            </Button>
          )}
        />
        <Button
          size="xs"
          variant="ghost"
          tone="danger"
          icon="square"
          aria-label="Stop Debugging"
          onClick={() => current()?.debugger.stop(state().revision, debug().sessionId)}
        >
          <span class="hidden @2xl/output-header:inline">Stop</span>
        </Button>
      </div>
    </OutputToolbarSlot>
  )
}

/** Where and when scripts pause. */
function Breakpoints() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const [open, setOpen] = createSignal(false)
  const breakpoints = createMemo(() =>
    Object.entries(debug().breakpoints)
      .flatMap(([path, lines]) =>
        lines.map(line => ({
          path,
          line,
          verified: debug().verified[path]?.includes(line) ?? false,
          message: debug().breakpointMessages[path]?.[line]
        }))
      )
      .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
  )
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      ariaLabel="Breakpoints"
      placement="bottom-end"
      renderTrigger={attributes => (
        <Button
          {...attributes}
          size="xs"
          variant="ghost"
          icon={debug().breakpointsActive ? 'circle-dot' : 'circle-slash'}
          aria-label="Breakpoints"
          trailing={
            <Show when={breakpoints().length}>
              <span class="text-[var(--salp-text-muted)] tabular-nums">{breakpoints().length}</span>
            </Show>
          }
        >
          <span class="hidden @2xl/output-header:inline">Breakpoints</span>
        </Button>
      )}
    >
      <div class="flex w-80 max-w-full flex-col gap-3 p-1 text-xs">
        <Show
          when={breakpoints().length}
          fallback={
            <p class="text-[var(--salp-text-muted)]">
              Click beside a line number in a script to pause there.
            </p>
          }
        >
          <ul class="-mx-1 flex max-h-56 flex-col overflow-y-auto">
            <For each={breakpoints()} keyed={entry => `${entry.path}:${entry.line}`}>
              {entry => (
                <li class="flex items-center gap-1 rounded-md pe-1 hover:bg-[var(--salp-state-hover)]">
                  <button
                    type="button"
                    class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-start"
                    onClick={() => {
                      setOpen(false)
                      current()?.debugger.openLocation(state().revision, entry().path, entry().line)
                    }}
                  >
                    <span
                      class={classes(
                        'size-2 shrink-0 rounded-full border',
                        !debug().breakpointsActive
                          ? 'border-[var(--salp-text-dimmed)]'
                          : entry().verified
                            ? 'border-[var(--salp-danger)] bg-[var(--salp-danger)]'
                            : 'border-[var(--salp-danger)]'
                      )}
                    />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-[var(--salp-text-highlighted)]">
                        {`${baseName(entry().path)}:${entry().line}`}
                      </span>
                      <Show when={entry().message}>
                        <span class="block text-[var(--salp-text-muted)]">{entry().message}</span>
                      </Show>
                    </span>
                  </button>
                  <TreeActionButton
                    icon="x"
                    label="Remove Breakpoint"
                    onClick={() =>
                      current()?.debugger.removeBreakpoint(
                        state().revision,
                        entry().path,
                        entry().line
                      )
                    }
                  />
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={!debug().mappingCount}>
          <p class="text-[var(--salp-warning)]">
            This pack has no source maps, so breakpoints in TypeScript can’t be found.
          </p>
        </Show>
        <div class="flex flex-col gap-2 border-t border-[var(--salp-border)] pt-3">
          <Switch
            size="sm"
            label="Pause at breakpoints"
            checked={debug().breakpointsActive}
            onCheckedChange={breakpointsActive =>
              current()?.debugger.settings(state().revision, { breakpointsActive })
            }
          />
          <Switch
            size="sm"
            label="Pause on exceptions"
            checked={debug().pauseOnExceptions}
            onCheckedChange={pauseOnExceptions =>
              current()?.debugger.settings(state().revision, { pauseOnExceptions })
            }
          />
        </div>
        <Show when={breakpoints().length > 1}>
          <Button
            size="xs"
            variant="outline"
            onClick={() => current()?.debugger.clearBreakpoints(state().revision)}
          >
            Remove all breakpoints
          </Button>
        </Show>
      </div>
    </Popover>
  )
}
