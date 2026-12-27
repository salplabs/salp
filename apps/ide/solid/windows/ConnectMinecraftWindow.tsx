import { createSignal, Match, Show, Switch } from 'solid-js'
import { MINECRAFT_LINK_PORT, type MinecraftSetup } from '@salpland/protocol'
import { Button, Field, IconButton, Input, SidebarNotice, Window } from '@salpland/ui'
import { AboutMinecraftConnection } from './AboutMinecraftConnection'
import { CopyLine } from './CopyLine'
import type { LiveReloadModel } from './deviceContracts'
import { useWindowModel } from './useWindowModel'

const OPEN_WORLD_COMMAND = `/script debugger connect localhost ${MINECRAFT_LINK_PORT}`

/** Connects Minecraft on this computer, so builds reload its world. What they reload is a setting. */
export function ConnectMinecraftWindow(props: { model: LiveReloadModel }) {
  const state = useWindowModel(() => props.model)
  const commands = () => props.model.commands
  const status = () => state().status
  let done: HTMLButtonElement | undefined
  return (
    <Window
      open={state().open}
      size="md"
      title="Minecraft Connection"
      icon="refresh-cw"
      description="Reload your world in Minecraft after each build."
      initialFocus={() => done}
      headerActions={
        <IconButton
          icon="settings"
          label="Settings"
          size="sm"
          variant="ghost"
          onClick={() => commands().openSettings()}
        />
      }
      onOpenChange={open => {
        if (!open) commands().close()
      }}
    >
      <div class="space-y-5">
        <Show when={state().error}>
          {message => <SidebarNotice tone="danger">{message()}</SidebarNotice>}
        </Show>
        <Switch>
          <Match when={!state().reaches}>
            <SidebarNotice tone="warning">
              This profile doesn’t build into Minecraft on this computer, so there is nothing to
              reload. Pick another one, such as dev.
            </SidebarNotice>
          </Match>
          <Match when={status()?.link === 'passcodeNeeded' || status()?.link === 'passcodeWrong'}>
            <Show when={status()?.link === 'passcodeWrong'}>
              <SidebarNotice tone="warning">
                Minecraft didn’t accept that passcode. Enter it again, then reopen the world.
              </SidebarNotice>
            </Show>
            <PasscodeForm onSubmit={passcode => commands().unlock(passcode)} />
          </Match>
          <Match when={status()?.link === 'confirmWorld'}>
            <section class="space-y-3">
              <p class="text-sm">
                Is the open world the one you test in? Salp can’t find this project’s packs in it,
                so builds leave it alone until you reload it once.
              </p>
              <Button size="sm" variant="outline" onClick={() => commands().reload()}>
                Reload this world
              </Button>
            </section>
          </Match>
          <Match when={status()?.link === 'connected'}>
            <Show when={status()?.refused}>
              <SidebarNotice tone="warning">
                Couldn’t open the world again. Type /reload all in Minecraft’s chat, or leave the
                world and open it yourself.
              </SidebarNotice>
            </Show>
            <p class="text-sm" role="status">
              {status()?.minecraft === 1
                ? 'Minecraft is connected. Builds reload its world, and you can debug its scripts.'
                : `${status()?.minecraft} Minecraft clients are connected.`}
            </p>
          </Match>
          <Match when={status()?.link}>
            {link => (
              <section class="space-y-3">
                <Setup
                  setup={state().setup}
                  games={state().games}
                  onSetUp={() => commands().setUp()}
                />
                <p class="text-sm">In a world that’s already open, run this in chat:</p>
                <CopyLine
                  text={OPEN_WORLD_COMMAND}
                  label="Copy command"
                  onCopy={text => commands().copy(text)}
                />
                <p class="text-xs text-[var(--salp-text-muted)]" role="status">
                  {link() === 'portInUse'
                    ? `Port ${MINECRAFT_LINK_PORT} is in use by another program. Salp keeps trying.`
                    : 'Not connected yet. The world needs cheats turned on.'}
                </p>
              </section>
            )}
          </Match>
        </Switch>
        <Show when={state().reaches && status()?.policy === 'manual'}>
          <div class="flex items-center justify-between gap-4">
            <p class="text-sm">
              Auto-reload is off for this project. You can still use Run → Reload Minecraft World.
            </p>
            <Button size="sm" variant="outline" onClick={() => commands().turnOn()}>
              Turn on
            </Button>
          </div>
        </Show>
        <div class="flex justify-end">
          <Button
            ref={element => (done = element)}
            size="sm"
            tone="primary"
            onClick={() => commands().close()}
          >
            Done
          </Button>
        </div>
      </div>
    </Window>
  )
}

/** The setting in Minecraft that connects worlds as they open: Salp changes it where it can. */
function Setup(props: { setup: MinecraftSetup | null; games: readonly string[]; onSetUp(): void }) {
  const offered = () =>
    props.setup !== null && ['needed', 'otherDebugger', 'running'].includes(props.setup)
  return (
    <Show
      when={props.setup !== 'done'}
      fallback={<p class="text-sm">Minecraft is set up. Open a world and it connects by itself.</p>}
    >
      <Show when={offered()}>
        <p class="text-sm">
          <AboutMinecraftConnection
            replaces={props.setup === 'otherDebugger'}
            games={props.games}
          />
        </p>
        <Show
          when={props.setup === 'running'}
          fallback={
            <Button size="sm" variant="outline" onClick={() => props.onSetUp()}>
              Set up Minecraft
            </Button>
          }
        >
          <SidebarNotice tone="neutral">
            Quit {props.games.join(' and ') || 'Minecraft'} once to finish the setup. Salp makes the
            change as soon as the game is closed, so keep Salp open.
          </SidebarNotice>
        </Show>
      </Show>
      <p class="text-sm">
        {offered()
          ? 'Or change it yourself in Minecraft, under Settings → Creator:'
          : 'Set this up once in Minecraft, under Settings → Creator:'}
      </p>
      <ul class="list-disc space-y-1 pl-5 text-sm">
        <li>Turn on Attach Debugger on Load.</li>
        <li>
          Choose <strong>connect</strong>, keep <strong>localhost</strong> and set the port to{' '}
          <strong>{MINECRAFT_LINK_PORT}</strong>.
        </li>
      </ul>
    </Show>
  )
}

function PasscodeForm(props: { onSubmit(passcode: string): void }) {
  const [passcode, setPasscode] = createSignal('')
  return (
    <form
      class="flex items-end gap-2"
      onSubmit={event => {
        event.preventDefault()
        // The field's own text: submitting can come before the signal updates.
        const text = event.currentTarget.querySelector('input')?.value
        if (text) props.onSubmit(text)
      }}
    >
      <Field
        label="Debugger passcode"
        size="sm"
        description="Minecraft asks for the one in its Creator settings. Salp keeps it until you quit."
      >
        <Input
          size="sm"
          type="password"
          value={passcode()}
          onValueChange={setPasscode}
          inputProps={{ autocomplete: 'off' }}
        />
      </Field>
      <Button type="submit" size="sm" tone="primary">
        Connect
      </Button>
    </form>
  )
}
