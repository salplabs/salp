import type { ResponseFor } from './serviceClient'
import { servicePayload } from './serviceClient'
import type { MachineSettings, MinecraftInstall, WorldRequest } from '@salplabs/protocol'
import type {
  ProjectFileSystem,
  WorldEntry,
  WorldSyncDirection,
  WorldSyncPlan,
  WorldsList,
  WorldIcon
} from './contracts'
import { detectRuntimeKind } from './runtimeKind'
import { joinProjectPath, normalizeProjectPath } from './paths'
import { parseJsonc } from './parseJsonc'
import { HostFailure, hostErrorFromUnknown } from './protocol'

const UNAVAILABLE_MESSAGE =
  'World Sync is only available in the Salp desktop app; open this project in the desktop build to push or pull worlds.'

async function desktopWorldRequest<T extends WorldRequest>(
  request: T
): Promise<ResponseFor<{ domain: 'world'; request: T }>> {
  if (detectRuntimeKind() !== 'tauri') {
    throw new Error(UNAVAILABLE_MESSAGE)
  }
  const { tauriServiceRequest } = await import('./tauriServiceTransport')
  return tauriServiceRequest({ domain: 'world', request })
}

/** List a project's configured worlds and any detected Minecraft worlds. */
export async function listNativeWorlds(projectPath: string): Promise<WorldsList> {
  const result = await desktopWorldRequest({ type: 'list', projectPath })
  return servicePayload(result)
}

export const DEFAULT_WORLD_DIRECTORY = 'worlds'
export const DEFAULT_WORLD_GLOB = './worlds/*'

/** Convert a configured world glob into the project-relative directory it targets. */
export function worldDirectoryFromConfigValue(value: string): string | null {
  const normalized = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/\*$/, '')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    return null
  }
  try {
    return normalizeProjectPath(normalized) || null
  } catch {
    return null
  }
}

/** Read the project-relative roots used by the IDE's configured-world surface. */
export async function configuredWorldDirectories(
  project: ProjectFileSystem,
  onParseError: 'default' | 'throw' = 'default'
): Promise<string[]> {
  let source: string
  try {
    source = await project.readText('config.json')
  } catch (cause) {
    const error = hostErrorFromUnknown(cause)
    if (error.code !== 'not-found') {
      throw new HostFailure({ ...error, paths: error.paths.length ? error.paths : ['config.json'] })
    }
    return [DEFAULT_WORLD_DIRECTORY]
  }
  try {
    const config = (await parseJsonc(source)) as { worlds?: unknown }
    if (Array.isArray(config.worlds)) {
      const roots = config.worlds
        .filter((value): value is string => typeof value === 'string')
        .map(worldDirectoryFromConfigValue)
        .filter((value): value is string => value !== null)
      if (roots.length > 0) {
        return [...new Set(roots)]
      }
    }
  } catch (cause) {
    if (onParseError === 'throw') throw cause
    // An incomplete optional worlds configuration still uses worlds/.
  }
  return [DEFAULT_WORLD_DIRECTORY]
}

/** List only worlds declared by the open project's `worlds` configuration. */
export async function listConfiguredWorlds(
  project: string | ProjectFileSystem
): Promise<WorldEntry[]> {
  if (typeof project === 'string') {
    const result = await desktopWorldRequest({
      type: 'listConfigured',
      projectPath: project
    })
    return result.entries
  }
  const configuredRoots = await configuredWorldDirectories(project)
  const perRoot = await Promise.all(
    configuredRoots.map(async root => {
      try {
        const entries = await project.list(root)
        return entries
          .filter(entry => entry.kind === 'directory')
          .map(
            entry =>
              ({
                name: entry.name,
                path: entry.path || joinProjectPath(root, entry.name)
              }) satisfies WorldEntry
          )
      } catch (cause) {
        const error = hostErrorFromUnknown(cause)
        if (error.code !== 'not-found') {
          throw new HostFailure({ ...error, paths: error.paths.length ? error.paths : [root] })
        }
        // Missing configured roots are an empty editor listing.
        return [] as WorldEntry[]
      }
    })
  )
  const unique = new Map(perRoot.flat().map(entry => [entry.path, entry]))
  return [...unique.values()].sort(
    (left, right) => left.name.localeCompare(right.name) || left.path.localeCompare(right.path)
  )
}

/** List installed Minecraft worlds without requiring an open project. */
export async function listNativeMinecraftWorlds(): Promise<WorldsList> {
  const result = await desktopWorldRequest({ type: 'listInstalled' })
  return servicePayload(result)
}

/** Delete a configured project world through the native Rust boundary. */
export async function deleteConfiguredWorld(projectPath: string, worldPath: string): Promise<void> {
  await desktopWorldRequest({
    type: 'deleteConfigured',
    projectPath,
    worldPath
  })
}

/** Delete an installed Minecraft world through the native Rust boundary. */
export async function deleteInstalledWorld(worldPath: string): Promise<void> {
  await desktopWorldRequest({
    type: 'deleteInstalled',
    worldPath
  })
}

export type PlanWorldSyncOptions = {
  direction: WorldSyncDirection
  /** Omit when there is exactly one world at the source. */
  worldName?: string
  installedPath?: string
  backup?: boolean
}

/** Compute (without executing) a push/pull plan for confirmation UI. */
export async function planNativeWorldSync(
  projectPath: string,
  options: PlanWorldSyncOptions
): Promise<WorldSyncPlan> {
  const result = await desktopWorldRequest({
    type: 'planSync',
    projectPath,
    direction: options.direction,
    worldName: options.worldName,
    installedPath: options.installedPath,
    backup: options.backup ?? false
  })
  return servicePayload(result)
}

/**
 * Execute the plan the user approved, replacing the destination world directory.
 * Fails if it would now copy between other folders.
 */
export async function executeNativeWorldSync(
  projectPath: string,
  plan: WorldSyncPlan
): Promise<WorldSyncPlan> {
  const result = await desktopWorldRequest({ type: 'executeSync', projectPath, plan })
  return servicePayload(result)
}

/** The `com.mojang` folders Minecraft reads development packs from, best match first. */
export async function listMinecraftInstalls(): Promise<MinecraftInstall[]> {
  const result = await desktopWorldRequest({ type: 'listMinecraftInstalls' })
  return result.installs
}

/** Where `minecraft` and `minecraftPreview` builds go on this computer. */
export async function readMachineSettings(): Promise<MachineSettings> {
  const result = await desktopWorldRequest({ type: 'readMachineSettings' })
  return servicePayload(result)
}

/** Save this computer's choices; the CLI reads the same file. */
export async function writeMachineSettings(settings: MachineSettings): Promise<MachineSettings> {
  const result = await desktopWorldRequest({ type: 'writeMachineSettings', ...settings })
  return servicePayload(result)
}

/**
 * Load `world_icon.jpeg`/`world_icon.png` for a world directory returned by
 * {@link listNativeWorlds}. Returns `null` when no valid icon is present.
 */
export async function loadNativeWorldIcon(
  projectPath: string,
  worldPath: string
): Promise<WorldIcon | null> {
  const result = await desktopWorldRequest({
    type: 'loadIcon',
    projectPath,
    worldPath
  })
  return result.icon ?? null
}
