import { createSignal, Match, Show, Switch } from 'solid-js'
import {
  MINECRAFT_LINK_PORT,
  type MinecraftLinkState,
  type MinecraftSetup
} from '@salpland/protocol'
import { Button, CommandRow, Field, Input } from '@salpland/ui'
import { AboutMinecraftConnection } from './AboutMinecraftConnection'

const OPEN_WORLD_COMMAND = `/script debugger connect localhost ${MINECRAFT_LINK_PORT}`

/** Minecraft on this computer, as everything that uses its connection shows it. */
export type MinecraftState = {
  /** How the connection is doing; null while nothing waits for it. */
  link: MinecraftLinkState | null
  /** Whether Minecraft connects its worlds to Salp by itself; null until known. */
  setup: MinecraftSetup | null
  /** The Minecraft editions the setup changes, by name. */
  games: readonly string[]
}

/**
 * The next step that connects Minecraft to Salp. The connection window, the
 * debugger and Performance all show this, so setting it up once is enough.
 */
export function MinecraftConnection(props: {
  minecraft: MinecraftState
  /** What to run in Minecraft on another device; without it, this computer is meant. */
  remoteCommand?: string | null
  onSetUp(): void
  onUnlock(passcode: string): void
  /** Rejects when the clipboard doesn't take it. */
  onCopy(text: string): Promise<void>
}) {
  const link = () => props.minecraft.link
  return (
    <div class="flex max-w-xl flex-col gap-2 text-xs leading-relaxed text-[var(--salp-text)]">
      <Switch>
        <Match when={link() === 'portInUse'}>
          <p role="status" class="text-[var(--salp-warning)]">
            {`Port ${MINECRAFT_LINK_PORT} is in use by another program. Salp connects once it’s free.`}
          </p>
        </Match>
        <Match when={props.remoteCommand}>
          {command => (
            <>
              <CommandRow
                label="Run this in chat on the other device"
                command={command()}
                onCopy={text => props.onCopy(text)}
              />
              <p class="text-[var(--salp-text-muted)]">
                Both devices must be on the same network, and this computer’s firewall must let Salp
                through.
              </p>
            </>
          )}
        </Match>
        <Match when={link() === 'passcodeNeeded' || link() === 'passcodeWrong'}>
          <Show when={link() === 'passcodeWrong'}>
            <p role="status" class="text-[var(--salp-warning)]">
              Minecraft didn’t accept that passcode. Enter it again, then reopen the world.
            </p>
          </Show>
          <PasscodeForm onSubmit={passcode => props.onUnlock(passcode)} />
        </Match>
        <Match when={true}>
          <Setup minecraft={props.minecraft} onSetUp={() => props.onSetUp()} />
          <CommandRow
            label="World already open? Run this in chat, with cheats on"
            command={OPEN_WORLD_COMMAND}
            onCopy={text => props.onCopy(text)}
          />
        </Match>
      </Switch>
    </div>
  )
}

/** The settings in Minecraft that connect worlds as they open: Salp changes them where it can. */
function Setup(props: { minecraft: MinecraftState; onSetUp(): void }) {
  const setup = () => props.minecraft.setup
  return (
    <Switch>
      <Match when={setup() === 'done'}>
        <p role="status">Open a world in Minecraft. It connects by itself.</p>
      </Match>
      <Match when={setup() === 'running'}>
        <p role="status">
          {`Quit ${props.minecraft.games.join(' and ') || 'Minecraft'} once to finish the setup. Salp makes the change as soon as the game is closed, so keep Salp open.`}
        </p>
      </Match>
      <Match when={setup() === 'needed' || setup() === 'otherDebugger'}>
        <p>
          <AboutMinecraftConnection
            replaces={setup() === 'otherDebugger'}
            games={props.minecraft.games}
          />
        </p>
        <Button class="self-start" size="sm" variant="outline" onClick={() => props.onSetUp()}>
          Set up Minecraft
        </Button>
      </Match>
      <Match when={setup() === 'unknown'}>
        <p>
          Salp found no Minecraft on this computer. If it is here, do this once in its Settings →
          Creator:
        </p>
        <ul class="list-disc pl-5">
          <li>Turn on Attach Debugger on Load.</li>
          <li>
            Choose <strong>connect</strong>, keep <strong>localhost</strong> and set the port to{' '}
            <strong>{MINECRAFT_LINK_PORT}</strong>.
          </li>
        </ul>
      </Match>
    </Switch>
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
