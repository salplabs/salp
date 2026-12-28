import { createSignal, Show } from 'solid-js'
import { Icon, Input, SectionHeader, TreeRow, TooltipArea } from '@salpland/ui'
import { baseName } from '../../app/workbench/debugger/debuggerView'
import { useOutput } from './OutputContext'
import { OutputTree } from './OutputTree'
import { DebuggerVariables } from './DebuggerVariables'
import { DebuggerConsole } from './DebuggerConsole'

/**
 * While scripts run there is only their output to see, so the console has the
 * panel to itself. A pause adds where they stopped and the values there.
 */
export function DebuggerInspection(props: { inspecting: boolean }) {
  return (
    <div class="@container min-h-0 flex-1 overflow-auto">
      <div class="flex h-full flex-col @2xl:flex-row">
        {/* Hidden, not removed: what someone opened stays open for the next pause. */}
        <div
          class={[
            'min-h-64 min-w-0 flex-[3] flex-col border-[var(--salp-border)] @max-2xl:border-b @2xl:min-h-0 @2xl:border-e @4xl:flex-row',
            props.inspecting ? 'flex' : 'hidden'
          ]}
        >
          <CallStack />
          <Variables />
        </div>
        <DebuggerConsole />
      </div>
    </div>
  )
}

function CallStack() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const paused = () => debug().status === 'paused'
  return (
    <section
      aria-label="Call stack"
      class="flex h-24 shrink-0 flex-col overflow-hidden border-[var(--salp-border)] @max-4xl:border-b @4xl:h-auto @4xl:w-2/5 @4xl:border-e"
    >
      <SectionHeader
        title={paused() ? debug().statusLabel : 'Running…'}
        icon={paused() ? 'pause' : 'play'}
        tone={paused() ? 'warning' : 'success'}
      />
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
              flat
              label={row.item.name || '(anonymous)'}
              description={`${row.item.unmapped ? row.item.filename : baseName(row.item.filename)}:${row.item.line}`}
              icon={debug().selectedFrame?.id === row.item.id ? 'chevron-right' : 'square-function'}
              selected={debug().selectedFrame?.id === row.item.id}
              focused={row.focused}
              dimmed={row.item.unmapped || !paused()}
            />
          </TooltipArea>
        )}
      />
    </section>
  )
}

function Variables() {
  const { state, current } = useOutput()
  const [adding, setAdding] = createSignal(false)
  const [watch, setWatch] = createSignal('')
  const close = () => {
    setWatch('')
    setAdding(false)
  }
  return (
    <section aria-label="Variables" class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <SectionHeader
        title="Variables"
        actionsAlwaysVisible
        actions={[
          { id: 'watch', label: 'Watch Expression', icon: 'plus', run: () => void setAdding(true) }
        ]}
      />
      <Show when={adding()}>
        <form
          class="px-2 pb-1.5"
          onSubmit={event => {
            event.preventDefault()
            const text = event.currentTarget.querySelector('input')?.value.trim()
            if (text) current()?.debugger.addWatch(state().revision, text)
            close()
          }}
        >
          <Input
            size="xs"
            ariaLabel="Watch expression"
            leading={<Icon name="eye" />}
            placeholder="Expression to watch, for example player.name"
            value={watch()}
            onValueChange={setWatch}
            inputRef={element => queueMicrotask(() => element.focus())}
            inputProps={{
              spellcheck: false,
              autocomplete: 'off',
              onBlur: () => {
                if (!watch().trim()) close()
              },
              onKeyDown: event => {
                if (event.key === 'Escape') close()
              }
            }}
          />
        </form>
      </Show>
      <div
        aria-busy={state().debugger.inspecting ? 'true' : undefined}
        class={[
          'flex min-h-0 flex-1 flex-col transition-opacity',
          state().debugger.inspecting && 'opacity-60'
        ]}
      >
        <DebuggerVariables />
      </div>
    </section>
  )
}
