import { Match, Show, Switch } from 'solid-js'
import { Button, IconButton, SidebarNotice, Window, writeClipboardText } from '@salplabs/ui'
import { MinecraftConnection } from '../minecraft/MinecraftConnection'
import type { DeviceDependencies, SettingsDependencies } from '../runtime/serviceContracts'
import { RELOAD_SETTING } from './settingsIndex'

/** Connects Minecraft on this computer, so builds reload its world. What they reload is a setting. */
export function ConnectMinecraftWindow(props: {
  page: Pick<DeviceDependencies, 'liveReload'> & {
    shell: DeviceDependencies['shell'] &
      Pick<SettingsDependencies['shell'], 'settingsOpen' | 'settingsSection'>
  }
}) {
  const reloading = () => props.page.liveReload
  const status = () => reloading().status()
  const openSettings = () => {
    reloading().close()
    props.page.shell.settingsSection = `build#${RELOAD_SETTING}`
    props.page.shell.settingsOpen = true
  }
  let done: HTMLButtonElement | undefined
  return (
    <Window
      open={reloading().open()}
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
          onClick={() => openSettings()}
        />
      }
      onOpenChange={open => {
        if (!open) reloading().close()
      }}
    >
      <div class="space-y-5">
        <Show when={reloading().error()}>
          {message => <SidebarNotice tone="danger">{message()}</SidebarNotice>}
        </Show>
        <Switch>
          <Match when={!reloading().reaches()}>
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
              <Button size="sm" variant="outline" onClick={() => void reloading().reload()}>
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
                minecraft={{
                  link: link(),
                  setup: reloading().setup(),
                  games: props.page.shell.minecraftSync.games()
                }}
                onSetUp={() => void reloading().setUp()}
                onUnlock={passcode => reloading().unlock(passcode)}
                onCopy={writeClipboardText}
              />
            )}
          </Match>
        </Switch>
        <Show when={reloading().reaches() && status()?.policy === 'manual'}>
          <div class="flex items-center justify-between gap-4">
            <p class="text-sm">
              Auto-reload is off for this project. You can still use Run → Reload Minecraft World.
            </p>
            <Button size="sm" variant="outline" onClick={() => reloading().setPolicy('ask')}>
              Turn on
            </Button>
          </div>
        </Show>
        <div class="flex justify-end">
          <Button
            ref={element => (done = element)}
            size="sm"
            tone="primary"
            onClick={() => reloading().close()}
          >
            Done
          </Button>
        </div>
      </div>
    </Window>
  )
}
