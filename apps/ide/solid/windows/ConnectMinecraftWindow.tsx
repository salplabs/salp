import { Match, Show, Switch } from 'solid-js'
import { Button, IconButton, SidebarNotice, Window } from '@salpland/ui'
import { MinecraftConnection } from '../minecraft/MinecraftConnection'
import type { LiveReloadModel } from './deviceContracts'
import { useWindowModel } from './useWindowModel'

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
            <Show when={status()?.reloadWaits}>
              <SidebarNotice tone="warning">
                Return to Minecraft and the world reloads. If it doesn’t, type /reload all in chat.
              </SidebarNotice>
            </Show>
            <p class="text-sm" role="status">
              {status()?.minecraft === 1
                ? 'Minecraft is connected. Builds reload its world, and you can debug its scripts.'
                : `${status()?.minecraft} Minecraft clients are connected.`}
            </p>
            <p class="text-xs text-[var(--salp-text-muted)]">
              Minecraft pauses while another window is in front, and reloads when you return. To
              reload in the background, turn off its setting that pauses the game when it loses
              focus.
            </p>
          </Match>
          <Match when={status()?.link}>
            {link => (
              <MinecraftConnection
                explain
                minecraft={{ link: link(), setup: state().setup, games: state().games }}
                onSetUp={() => commands().setUp()}
                onUnlock={passcode => commands().unlock(passcode)}
                onCopy={text => commands().copy(text)}
              />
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
