import { MINECRAFT_LINK_PORT } from '@salpland/protocol'
import { createMemo, createSignal, Show } from 'solid-js'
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
import { DebuggerConnection } from './DebuggerConnection'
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
  /** The command last copied, so listening can say it is ready to paste. */
  const [copied, setCopied] = createSignal<string | null>(null)
  const copyCommand = async (command: string) => {
    if (!(await current()?.copy(state().revision, command))) throw new Error('Not copied')
    setCopied(command)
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
    if (debug().link === 'portInUse')
      return `Port ${MINECRAFT_LINK_PORT} is in use, maybe by another Salp window. Salp keeps trying.`
    if (debug().link === 'passcodeWrong')
      return 'Minecraft didn’t accept the passcode. Reopen the world to enter it again.'
    return null
  }
  /** Minecraft on this computer is connected already, so starting needs nothing there. */
  const ready = () =>
    !busy() &&
    debug().minecraftConnected &&
    debug().mode === 'listen' &&
    debug().bindHost === '127.0.0.1'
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
      {/* Sized for the default ~208px bottom panel: three flat steps over one action row. */}
      <div class="flex flex-col gap-2.5 px-3 py-2.5">
        <Show
          when={debug().status === 'configuring'}
          fallback={
            <>
              <ol
                class="grid grid-cols-1 gap-x-5 gap-y-2 @2xl:grid-cols-3"
                aria-label="Debug scripts in Minecraft"
              >
                <SetupStep
                  number={1}
                  active={debug().status === 'building'}
                  done={busy() && debug().status !== 'building'}
                  error={debug().lastBuildFailed}
                  title={
                    debug().status === 'building'
                      ? 'Building scripts…'
                      : debug().lastBuildFailed
                        ? 'Build failed'
                        : 'Build scripts'
                  }
                >
                  {debug().lastBuildFailed
                    ? 'Fix the errors in the Build panel, then try again.'
                    : debug().buildFirst
                      ? 'A development build with source maps runs automatically.'
                      : 'Automatic builds are off. Build in debug mode yourself.'}
                </SetupStep>
                <SetupStep
                  number={2}
                  done={busy() && !debug().loadedPacks}
                  error={!!debug().loadedPacks}
                  title="Enable the pack in a world"
                >
                  <Show
                    when={module()}
                    fallback={
                      debug().modules.length > 1 ? (
                        <>
                          {`${debug().modules.length} script packs found. Choose one to debug.`}
                          <Show when={!busy()}>
                            <PackSelect />
                          </Show>
                        </>
                      ) : (
                        'No script module found. Add one to your behavior pack’s manifest.json.'
                      )
                    }
                  >
                    {pack => (
                      <>
                        {`Add ${pack().name} to the world’s behavior packs.`}
                        <Show when={debug().modules.length > 1 && !busy()}>
                          <PackSelect />
                        </Show>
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
                </SetupStep>
                <SetupStep
                  number={3}
                  active={debug().status === 'listening' || debug().status === 'connecting'}
                  done={ready()}
                  title={
                    ready()
                      ? 'Minecraft is connected'
                      : debug().status === 'listening'
                        ? debug().loadedPacks
                          ? 'Waiting for this project’s pack…'
                          : 'Waiting for Minecraft…'
                        : debug().status === 'connecting'
                          ? 'Connecting…'
                          : 'Connect from Minecraft'
                  }
                >
                  <Show
                    when={!ready()}
                    fallback="Start debugging to join the open world. It keeps running."
                  >
                    <Show when={debug().mode === 'listen'}>
                      {debug().bindHost === '127.0.0.1'
                        ? 'With Attach Debugger on Load on in Minecraft’s Creator settings, worlds connect by themselves.'
                        : 'Minecraft on the other device connects when you run this command.'}
                    </Show>
                    <CommandRow
                      class="mt-1"
                      label={
                        debug().mode === 'attach'
                          ? 'Run this in Minecraft before you start'
                          : debug().bindHost === '127.0.0.1'
                            ? 'For a world that’s already open, run this in chat'
                            : 'Run this in Minecraft after you start'
                      }
                      command={debug().commandToCopy}
                      onCopy={copyCommand}
                    />
                  </Show>
                </SetupStep>
              </ol>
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
                <DebuggerConnection />
                <Show when={debug().needsRejoin}>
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
                </Show>
                <Show when={problem()}>
                  {message => (
                    <span role="status" class="text-xs text-[var(--salp-warning)]">
                      {message()}
                    </span>
                  )}
                </Show>
                <Show when={debug().status === 'listening' && debug().loadedPacks?.length}>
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
                <Show
                  when={
                    !problem() &&
                    debug().status === 'listening' &&
                    copied() === debug().commandToCopy
                  }
                >
                  <span role="status" class="text-xs text-[var(--salp-text-muted)]">
                    Command copied. Paste it into chat (press T in Minecraft).
                  </span>
                </Show>
              </div>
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
function SetupStep(props: {
  number: number
  title: string
  active?: boolean
  done?: boolean
  error?: boolean
  children: import('@solidjs/web').JSX.Element
}) {
  return (
    <li class="flex min-w-0 items-start gap-2">
      <span
        class={[
          'mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--salp-surface-elevated)] text-2xs tabular-nums',
          {
            'text-[var(--salp-accent)]': props.active,
            'text-[var(--salp-success)]': props.done,
            'text-[var(--salp-danger)]': props.error
          }
        ]}
      >
        <Show when={props.active || props.done || props.error} fallback={props.number}>
          <Icon
            name={props.active ? 'loader-circle' : props.error ? 'x' : 'check'}
            class={{ 'animate-spin': props.active }}
            size={12}
          />
        </Show>
      </span>
      <div class="min-w-0 flex-1">
        <h4 class="text-xs font-medium text-[var(--salp-text-highlighted)]">{props.title}</h4>
        <div class="mt-0.5 text-2xs leading-snug text-[var(--salp-text-muted)]">
          {props.children}
        </div>
      </div>
    </li>
  )
}
