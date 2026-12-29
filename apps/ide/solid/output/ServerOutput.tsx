import { createMemo, createEffect, createSignal, For, Show } from 'solid-js'
import type { BdsServerState } from '@salpland/ide-runtime/protocol'
import {
  Button,
  createInputHistory,
  Divider,
  Empty,
  Icon,
  Input,
  LogViewport,
  SidebarNotice,
  Spinner,
  ToolbarButton,
  Tooltip,
  TooltipArea,
  classes
} from '@salpland/ui'
import { useOutput } from './OutputContext'
import { OutputToolbar } from './OutputToolbar'
import { OutputSubbar, outputColumn } from './OutputParts'

const stateLabels: Record<BdsServerState, string> = {
  stopped: 'Stopped',
  installing: 'Preparing',
  starting: 'Starting',
  running: 'Running',
  stopping: 'Stopping',
  failed: 'Failed'
}
const stateTone: Record<BdsServerState, string> = {
  stopped: 'text-[var(--salp-text-dimmed)]',
  installing: 'text-[var(--salp-info)]',
  starting: 'text-[var(--salp-info)]',
  running: 'text-[var(--salp-success)]',
  stopping: 'text-[var(--salp-warning)]',
  failed: 'text-[var(--salp-danger)]'
}
const levelTone = {
  error: 'text-[var(--salp-danger)]',
  warning: 'text-[var(--salp-warning)]',
  info: ''
} as const
export function ServerOutput() {
  const { state, current, active } = useOutput()
  const server = () => state().server
  const status = () => server().status
  const serverState = (): BdsServerState => status()?.state ?? 'stopped'
  const busy = () =>
    serverState() === 'installing' || serverState() === 'starting' || serverState() === 'stopping'
  const running = () => serverState() === 'running'
  const [command, setCommand] = createSignal('')
  const ticket = () => state().revision
  let input: HTMLInputElement | undefined
  let history: string[] = []
  const recall = createInputHistory({
    entries: () => history,
    read: () => input?.value ?? command(),
    write: value => {
      setCommand(value)
      if (input) input.value = value
    }
  })

  createEffect(
    createMemo(() => state().revision),
    () => {
      setCommand('')
      history = []
    }
  )

  const submit = () => {
    // The DOM value is current even before the typed text publishes reactively.
    const text = (input?.value ?? command()).trim()
    if (!text || !running()) return
    if (history.at(-1) !== text) history = [...history, text].slice(-100)
    recall.reset()
    setCommand('')
    current()?.server.command(ticket(), text)
  }

  return (
    <div class={outputColumn}>
      <OutputToolbar
        id="server"
        actions={[
          running() || busy()
            ? {
                id: 'stop',
                label: 'Stop Server',
                icon: 'square',
                loading: serverState() === 'stopping',
                disabled: !server().available,
                run: () => current()?.server.stop(ticket())
              }
            : {
                id: 'start',
                label: 'Start Server',
                icon: 'play',
                disabled:
                  !server().available ||
                  !status()?.eulaAccepted ||
                  status()?.runtime === 'unsupported',
                run: () => current()?.server.start(ticket())
              },
          {
            id: 'restart',
            label: 'Restart Server',
            icon: 'rotate-cw',
            disabled: !running(),
            run: () => current()?.server.restart(ticket())
          },
          {
            id: 'worlds',
            label: 'Manage Worlds',
            icon: 'globe-2',
            disabled: !server().available,
            run: () => current()?.server.manageWorlds(ticket())
          },
          {
            id: 'options',
            label: 'Server Options…',
            icon: 'settings-2',
            disabled: !server().available,
            run: () => current()?.server.openSettings(ticket())
          },
          {
            id: 'clear',
            label: 'Clear Log',
            icon: 'list-x',
            disabled: !server().log.length,
            run: () => current()?.server.clearLog(ticket())
          }
        ]}
      />
      <Show
        when={server().available}
        fallback={
          <Empty
            variant="sidebar"
            compact
            icon="server"
            title="Dedicated servers run in Salp Desktop"
            description="Open a project on disk in the desktop app to test it on a local Bedrock Dedicated Server."
          />
        }
      >
        <OutputSubbar>
          <span
            role="status"
            class={classes('flex items-center gap-1.5 font-medium', stateTone[serverState()])}
          >
            <Show
              when={busy()}
              fallback={
                <Icon
                  name={
                    running()
                      ? 'circle-check'
                      : serverState() === 'failed'
                        ? 'circle-x'
                        : 'circle-dashed'
                  }
                  size={14}
                />
              }
            >
              <Spinner size="sm" />
            </Show>
            {stateLabels[serverState()]}
          </span>
          <Show when={status()?.version ?? status()?.installedVersion}>
            <span>{`${status()?.version ?? status()?.installedVersion} · ${status()?.edition === 'preview' ? 'Preview' : 'Stable'}`}</span>
          </Show>
          <Show when={status()?.world}>
            <span class="flex items-center gap-1">
              <Icon name="globe" size={12} />
              {status()?.world}
            </span>
          </Show>
          <For each={status()?.addresses ?? []}>
            {address => (
              <Tooltip
                content="Copy address"
                trigger={attributes => (
                  <Button
                    {...attributes}
                    variant="ghost"
                    size="2xs"
                    icon="wifi"
                    class="font-mono"
                    aria-label={`Copy server address ${address}`}
                    label={address}
                    onClick={() => void current()?.copy(ticket(), address)}
                  />
                )}
              />
            )}
          </For>
          <Show when={status()?.message && !running()}>
            <TooltipArea class="min-w-0 flex-1 truncate" content={status()?.message ?? undefined}>
              {status()?.message}
            </TooltipArea>
          </Show>
          <span class="flex-1" />
          <Show when={status()?.runtimeNote}>
            <TooltipArea content={status()?.runtimeNote ?? undefined}>
              <Icon name="info" size={14} />
            </TooltipArea>
          </Show>
        </OutputSubbar>
        <Show when={server().error}>
          <SidebarNotice tone="danger">{server().error}</SidebarNotice>
        </Show>
        <Show when={status()?.localNetworkBlocked}>
          <SidebarNotice tone="warning">
            <div class="flex flex-wrap items-center gap-2">
              <span class="min-w-0 flex-1">
                macOS is blocking Salp from your local network, so phones, tablets and consoles
                cannot join. Allow Salp under Privacy &amp; Security → Local Network; the server
                picks it up without a restart.
              </span>
              <Button
                size="sm"
                icon="external-link"
                onClick={() => current()?.server.openLocalNetworkSettings(ticket())}
              >
                Open Settings
              </Button>
            </div>
          </SidebarNotice>
        </Show>
        <Show when={status() && !status()!.eulaAccepted}>
          <SidebarNotice tone="neutral">
            <div class="flex flex-wrap items-center gap-2">
              <span class="min-w-0 flex-1">
                Bedrock Dedicated Server is Mojang software. Downloading and running it requires
                accepting the Minecraft End User License Agreement.
              </span>
              <Button
                size="sm"
                variant="ghost"
                icon="external-link"
                onClick={() => current()?.server.openEula(ticket())}
              >
                Read EULA
              </Button>
              <Button
                size="sm"
                icon="check"
                loading={server().pending !== null}
                onClick={() => current()?.server.acceptEula(ticket())}
              >
                Accept
              </Button>
            </div>
          </SidebarNotice>
        </Show>
        <>
          <LogViewport
            active={active('server')}
            ariaLabel="Server console"
            class="min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-xs leading-5 select-text [&_*]:select-text"
          >
            <Show
              when={server().log.length}
              fallback={
                <Empty
                  class="font-sans leading-normal"
                  variant="panel"
                  icon="server"
                  title="No server output yet"
                  description="Start the server to test the latest development build on phones, tablets and consoles in this network. Every build reloads it automatically."
                  actions={
                    <Button
                      size="sm"
                      icon="play"
                      disabled={!status()?.eulaAccepted || running() || busy()}
                      onClick={() => current()?.server.start(ticket())}
                    >
                      Start Server
                    </Button>
                  }
                />
              }
            >
              <For each={server().log} keyed={entry => entry.seq}>
                {entry => (
                  <div class={classes('whitespace-pre-wrap break-words', levelTone[entry().level])}>
                    {entry().text}
                  </div>
                )}
              </For>
            </Show>
          </LogViewport>
          <Divider decorative spacing="none" />
          <form
            class="flex shrink-0 items-center gap-2 px-2 py-1.5"
            onSubmit={event => {
              event.preventDefault()
              submit()
            }}
          >
            <span class="shrink-0 font-mono text-xs text-[var(--salp-accent)]">/</span>
            <Input
              class="min-w-0 flex-1"
              size="sm"
              ariaLabel="Server command"
              disabled={!running()}
              value={command()}
              onValueChange={setCommand}
              inputRef={element => {
                input = element
              }}
              placeholder={
                running()
                  ? 'Run a server command, e.g. reload or give @a diamond (↑/↓ history)'
                  : 'Start the server to run commands'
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
              label="Run Command"
              variant="ghost"
              size="xs"
              tone="primary"
              disabled={!running() || !command().trim()}
            />
          </form>
        </>
      </Show>
    </div>
  )
}
