import { createSignal, For, Show } from 'solid-js'
import {
  createInputHistory,
  Divider,
  Icon,
  Input,
  SectionHeader,
  LogViewport,
  Tooltip,
  ToolbarButton,
  classes,
  type SidebarAction
} from '@salplabs/ui'
import { baseName, consoleSegments } from '../../app/workbench/debugger/debuggerView'
import { useOutput } from './OutputContext'
import { useDebugger } from './useDebugger'

export function DebuggerConsole() {
  const debug = useDebugger()
  const { active } = useOutput()
  const [input, setInput] = createSignal('')
  let inputElement: HTMLInputElement | undefined
  const recall = createInputHistory({
    entries: () => debug.history(),
    read: () => inputElement?.value ?? input(),
    write: value => {
      setInput(value)
      if (inputElement) inputElement.value = value
    }
  })
  const submit = () => {
    const text = inputElement?.value ?? input()
    if (!text.trim()) return
    // Enter can land before the typed draft publishes; then the signal is already empty and
    // clearing it changes nothing, so clear the field itself too.
    setInput('')
    if (inputElement) inputElement.value = ''
    recall.reset()
    void debug.submitConsole(text)
  }
  const actions: SidebarAction[] = [
    {
      id: 'clear',
      label: 'Clear Console',
      icon: 'list-x',
      get disabled() {
        return !debug.output().length
      },
      run: () => debug.clearConsole()
    }
  ]
  return (
    <section
      class="flex min-h-40 min-w-0 flex-[2] flex-col overflow-hidden @2xl:min-h-0"
      aria-label="Debug console"
    >
      <SectionHeader title="Console" actionsAlwaysVisible actions={actions} />
      <LogViewport
        active={active('debugger')}
        ariaLabel="Script output"
        class="min-h-0 flex-1 overflow-auto font-mono text-xs leading-[18px] select-text"
      >
        <Show when={!debug.output().length}>
          <p class="px-3 py-2 font-sans text-xs text-[var(--salp-text-dimmed)]">
            What your scripts log appears here.
            <Show when={debug.status() === 'running'}>
              {
                ' To look at their variables, click beside a line number in a script, or press Pause.'
              }
            </Show>
          </p>
        </Show>
        <For each={debug.output()} keyed={entry => entry.id}>
          {entry => (
            <div
              class={classes('flex items-start gap-1.5 px-2 py-[3px]', {
                'text-[var(--salp-danger)]': entry().level === 'error',
                'text-[var(--salp-warning)]': entry().level === 'warn',
                'text-[var(--salp-info)]': entry().level === 'result',
                'text-[var(--salp-text-muted)]':
                  entry().level === 'input' || entry().level === 'system',
                'text-[var(--salp-text-dimmed)]': entry().level === 'debug'
              })}
            >
              <Icon
                name={
                  entry().level === 'error'
                    ? 'circle-x'
                    : entry().level === 'warn'
                      ? 'triangle-alert'
                      : entry().level === 'input'
                        ? 'chevron-right'
                        : entry().level === 'result'
                          ? 'chevron-left'
                          : 'info'
                }
                size={14}
                class="mt-0.5 shrink-0"
              />
              <span class="min-w-0 flex-1 whitespace-pre-wrap break-words">
                <For each={consoleSegments(entry())}>
                  {segment => (
                    <Show when={segment.link} fallback={segment.text}>
                      {link => (
                        <Tooltip
                          type="description"
                          content={`Open ${link().path}:${link().line}`}
                          trigger={attributes => (
                            <button
                              {...attributes}
                              type="button"
                              class="text-[var(--salp-accent)] underline underline-offset-2"
                              onClick={() =>
                                void debug.openLocation(link().path, link().line, link().column)
                              }
                            >
                              {baseName(link().path)}:{link().line}
                            </button>
                          )}
                        />
                      )}
                    </Show>
                  )}
                </For>
              </span>
              <Show when={entry().count > 1}>
                <span class="shrink-0 rounded-full bg-[var(--salp-surface-raised)] px-1.5 text-3xs tabular-nums">
                  {entry().count}
                </span>
              </Show>
            </div>
          )}
        </For>
      </LogViewport>
      <Divider decorative spacing="none" />
      <form
        class="flex shrink-0 items-center gap-1.5 p-1.5"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <Icon name="chevron-right" size={14} class="text-[var(--salp-accent)]" />
        <Input
          size="sm"
          class="min-w-0 flex-1"
          ariaLabel="Console input"
          value={input()}
          onValueChange={setInput}
          inputRef={element => {
            inputElement = element
          }}
          placeholder={
            debug.status() === 'paused'
              ? 'Evaluate in the paused frame, or /command for Minecraft'
              : 'Run a Minecraft command, such as /say hello'
          }
          inputProps={{
            autocomplete: 'off',
            spellcheck: false,
            onKeyDown: event => recall.keydown(event)
          }}
        />
        <ToolbarButton
          type="submit"
          icon="corner-down-left"
          label="Submit console input"
          size="xs"
          variant="ghost"
          disabled={!input().trim()}
        />
      </form>
    </section>
  )
}
