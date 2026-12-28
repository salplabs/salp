import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import {
  Button,
  Empty,
  Icon,
  SidebarInlineInput,
  SidebarNotice,
  TabAction,
  TabList,
  TabsRoot,
  TabTrigger,
  Terminal,
  type TerminalController
} from '@salpland/ui'
import type { TerminalSessionTab } from '~/composables/useTerminalSessions'
import { createTerminalLine } from './terminalLine'
import { useOutput } from './OutputContext'
import { OutputToolbar } from './OutputToolbar'
import { OutputSubbar, outputColumn } from './OutputParts'

// Queue the terminal reset after pending xterm writes so old output cannot reappear.
const RESET_TERMINAL = '\u001bc'

export function TerminalOutput() {
  const { state, current, active } = useOutput()
  const terminal = () => state().terminal
  const session = createMemo(
    () => terminal().sessions.find(session => session.id === terminal().activeSessionId) ?? null
  )
  const canType = () => session()?.state === 'running'
  const [renaming, setRenaming] = createSignal<{
    id: string
    ticket: number
  } | null>(null)
  const [name, setName] = createSignal('')
  const lines = new Map<string, ReturnType<typeof createTerminalLine>>()
  const lineFor = (id: string) => {
    let line = lines.get(id)
    if (!line) {
      line = createTerminalLine()
      lines.set(id, line)
    }
    return line
  }
  let controller: TerminalController | undefined
  // Absolute output cursor already written to xterm for `boundSessionId`.
  let boundSessionId: string | null = null,
    cursor = 0,
    retainedStart = 0
  // The last output ended mid-line, so `writeAboveLine` already moved past its line break.
  let brokeLine = false
  const revision = createMemo(() => state().revision)

  // Interrupts are echoed only in xterm, so the shell's output cursor never counts them.
  const [hasInterrupt, setHasInterrupt] = createSignal(false)
  const clearScreen = () => {
    setHasInterrupt(false)
    brokeLine = false
    controller?.write(RESET_TERMINAL)
  }

  const reset = () => {
    boundSessionId = null
    cursor = 0
    retainedStart = 0
    clearScreen()
  }

  const prompt = (cwd: string) => {
    const base = cwd.split(/[\\/]/).filter(Boolean).pop() ?? '~'
    return `\u001b[36m${base}\u001b[0m \u001b[90m$\u001b[0m `
  }
  /** The prompt and edit buffer live below the scrollback; they are never part of session output. */
  const paintLine = (selected: TerminalSessionTab) => {
    const line = lineFor(selected.id)
    controller?.write(selected.state === 'running' ? line.render(prompt(selected.cwd)) : line.erase)
  }
  const writeAboveLine = (id: string, text: string) => {
    if (!controller || !text) return
    // A shell may send a line and its line break separately; do not show the break twice.
    const rest = brokeLine ? text.replace(/^\r?\n/, '') : text
    brokeLine = !text.endsWith('\n')
    if (rest) controller.write(lineFor(id).erase + rest + (brokeLine ? '\r\n' : ''))
  }

  /** Mirror the session's retained output into xterm, writing only what is new. */
  const syncOutput = (selected: TerminalSessionTab | null) => {
    if (!controller) return
    if ((selected?.id ?? null) !== boundSessionId) reset()
    if (!selected) return
    boundSessionId = selected.id
    const { output, outputStart } = selected,
      end = outputStart + output.length
    if ((outputStart > retainedStart && cursor <= outputStart) || cursor > end) {
      // Cleared, or older output was trimmed away before it was shown.
      clearScreen()
      writeAboveLine(selected.id, output)
    } else if (cursor < end) {
      writeAboveLine(selected.id, output.slice(cursor - outputStart))
    }
    retainedStart = outputStart
    cursor = end
    paintLine(selected)
  }

  const clear = (selected: TerminalSessionTab) => {
    if (!selected.output) clearScreen()
    current()?.terminal.clear(state().revision, selected.id)
  }

  const onTerminalData = (data: string) => {
    const selected = session()
    if (!selected || !canType()) return
    const line = lineFor(selected.id)
    for (const event of line.handle(data)) {
      if (event.kind === 'submit') {
        // Native session writes the command, probes cwd, and streams stdout/stderr back into output.
        controller?.write(line.erase)
        current()?.terminal.send(state().revision, selected.id, event.text)
      } else if (event.kind === 'interrupt') {
        setHasInterrupt(true)
        controller?.write('^C\r\n')
        current()?.terminal.interrupt(state().revision, selected.id)
      } else {
        clear(selected)
      }
    }
    paintLine(selected)
  }

  createEffect(revision, () => {
    setRenaming(null)
    lines.clear()
    reset()
  })

  createEffect(
    () => new Set(terminal().sessions.map(session => session.id)),
    ids => {
      for (const id of lines.keys()) if (!ids.has(id)) lines.delete(id)
    }
  )

  // The snapshot is a reconciled store: the session object keeps its identity while its fields change,
  // so the effect must read the fields it mirrors (output, cwd, state) to be re-run by them.
  createEffect(() => {
    revision()
    const selected = session()
    return selected ? { ...selected } : null
  }, syncOutput)

  const startRename = (id: string, label: string) => {
    setName(label)
    setRenaming({ id, ticket: state().revision })
  }
  const commitRename = () => {
    const target = renaming()
    if (target) current()?.terminal.rename(target.ticket, target.id, name())
    setRenaming(null)
  }

  return (
    <div class={outputColumn}>
      <OutputToolbar
        id="terminal"
        actions={[
          {
            id: 'new',
            label: 'New Terminal',
            icon: 'plus',
            loading: terminal().creating,
            disabled: !terminal().available,
            run: () => current()?.terminal.create(state().revision)
          },
          {
            id: 'clear',
            label: 'Clear Terminal',
            icon: 'eraser',
            kbds: ['Ctrl', 'L'],
            disabled: !session()?.output && !hasInterrupt(),
            run: () => {
              const selected = session()
              if (!selected) return
              clear(selected)
              paintLine(selected)
            }
          },
          {
            id: 'kill',
            label: 'Kill Terminal',
            icon: 'trash-2',
            color: 'error',
            disabled: !session(),
            run: () => {
              const selected = session()
              if (selected) current()?.terminal.close(state().revision, selected.id)
            }
          }
        ]}
      />
      <Show
        when={terminal().available}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="monitor"
            title="The terminal lives in Salp Desktop"
            description="Open a project on disk in the desktop app to run commands in its folder."
          />
        }
      >
        <OutputSubbar>
          <TabsRoot
            class="min-w-0 flex-1"
            value={terminal().activeSessionId ?? ''}
            onValueChange={id => current()?.terminal.select(state().revision, id)}
          >
            <TabList ariaLabel="Terminal sessions" variant="panel" size="sm">
              <For each={terminal().sessions} keyed={session => session.id}>
                {entry => (
                  <TabTrigger
                    as="div"
                    value={entry().id}
                    onDblClick={() => startRename(entry().id, entry().label)}
                    onKeyDown={event => {
                      if (event.key === 'F2') {
                        event.preventDefault()
                        startRename(entry().id, entry().label)
                      }
                    }}
                  >
                    <Icon
                      name={
                        entry().state === 'running'
                          ? 'circle'
                          : entry().state === 'error'
                            ? 'circle-x'
                            : 'circle-slash'
                      }
                      size={10}
                      class={
                        entry().state === 'running'
                          ? 'text-[var(--salp-success)]'
                          : entry().state === 'error'
                            ? 'text-[var(--salp-danger)]'
                            : 'text-[var(--salp-text-dimmed)]'
                      }
                    />
                    <Show
                      when={renaming()?.id === entry().id}
                      fallback={<span class="max-w-40 truncate">{entry().label}</span>}
                    >
                      <SidebarInlineInput
                        label="Terminal name"
                        value={name()}
                        onValueChange={setName}
                        selectStem={false}
                        onCommit={commitRename}
                        onCancel={() => setRenaming(null)}
                      />
                    </Show>
                    <span class="text-3xs text-[var(--salp-text-dimmed)]">{entry().shell}</span>
                    <TabAction
                      icon="x"
                      label={`Kill ${entry().label}`}
                      tooltip="Kill"
                      onClick={() => current()?.terminal.close(state().revision, entry().id)}
                    />
                  </TabTrigger>
                )}
              </For>
            </TabList>
          </TabsRoot>
        </OutputSubbar>
        <Show when={terminal().error || session()?.error}>
          <SidebarNotice tone="danger">{terminal().error ?? session()?.error}</SidebarNotice>
        </Show>
        <Show
          when={terminal().sessions.length}
          fallback={
            <Empty
              variant="sidebar"
              compact
              icon="terminal"
              title="No terminal running"
              description="Start a session in the project folder to run commands."
              actions={
                <Button
                  size="sm"
                  icon="plus"
                  loading={terminal().creating}
                  onClick={() => current()?.terminal.create(state().revision)}
                >
                  New Terminal
                </Button>
              }
            />
          }
        >
          <Terminal
            ariaLabel="Native terminal"
            active={active('terminal')}
            readonly={!canType()}
            class="min-h-0 flex-1 cursor-text"
            onData={onTerminalData}
            onReady={next => {
              controller = next
              reset() // a fresh xterm starts empty
              syncOutput(untrack(session) ?? null)
            }}
          />
        </Show>
      </Show>
    </div>
  )
}
