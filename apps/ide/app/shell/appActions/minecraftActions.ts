import type { IdeAction } from '~/utils/actions'
import type { MinecraftEdition, MinecraftInstall } from '@salplabs/protocol'
import type { Accessor } from '@solidjs/signals'
import {
  installPlace,
  minecraftInstall,
  type MinecraftSyncChoice,
  type MinecraftSyncTarget
} from '../../minecraft/useMinecraftSync'
import { buildsTo, type BuildProfileOptions } from './buildProfile'

export interface MinecraftActionOptions extends BuildProfileOptions {
  /** Where development builds go in Minecraft; omitted by hosts that cannot write there. */
  minecraftSync?: {
    available: () => boolean
    installs: () => readonly MinecraftInstall[] | null
    edition: () => MinecraftEdition
    choice: () => MinecraftSyncChoice
    target: () => MinecraftSyncTarget
    choose: (choice: MinecraftSyncChoice) => void | Promise<void>
    chooseFolder: () => void | Promise<void>
    enable: () => void | Promise<void>
  }
  /** Reload Minecraft on this computer after builds. */
  connectMinecraftAction?: () => void
  connectMinecraftAvailable?: Accessor<boolean>
  /** Reload Minecraft on this computer now. */
  reloadMinecraftAction?: () => void
  /** Take Minecraft on this computer out of its world. */
  leaveMinecraftWorldAction?: () => void
  leaveMinecraftWorldAvailable?: Accessor<boolean>
}

const SYNC_KEYWORDS = ['com.mojang', 'deploy', 'development packs', 'Minecraft', 'Preview']

/**
 * Where this computer sends development builds. These are commands; the Run
 * menu offers Build into Minecraft only while a profile that builds there
 * misses it (`inMenu`).
 */
function minecraftSyncActions(
  sync: NonNullable<MinecraftActionOptions['minecraftSync']>,
  inMenu: boolean
): IdeAction[] {
  const found = () => minecraftInstall(sync.edition(), sync.installs())
  /** Said on the choices SALP_COM_MOJANG_PATH overrides. */
  const overridden = () =>
    found()?.launcher === 'environment' ? 'Applies when SALP_COM_MOJANG_PATH is unset' : undefined
  const choice = (value: MinecraftSyncChoice, title: string, description?: string): IdeAction => ({
    id: `work.minecraftSync.${value}`,
    title,
    description,
    category: 'Run',
    keywords: SYNC_KEYWORDS,
    control: 'toggle',
    pressed: () => sync.choice() === value,
    run: () => void sync.choose(value)
  })
  return [
    {
      id: 'work.minecraftSync',
      title: 'Build into Minecraft',
      category: 'Run',
      // The profile decides whether builds reach Minecraft; menus offer only
      // Minecraft Folder… for profiles that do.
      surfaces: { menu: false },
      menuGroup: 'Run',
      icon: 'i-lucide-folder-sync',
      keywords: SYNC_KEYWORDS,
      submenu: () => [
        {
          id: 'work.minecraftSync.targets',
          entries: [
            choice(
              'auto',
              sync.edition() === 'preview' ? 'Minecraft Preview' : 'Minecraft',
              installPlace(found())
            ),
            ...(sync.choice() === 'folder'
              ? [
                  choice(
                    'folder',
                    'Custom Folder',
                    overridden() ??
                      (sync.target().kind === 'ready'
                        ? (sync.target() as { comMojang: string }).comMojang
                        : undefined)
                  )
                ]
              : []),
            choice('off', 'Off', overridden() ?? 'Builds go to the project’s target/packs folder'),
            { type: 'divider' as const },
            {
              id: 'work.chooseMinecraftFolder',
              title: 'Choose Minecraft Folder…',
              category: 'Run',
              icon: 'i-lucide-folder-search',
              keywords: [...SYNC_KEYWORDS, 'custom', 'launcher'],
              run: () => void sync.chooseFolder()
            }
          ],
          actions: []
        }
      ]
    },
    {
      id: 'work.minecraftSync.enable',
      title: 'Build into Minecraft',
      category: 'Run',
      icon: 'i-lucide-folder-sync',
      keywords: SYNC_KEYWORDS,
      menuGroup: 'Run',
      menuSection: 'Minecraft',
      // Menus show unavailable actions disabled; this one only belongs there while builds miss Minecraft.
      surfaces: { menu: inMenu && sync.target().kind !== 'ready' },
      when: () => sync.target().kind !== 'ready',
      run: () => void sync.enable()
    },
    {
      id: 'work.minecraftFolder',
      title: 'Minecraft Folder…',
      category: 'Run',
      icon: 'i-lucide-folder-search',
      menuGroup: 'Run',
      menuSection: 'Minecraft',
      // Choose Minecraft Folder… is the command; this is its menu entry.
      surfaces: { command: false, menu: inMenu },
      run: () => void sync.chooseFolder()
    }
  ]
}

/** Where builds go in Minecraft on this computer, and the connection to it. */
export function minecraftActions(options: MinecraftActionOptions): IdeAction[] {
  const {
    connectMinecraftAction,
    connectMinecraftAvailable = () => true,
    reloadMinecraftAction,
    leaveMinecraftWorldAction,
    leaveMinecraftWorldAvailable = () => true
  } = options
  const inMenu = buildsTo(options, 'minecraft', 'minecraftPreview')
  return [
    ...(options.minecraftSync?.available()
      ? minecraftSyncActions(options.minecraftSync, inMenu)
      : []),
    ...(connectMinecraftAction
      ? [
          {
            id: 'work.connectMinecraft',
            title: 'Set Up Minecraft Connection…',
            description: 'For auto-reload and debugging',
            category: 'Run',
            icon: 'i-lucide-refresh-cw',
            menuGroup: 'Run',
            menuSection: 'Minecraft',
            keywords: ['connect minecraft', 'auto-reload', 'live reload', 'hot reload', 'debugger'],
            surfaces: { menu: inMenu },
            when: () => connectMinecraftAvailable(),
            run: () => connectMinecraftAction()
          }
        ]
      : []),
    ...(reloadMinecraftAction
      ? [
          {
            id: 'work.reloadMinecraft',
            title: 'Reload Minecraft World',
            category: 'Run',
            icon: 'i-lucide-refresh-cw',
            menuGroup: 'Run',
            menuSection: 'Minecraft',
            keywords: [
              'minecraft',
              '/reload',
              '/reload all',
              'live reload',
              'hot reload',
              'rejoin'
            ],
            surfaces: { menu: inMenu },
            defaultKeybind: { key: 'r', primary: true, shift: true },
            when: () => connectMinecraftAvailable(),
            run: () => reloadMinecraftAction()
          }
        ]
      : []),
    ...(leaveMinecraftWorldAction
      ? [
          {
            id: 'work.leaveMinecraftWorld',
            title: 'Leave Minecraft World',
            category: 'Run',
            icon: 'i-lucide-log-out',
            menuGroup: 'Run',
            menuSection: 'Minecraft',
            keywords: ['minecraft', 'quit', 'exit', 'close world', 'disconnect'],
            surfaces: { menu: inMenu },
            when: () => leaveMinecraftWorldAvailable(),
            run: () => leaveMinecraftWorldAction()
          }
        ]
      : [])
  ]
}
