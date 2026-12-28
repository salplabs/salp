import { createMemo, createSignal, Show } from 'solid-js'
import {
  Divider,
  Icon,
  Input,
  SectionHeader,
  TreeActionButton,
  TreeRow,
  TooltipArea
} from '@salpland/ui'
import { baseName } from '../../app/workbench/debugger/debuggerView'
import { useOutput } from './OutputContext'
import { OutputTree } from './OutputTree'
import { DebuggerVariables } from './DebuggerVariables'
import { DebuggerConsole } from './DebuggerConsole'

export function DebuggerInspection() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const [watch, setWatch] = createSignal('')
  const breakpoints = createMemo(() =>
    Object.entries(debug().breakpoints)
      .flatMap(([path, lines]) =>
        lines.map(line => ({
          key: `${path}:${line}`,
          path,
          line,
          verified: debug().verified[path]?.includes(line) ?? false,
          message: debug().breakpointMessages[path]?.[line]
        }))
      )
      .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
  )
  return (
    <div class="@container min-h-0 flex-1 overflow-auto">
      <div class="grid h-full min-h-0 grid-cols-1 @3xl:grid-cols-[minmax(0,.95fr)_minmax(0,1.1fr)_minmax(0,1.5fr)]">
        <div class="flex min-h-48 flex-col @3xl:min-h-0">
          <section class="flex min-h-24 flex-[3] flex-col overflow-hidden">
            <SectionHeader title="Call Stack" />
            <Show
              when={debug().frames.length}
              fallback={
                <p class="px-3 py-1 text-xs text-[var(--salp-text-dimmed)]">
                  {debug().status === 'paused'
                    ? 'No frames'
                    : 'Running. Hit a breakpoint or press Pause to inspect.'}
                </p>
              }
            >
              <OutputTree
                items={debug().frames}
                itemKey={frame => String(frame.id)}
                label="Stack frames"
                revision={state().revision}
                onOpen={frame =>
                  current()?.debugger.selectFrame(state().revision, debug().inspection, frame.id)
                }
                renderRow={row => (
                  <TooltipArea
                    as="div"
                    content={`${row.item.filename}:${row.item.line}:${row.item.column}`}
                    class="h-full w-full"
                  >
                    <TreeRow
                      label={row.item.name || '(anonymous)'}
                      description={`${row.item.unmapped ? row.item.filename : baseName(row.item.filename)}:${row.item.line}`}
                      icon={
                        debug().selectedFrame?.id === row.item.id && debug().status === 'paused'
                          ? 'chevron-right'
                          : 'square-function'
                      }
                      selected={debug().selectedFrame?.id === row.item.id}
                      focused={row.focused}
                      dimmed={row.item.unmapped || debug().status !== 'paused'}
                    />
                  </TooltipArea>
                )}
              />
            </Show>
          </section>
          <Divider decorative spacing="none" />
          <section class="flex min-h-24 flex-[2] flex-col overflow-hidden">
            <SectionHeader
              title="Breakpoints"
              count={breakpoints().length}
              actions={[
                {
                  id: 'toggle',
                  label: debug().breakpointsActive
                    ? 'Deactivate Breakpoints'
                    : 'Activate Breakpoints',
                  icon: 'circle-slash',
                  active: !debug().breakpointsActive,
                  run: () =>
                    current()?.debugger.settings(state().revision, {
                      breakpointsActive: !debug().breakpointsActive
                    })
                },
                {
                  id: 'clear',
                  label: 'Remove All Breakpoints',
                  icon: 'trash-2',
                  disabled: !breakpoints().length,
                  run: () => current()?.debugger.clearBreakpoints(state().revision)
                }
              ]}
            />
            <Show
              when={breakpoints().length}
              fallback={
                <p class="px-3 py-1 text-xs text-[var(--salp-text-dimmed)]">
                  Click the gutter next to a line number, or press F9.
                </p>
              }
            >
              <OutputTree
                items={breakpoints()}
                itemKey={entry => entry.key}
                label="Breakpoints"
                revision={state().revision}
                onOpen={entry =>
                  current()?.debugger.openLocation(state().revision, entry.path, entry.line)
                }
                renderRow={row => (
                  <TooltipArea
                    as="div"
                    content={`${row.item.path}:${row.item.line}`}
                    class="h-full w-full"
                  >
                    <TreeRow
                      label={baseName(row.item.path)}
                      description={
                        row.item.message ??
                        `${row.item.line} · ${row.item.path.split('/').slice(0, -1).join('/')}`
                      }
                      icon={
                        row.item.verified && debug().breakpointsActive ? 'circle-dot' : 'circle'
                      }
                      iconClass={
                        debug().breakpointsActive
                          ? 'text-[var(--salp-danger)]'
                          : 'text-[var(--salp-text-dimmed)]'
                      }
                      selected={row.selected}
                      focused={row.focused}
                      actions={
                        <TreeActionButton
                          icon="x"
                          label="Remove Breakpoint"
                          onClick={() =>
                            current()?.debugger.removeBreakpoint(
                              state().revision,
                              row.item.path,
                              row.item.line
                            )
                          }
                        />
                      }
                    />
                  </TooltipArea>
                )}
              />
            </Show>
          </section>
        </div>
        <div class="flex min-h-48 flex-col border-x border-[var(--salp-border)] @3xl:min-h-0">
          <section class="flex min-h-24 flex-[3] flex-col overflow-hidden">
            <SectionHeader title="Variables" />
            <DebuggerVariables mode="scopes" />
          </section>
          <Divider decorative spacing="none" />
          <section class="flex min-h-24 flex-[2] flex-col overflow-hidden">
            <SectionHeader title="Watch" count={debug().watches.length} />
            <DebuggerVariables mode="watches" />
            <form
              class="px-2 pb-1.5"
              onSubmit={event => {
                event.preventDefault()
                if (watch().trim()) {
                  current()?.debugger.addWatch(state().revision, watch())
                  setWatch('')
                }
              }}
            >
              <Input
                size="xs"
                ariaLabel="Add watch expression"
                leading={<Icon name="plus" />}
                placeholder="Add expression"
                value={watch()}
                onValueChange={setWatch}
                inputProps={{ spellcheck: false }}
              />
            </form>
          </section>
        </div>
        <DebuggerConsole />
      </div>
    </div>
  )
}
