import type { AppAction } from './actions'
import type { NotificationSink } from '../notifications/notifications'
import { playableWorlds } from '~/minecraft/worlds/playableWorlds'
import {
  launchMinecraft,
  openMinecraftWorld,
  type WorldEntry
} from '@salplabs/ide-runtime/browser/shell'
import type { MinecraftEdition } from '@salplabs/protocol'
import type { Accessor } from '@solidjs/signals'
import { reportFailure } from './reportFailure'
import { buildsTo, type BuildProfileOptions } from './buildProfile'
import { minecraftActions, type MinecraftActionOptions } from './minecraftActions'

export interface RunActionOptions extends BuildProfileOptions, MinecraftActionOptions {
  discoveredWorlds: Accessor<WorldEntry[]>
  toast: NotificationSink
  /** Bedrock Dedicated Server test runtime (desktop projects on disk only). */
  dedicatedServer?: {
    available: () => boolean
    running: () => boolean
    launch: () => void | Promise<void>
    stop: () => void
    restart: () => void
    showOptions: () => void
  }
  /** Offer the development build to devices on this network; desktop only. */
  sendToDeviceAction?: () => void
  /** Whether the open project can be sent: a folder opened in the desktop app. */
  sendToDeviceAvailable?: Accessor<boolean>
}

/** The dedicated server, worlds, Minecraft on this computer and other devices. */
export function runActions(options: RunActionOptions): AppAction[] {
  const {
    discoveredWorlds,
    toast,
    sendToDeviceAction,
    sendToDeviceAvailable = () => true
  } = options
  const targets = (...names: string[]) => buildsTo(options, ...names)
  /** The Minecraft editions the project is played in, Minecraft itself first. */
  const playedEditions = (): MinecraftEdition[] => {
    const editions: MinecraftEdition[] = targets('minecraft') ? ['stable'] : []
    if (targets('minecraftPreview')) editions.push('preview')
    return editions.length ? editions : ['stable']
  }
  /** Server controls belong in the menus while builds go there or it runs. */
  const serverInMenu = () => targets('server') || !!options.dedicatedServer?.running()
  return [
    ...(options.dedicatedServer?.available()
      ? [
          {
            id: 'work.dedicatedServer.stop',
            title: 'Stop Dedicated Server',
            category: 'Run',
            menuGroup: 'Run',
            menuSection: 'Server',
            surfaces: { menu: serverInMenu() },
            icon: 'i-lucide-server-off',
            keywords: ['BDS', 'Bedrock Dedicated Server', 'stop'],
            disabled: () => !options.dedicatedServer?.running(),
            run: () => options.dedicatedServer?.stop()
          },
          {
            id: 'work.dedicatedServer.restart',
            title: 'Restart Dedicated Server',
            category: 'Run',
            menuGroup: 'Run',
            menuSection: 'Server',
            surfaces: { menu: serverInMenu() },
            icon: 'i-lucide-rotate-cw',
            keywords: ['BDS', 'Bedrock Dedicated Server', 'restart', 'reload'],
            disabled: () => !options.dedicatedServer?.running(),
            run: () => options.dedicatedServer?.restart()
          },
          {
            id: 'work.dedicatedServer.options',
            title: 'Dedicated Server Options…',
            category: 'Run',
            menuGroup: 'Run',
            menuSection: 'Server',
            surfaces: { menu: serverInMenu() },
            icon: 'i-lucide-server-cog',
            keywords: [
              'BDS',
              'Bedrock Dedicated Server',
              'version',
              'preview',
              'world',
              'settings'
            ],
            run: () => options.dedicatedServer?.showOptions()
          }
        ]
      : []),
    {
      id: 'work.launch',
      title: 'Open World',
      category: 'Run',
      menuGroup: 'Run',
      menuSection: 'Minecraft',
      // Worlds open in Minecraft on this computer, where profiles that target it build.
      surfaces: { menu: targets('minecraft', 'minecraftPreview') },
      icon: 'i-lucide-gamepad-2',
      keywords: ['Bedrock', 'play', 'world'],
      submenu: () => {
        const editions = playedEditions()
        const worlds = playableWorlds(discoveredWorlds(), editions)
        const actions: AppAction[] = worlds.map(({ world, title }) => ({
          id: `work.launchWorld:${world.path}`,
          title,
          category: 'Run',
          icon: 'i-lucide-globe',
          keywords: ['Minecraft', 'world', world.name],
          run: () =>
            void reportFailure(toast, `Could not launch ${title}`, () =>
              openMinecraftWorld(world.name, world.edition)
            )
        }))
        const firstOther = worlds.findIndex(({ world }) => !world.belongsToProject)
        const visibleWorlds =
          firstOther > 0
            ? [
                ...actions.slice(0, firstOther),
                {
                  id: 'work.otherWorlds',
                  title: 'Show all worlds',
                  category: 'Run',
                  submenu: [{ id: 'work.otherWorlds.entries', actions: actions.slice(firstOther) }]
                }
              ]
            : actions
        return [
          {
            id: 'work.launch.targets',
            entries: [
              ...editions.map(edition => ({
                // F5 opens the one the project builds for, or else Minecraft.
                id:
                  edition === editions[0] ? 'work.launchMinecraft' : 'work.launchMinecraftPreview',
                title: edition === 'preview' ? 'Minecraft Preview' : 'Minecraft',
                category: 'Run',
                icon: 'i-lucide-gamepad-2',
                ...(edition === editions[0] ? { defaultKeybind: { key: 'F5' } } : {}),
                keywords: ['Bedrock', 'play'],
                run: () =>
                  void reportFailure(toast, 'Could not launch Minecraft', () =>
                    launchMinecraft(edition)
                  )
              })),
              ...(worlds.length > 0 ? [{ type: 'divider' as const }, ...visibleWorlds] : [])
            ],
            actions: []
          }
        ]
      }
    },
    ...minecraftActions(options),
    ...(options.dedicatedServer?.available()
      ? [
          {
            id: 'work.launchDedicatedServer',
            title: 'Launch Dedicated Server',
            category: 'Run',
            menuGroup: false as const,
            icon: 'i-lucide-server',
            defaultKeybind: { key: 'F5', shift: true },
            keywords: ['BDS', 'Bedrock Dedicated Server', 'LAN', 'iPad', 'phone', 'test'],
            run: () =>
              void reportFailure(toast, 'Could not launch the dedicated server', () =>
                options.dedicatedServer?.launch()
              )
          }
        ]
      : []),
    ...(sendToDeviceAction
      ? [
          {
            id: 'work.showQrCode',
            title: 'Show QR Code',
            category: 'Run',
            icon: 'i-lucide-qr-code',
            menuGroup: 'Run',
            menuSection: 'Device',
            // Send to Device… is the command; this is its menu entry.
            surfaces: { command: false, menu: targets('device') },
            when: () => sendToDeviceAvailable(),
            run: () => sendToDeviceAction()
          }
        ]
      : [])
  ]
}
