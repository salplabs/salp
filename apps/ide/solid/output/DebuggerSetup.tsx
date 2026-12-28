import { createMemo, Show } from 'solid-js'
import {
  Badge,
  Button,
  Checkbox,
  CommandRow,
  Field,
  Icon,
  Input,
  Kbd,
  RadioGroup,
  Select
} from '@salpland/ui'
import { useOutput } from './OutputContext'
import { DebuggerConnection, MinecraftPlace, MinecraftSteps } from './DebuggerConnection'
import { moduleOf } from '../../app/workbench/debugger/scriptModules'

export function DebuggerSetup() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  const busy = () => debug().status !== 'idle'
  const module = createMemo(
    () =>
      moduleOf(debug().modules, debug().target) ??
      (debug().modules.length === 1 ? debug().modules[0] : null)
  )
  const copyCommand = async (command: string) => {
    if (!(await current()?.copy(state().revision, command))) throw new Error('Not copied')
  }
  const start = () => current()?.debugger.start(state().revision)
  /** Why Minecraft isn't attached although Salp waits for it. */
  const problem = () => {
    if (debug().status !== 'listening') return null
    const packs = debug().loadedPacks
    if (packs)
      return packs.length
        ? `Minecraft is connected and runs ${packs.join(', ')}, which Salp doesn’t recognize as this project. Turn on this project’s behavior pack in your world, or debug what’s loaded.`
        : 'Minecraft has no script packs loaded. Turn on this project’s behavior pack in your world.'
    return null
  }
  const listens = () => debug().mode === 'listen'
  /** Minecraft on this computer is connected already, so starting needs nothing there. */
  const ready = () => listens() && debug().bindHost === '127.0.0.1' && debug().minecraft.connected
  /** What Salp does now, or what starting does. */
  const status = () => {
    switch (debug().status) {
      case 'building':
        return 'Building scripts…'
      case 'connecting':
        return 'Connecting…'
      case 'listening':
        if (debug().minecraft.reloadWaits) return 'Return to Minecraft so it reloads the world.'
        return debug().loadedPacks ? 'Waiting for this project’s pack…' : 'Waiting for Minecraft…'
      default:
        if (debug().lastBuildFailed)
          return 'The build failed. Fix the errors in the Build panel, then try again.'
        return ready() ? 'Minecraft is connected. Debugging joins the open world.' : null
    }
  }
  const configure = (
    patch: Parameters<NonNullable<ReturnType<typeof current>>['debugger']['configure']>[2]
  ) => current()?.debugger.configure(state().revision, debug().sessionId, patch)
  const configurationReady = () =>
    !!debug().target &&
    (!debug().requiresPasscode ||
      debug().configured ||
      (!!debug().passcode && (debug().peerTrusted || debug().peerConfirmed)))
  return (
    <div class="@container min-h-0 flex-1 overflow-y-auto">
      <div class="flex flex-col gap-2.5 px-3 py-2.5">
        <Show
          when={debug().status === 'configuring'}
          fallback={
            <>
              <div class="flex flex-wrap items-center gap-2">
                <Show
                  when={!busy()}
                  fallback={
                    <Button
                      size="sm"
                      icon="square"
                      tone="default"
                      variant="subtle"
                      onClick={() => current()?.debugger.stop(state().revision, debug().sessionId)}
                    >
                      Cancel
                    </Button>
                  }
                >
                  <Button
                    size="sm"
                    icon="bug-play"
                    tone="primary"
                    variant="solid"
                    onClick={start}
                    trailing={
                      <Show when={debug().shortcuts.start.length}>
                        <Kbd keys={debug().shortcuts.start} size="xs" />
                      </Show>
                    }
                  >
                    Start debugging
                  </Button>
                </Show>
                <Show when={debug().modules.length > 1 && !busy()}>
                  <PackSelect />
                </Show>
                <Show when={listens()}>
                  <MinecraftPlace />
                </Show>
                <DebuggerConnection />
                <Show when={status()}>
                  {message => (
                    <span
                      role="status"
                      class={[
                        'text-xs',
                        debug().lastBuildFailed && !busy()
                          ? 'text-[var(--salp-danger)]'
                          : 'text-[var(--salp-text-muted)]'
                      ]}
                    >
                      {message()}
                    </span>
                  )}
                </Show>
              </div>
              <Show when={debug().needsRejoin}>
                <div class="flex flex-wrap items-center gap-2">
                  <span role="status" class="text-xs text-[var(--salp-warning)]">
                    To debug this pack, everyone in the world must rejoin it.
                  </span>
                  <Button
                    size="sm"
                    variant="subtle"
                    onClick={() =>
                      current()?.debugger.rejoinWorld(state().revision, debug().sessionId)
                    }
                  >
                    Rejoin world
                  </Button>
                </div>
              </Show>
              <Show when={problem()}>
                {message => (
                  <div class="flex flex-wrap items-center gap-2">
                    <span role="status" class="text-xs text-[var(--salp-warning)]">
                      {message()}
                    </span>
                    <Show when={debug().loadedPacks?.length}>
                      <Button
                        size="sm"
                        variant="subtle"
                        onClick={() =>
                          current()?.debugger.debugLoadedPack(state().revision, debug().sessionId)
                        }
                      >
                        Debug it anyway
                      </Button>
                    </Show>
                  </div>
                )}
              </Show>
              <p class="text-xs text-[var(--salp-text-muted)]">
                <Show
                  when={module()}
                  fallback={
                    debug().modules.length > 1
                      ? `${debug().modules.length} script packs found. Choose one to debug.`
                      : 'No script module found. Add one to your behavior pack’s manifest.json.'
                  }
                >
                  {pack => (
                    <>
                      {`${pack().name} must be one of the world’s behavior packs. `}
                      <Show when={pack().outputPath}>
                        <Button
                          variant="link"
                          size="xs"
                          onClick={() =>
                            current()?.debugger.revealOutput(state().revision, pack().outputPath!)
                          }
                        >
                          Show compiled pack
                        </Button>
                      </Show>
                    </>
                  )}
                </Show>
              </p>
              <Show
                when={listens()}
                fallback={
                  <CommandRow
                    class="max-w-xl"
                    label="Run this in Minecraft before you start"
                    command={debug().commandToCopy}
                    onCopy={copyCommand}
                  />
                }
              >
                <Show when={!ready() && !debug().loadedPacks && !debug().needsRejoin}>
                  <MinecraftSteps link={debug().link} />
                </Show>
              </Show>
            </>
          }
        >
          <form
            aria-label="Choose script pack"
            class="flex flex-col gap-3"
            onSubmit={event => {
              event.preventDefault()
              if (configurationReady())
                current()?.debugger.finishConfiguration(state().revision, debug().sessionId)
            }}
          >
            <div class="flex items-center gap-2">
              <Icon name="plug-zap" size={20} class="text-[var(--salp-success)]" />
              <div class="flex-1">
                <h3 class="text-sm text-[var(--salp-text-highlighted)]">Minecraft connected</h3>
                <p class="text-xs text-[var(--salp-text-muted)]">
                  {`From ${debug().peerAddress}${debug().peerTrusted ? ' (this computer)' : ''}`}
                </p>
              </div>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => current()?.debugger.stop(state().revision, debug().sessionId)}
              >
                Cancel
              </Button>
            </div>
            <RadioGroup
              label="Which script pack do you want to debug?"
              value={
                debug().plugins.find(
                  plugin => plugin.moduleUuid.toLowerCase() === debug().target.toLowerCase()
                )?.moduleUuid ?? null
              }
              onValueChange={target => configure({ target })}
              disabled={debug().configurationBusy || debug().configured}
              options={debug().plugins.map(plugin => ({
                value: plugin.moduleUuid,
                label: <span>{plugin.name}</span>,
                detail: (
                  <>
                    <span class="min-w-0 flex-1 truncate font-mono text-2xs text-[var(--salp-text-dimmed)]">
                      {plugin.moduleUuid}
                    </span>
                    <Show when={moduleOf(debug().modules, plugin.moduleUuid)}>
                      <Badge tone="primary" size="xs">
                        This project
                      </Badge>
                    </Show>
                  </>
                )
              }))}
            />
            <Show when={debug().requiresPasscode && !debug().configured}>
              <Field
                label="Debugger passcode"
                size="sm"
                description="Shown by Minecraft or set in the server’s script debugger settings. It is never saved."
              >
                <Input
                  size="sm"
                  value={debug().passcode}
                  onValueChange={passcode => configure({ passcode })}
                  type="password"
                  inputProps={{ autocomplete: 'off' }}
                  disabled={debug().configurationBusy}
                />
              </Field>
              <Show when={!debug().peerTrusted}>
                <Checkbox
                  size="sm"
                  checked={debug().peerConfirmed}
                  onCheckedChange={peerConfirmed => configure({ peerConfirmed })}
                  disabled={debug().configurationBusy}
                  label={`${debug().peerAddress} is my Minecraft computer — send the passcode to it`}
                />
              </Show>
            </Show>
            <Button
              type="submit"
              size="sm"
              icon="bug-play"
              tone="primary"
              loading={debug().configurationBusy}
              disabled={!configurationReady()}
            >
              Start debugging
            </Button>
          </form>
        </Show>
      </div>
    </div>
  )
}
/** A connection debugs one pack, so a project with several needs the choice first. */
function PackSelect() {
  const { state, current } = useOutput()
  const debug = () => state().debugger
  return (
    <Select
      size="sm"
      ariaLabel="Script pack to debug"
      placeholder="Script pack"
      value={debug().target || null}
      onValueChange={target => {
        if (target) current()?.debugger.configure(state().revision, debug().sessionId, { target })
      }}
      options={debug().modules.map(module => ({ value: module.moduleUuid, label: module.name }))}
    />
  )
}
