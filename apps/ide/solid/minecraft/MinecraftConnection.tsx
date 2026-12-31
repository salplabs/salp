import { createSignal, Show } from 'solid-js'
import {
  MINECRAFT_LINK_PORT,
  type MinecraftLinkState,
  type MinecraftSetup
} from '@salplabs/protocol'
import { Button, CommandRow, Field, Icon, Input, classes } from '@salplabs/ui'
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

type Step = {
  title: string
  detail: string
  icon: string
  tone?: 'success' | 'warning'
}

/**
 * The next step that connects Minecraft to Salp. The connection window, the
 * debugger and Performance all show this, so setting it up once is enough.
 */
export function MinecraftConnection(props: {
  minecraft: MinecraftState
  /** What to run in Minecraft on another device; without it, this computer is meant. */
  remoteCommand?: string | null
  /** What happens now that a world is connected; without it, none is. */
  connected?: string | null
  /** Say what the setup changes and why, where there is room. */
  explain?: boolean
  onSetUp(): void
  onUnlock(passcode: string): void
  /** Rejects when the clipboard doesn't take it. */
  onCopy(text: string): Promise<void>
}) {
  const link = () => props.minecraft.link
  const setup = () => props.minecraft.setup
  const offers = () => setup() === 'needed' || setup() === 'otherDebugger'
  const locked = () =>
    !props.remoteCommand && (link() === 'passcodeNeeded' || link() === 'passcodeWrong')
  const step = (): Step => {
    if (props.connected)
      return {
        title: 'Minecraft is connected',
        detail: props.connected,
        icon: 'circle-check',
        tone: 'success'
      }
    if (link() === 'portInUse')
      return {
        title: `Port ${MINECRAFT_LINK_PORT} is in use`,
        detail: 'Quit the other program that uses it. Salp connects once it’s free.',
        icon: 'triangle-alert',
        tone: 'warning'
      }
    if (props.remoteCommand)
      return {
        title: 'Connect from the other device',
        detail: 'Use the same network, and let Salp through this computer’s firewall.',
        icon: 'wifi'
      }
    if (link() === 'passcodeWrong')
      return {
        title: 'That passcode is wrong',
        detail: 'Enter it again, then reopen the world.',
        icon: 'lock',
        tone: 'warning'
      }
    if (link() === 'passcodeNeeded')
      return {
        title: 'Minecraft asks for a passcode',
        detail: 'It’s the one in Minecraft’s Creator settings.',
        icon: 'lock'
      }
    switch (setup()) {
      case 'needed':
        return {
          title: 'Set up Minecraft once',
          detail: 'After that, every world you open connects by itself.',
          icon: 'plug-zap'
        }
      case 'otherDebugger':
        return {
          title: 'Minecraft uses another debugger',
          detail: 'The setup connects it to Salp instead.',
          icon: 'plug-zap',
          tone: 'warning'
        }
      case 'running':
        return {
          title: `Quit ${props.minecraft.games.join(' and ') || 'Minecraft'} once`,
          detail: 'Salp finishes the setup as soon as the game is closed. Keep Salp open.',
          icon: 'plug-zap',
          tone: 'warning'
        }
      case 'unknown':
        return {
          title: 'Connect Minecraft',
          detail: 'Salp found no Minecraft here to set up. Run this command in a world.',
          icon: 'plug-zap'
        }
      default:
        return {
          title: 'Open a world',
          detail: 'It connects by itself.',
          icon: 'globe'
        }
    }
  }
  return (
    <div class="flex min-w-0 flex-col gap-3">
      <div class="flex items-center gap-3">
        <span
          class={classes(
            'grid size-9 shrink-0 place-items-center rounded-lg bg-[var(--salp-surface-elevated)]',
            step().tone === 'success'
              ? 'text-[var(--salp-success)]'
              : step().tone === 'warning'
                ? 'text-[var(--salp-warning)]'
                : 'text-[var(--salp-text-muted)]'
          )}
        >
          <Icon name={step().icon} size={18} />
        </span>
        <div class="min-w-0 flex-1" role="status">
          <h4 class="text-ui font-medium text-[var(--salp-text-highlighted)]">{step().title}</h4>
          <p class="text-xs text-[var(--salp-text-muted)]">{step().detail}</p>
        </div>
        <Show
          when={
            offers() &&
            !props.connected &&
            !props.remoteCommand &&
            !locked() &&
            link() !== 'portInUse'
          }
        >
          <Button size="sm" variant="outline" onClick={() => props.onSetUp()}>
            Set up Minecraft
          </Button>
        </Show>
      </div>
      <Show when={props.explain && offers()}>
        <p class="text-xs leading-relaxed text-[var(--salp-text-muted)]">
          <AboutMinecraftConnection
            replaces={setup() === 'otherDebugger'}
            games={props.minecraft.games}
          />
        </p>
      </Show>
      <Show when={locked() && !props.connected}>
        <PasscodeForm onSubmit={passcode => props.onUnlock(passcode)} />
      </Show>
      <Show when={!props.connected && !locked() && link() !== 'portInUse'}>
        <CommandRow
          label={
            props.remoteCommand
              ? 'Run in chat on the other device'
              : 'World already open? Run in chat, with cheats on'
          }
          command={props.remoteCommand ?? OPEN_WORLD_COMMAND}
          onCopy={text => props.onCopy(text)}
        />
      </Show>
      <Show when={setup() === 'unknown' && props.explain && !props.remoteCommand}>
        <p class="text-xs leading-relaxed text-[var(--salp-text-muted)]">
          To connect worlds by themselves, turn on <strong>Attach Debugger on Load</strong> in
          Minecraft under Settings → Creator. Choose <strong>connect</strong>, keep{' '}
          <strong>localhost</strong> and set the port to <strong>{MINECRAFT_LINK_PORT}</strong>.
        </p>
      </Show>
    </div>
  )
}

export function PasscodeForm(props: { onSubmit(passcode: string): void }) {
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
      <Field label="Debugger passcode" size="sm" description="Salp keeps it until you quit.">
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
