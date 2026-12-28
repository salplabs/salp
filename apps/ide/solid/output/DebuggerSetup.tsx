import { createMemo, For, Show } from 'solid-js'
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
  Select,
  Spinner,
  classes
} from '@salpland/ui'
import { useOutput } from './OutputContext'
import { DebuggerConnection, MinecraftCard } from './DebuggerConnection'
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
  const listens = () => debug().mode === 'listen'
  const name = () => module()?.name ?? 'your scripts'
  /** What Salp does now or needs, or what starting does. */
  const hint = (): { title: string; detail: string; tone?: 'warning' | 'danger' } => {
    const packs = debug().loadedPacks
    switch (debug().status) {
      case 'building':
        return { title: 'Building scripts…', detail: 'Salp adds source maps for your breakpoints.' }
      case 'connecting':
        return { title: 'Connecting…', detail: `Salp joins the world to debug ${name()}.` }
      case 'listening':
        if (debug().needsRejoin)
          return {
            title: 'The world must reload',
            detail: `Minecraft debugs another pack. To debug ${name()}, everyone in the world rejoins it.`,
            tone: 'warning'
          }
        if (packs?.length)
          return {
            title: `${name()} isn’t in this world`,
            detail: `Turn on its behavior pack there. Minecraft runs ${packs.map(pack => pack.name).join(', ')}.`,
            tone: 'warning'
          }
        if (packs)
          return {
            title: 'This world has no scripts',
            detail: `Turn on the behavior pack of ${name()} there.`,
            tone: 'warning'
          }
        if (debug().minecraft.reloadWaits)
          return { title: 'Return to Minecraft', detail: 'The world reloads once you do.' }
        return { title: 'Waiting for Minecraft…', detail: `Open a world that uses ${name()}.` }
      default:
        if (debug().lastBuildFailed)
          return {
            title: 'The build failed',
            detail: 'Fix the errors in the Build panel, then try again.',
            tone: 'danger'
          }
        if (!debug().modules.length)
          return {
            title: 'No scripts to debug',
            detail: 'Add a script module to your behavior pack’s manifest.json.'
          }
        if (!module())
          return { title: 'Debug your scripts', detail: 'Choose which script pack to debug.' }
        return {
          title: `Debug ${name()}`,
          detail: 'Pause at breakpoints and step through your code while the world runs.'
        }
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
      <div class="p-3">
        <Show
          when={debug().status === 'configuring'}
          fallback={
            <div class="mx-auto grid max-w-5xl grid-cols-1 items-center gap-x-6 gap-y-4 @2xl:grid-cols-2">
              <div class="flex min-w-0 flex-col items-start gap-3 @2xl:ps-3">
                <div role="status">
                  <h3
                    class={classes(
                      'flex items-center gap-2 text-sm font-semibold',
                      hint().tone === 'danger'
                        ? 'text-[var(--salp-danger)]'
                        : hint().tone === 'warning'
                          ? 'text-[var(--salp-warning)]'
                          : 'text-[var(--salp-text-highlighted)]'
                    )}
                  >
                    <Show when={busy() && !hint().tone}>
                      <Spinner size="sm" />
                    </Show>
                    {hint().title}
                  </h3>
                  <p class="mt-1 text-xs leading-relaxed text-[var(--salp-text-muted)]">
                    {hint().detail}
                  </p>
                </div>
                <Show when={debug().modules.length > 1 && !busy()}>
                  <PackSelect />
                </Show>
                <div class="flex flex-wrap items-center gap-2">
                  <Show
                    when={!busy()}
                    fallback={
                      <>
                        <Show when={debug().needsRejoin}>
                          <Button
                            size="sm"
                            tone="primary"
                            onClick={() =>
                              current()?.debugger.rejoinWorld(state().revision, debug().sessionId)
                            }
                          >
                            Rejoin world
                          </Button>
                        </Show>
                        <For
                          each={debug().status === 'listening' ? (debug().loadedPacks ?? []) : []}
                          keyed={false}
                        >
                          {pack => (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                current()?.debugger.debugLoadedPack(
                                  state().revision,
                                  debug().sessionId,
                                  pack().moduleUuid
                                )
                              }
                            >
                              {debug().loadedPacks?.length === 1
                                ? 'Debug it anyway'
                                : `Debug ${pack().name} anyway`}
                            </Button>
                          )}
                        </For>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            current()?.debugger.stop(state().revision, debug().sessionId)
                          }
                        >
                          Cancel
                        </Button>
                      </>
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
                  <Show when={module()?.outputPath}>
                    {path => (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="folder-open"
                        onClick={() => current()?.debugger.revealOutput(state().revision, path())}
                      >
                        Show pack
                      </Button>
                    )}
                  </Show>
                </div>
              </div>
              <Show
                when={listens()}
                fallback={
                  <section
                    aria-label="Minecraft"
                    class="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] p-3"
                  >
                    <div class="flex items-center gap-2">
                      <h4 class="flex-1 text-ui font-medium text-[var(--salp-text-highlighted)]">
                        {`Salp connects to ${debug().host}:${debug().port}`}
                      </h4>
                      <DebuggerConnection />
                    </div>
                    <CommandRow
                      label="Run in chat before you start"
                      command={debug().listenCommand}
                      onCopy={copyCommand}
                    />
                  </section>
                }
              >
                <MinecraftCard
                  link={debug().link}
                  connected={
                    busy()
                      ? 'It keeps running while Salp gets ready.'
                      : 'Debugging joins the open world. It keeps running.'
                  }
                  settings={<DebuggerConnection />}
                />
              </Show>
            </div>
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
