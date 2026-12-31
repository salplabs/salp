import type { ResponseFor } from './serviceClient'
import { servicePayload } from './serviceClient'
import type {
  MinecraftEdition,
  BdsLogs,
  BdsRequest,
  BdsSettings,
  BdsStatus,
  BdsVersions,
  BdsWorldKind,
  BdsWorlds
} from '@salplabs/protocol'
import { detectRuntimeKind } from './runtimeKind'

async function bdsRequest<T extends BdsRequest>(
  request: T
): Promise<ResponseFor<{ domain: 'bds'; request: T }>> {
  if (detectRuntimeKind() !== 'tauri') {
    throw new Error('Bedrock Dedicated Server testing is only available in the Salp desktop app.')
  }
  const { tauriServiceRequest } = await import('./tauriServiceTransport')
  return tauriServiceRequest({ domain: 'bds', request })
}

/** Typed client for the desktop host's Bedrock Dedicated Server test runtime. */
export const nativeBdsServer = {
  status: async (projectPath: string): Promise<BdsStatus> =>
    servicePayload(await bdsRequest({ type: 'status', projectPath })),
  acceptEula: async (projectPath: string): Promise<BdsStatus> =>
    servicePayload(await bdsRequest({ type: 'acceptEula', projectPath })),
  settings: async (projectPath: string): Promise<BdsSettings> =>
    servicePayload(await bdsRequest({ type: 'settings', projectPath })),
  updateSettings: async (projectPath: string, settings: BdsSettings): Promise<BdsSettings> =>
    servicePayload(await bdsRequest({ type: 'updateSettings', projectPath, settings })),
  versions: async (edition: MinecraftEdition): Promise<BdsVersions> =>
    servicePayload(await bdsRequest({ type: 'versions', edition })),
  /** Start the project's server; `profile`'s `server` section pins its edition and version. */
  start: async (projectPath: string, profile?: string): Promise<BdsStatus> =>
    servicePayload(await bdsRequest({ type: 'start', projectPath, profile })),
  stop: async (projectPath: string): Promise<BdsStatus> =>
    servicePayload(await bdsRequest({ type: 'stop', projectPath })),
  restart: async (projectPath: string, profile?: string): Promise<BdsStatus> =>
    servicePayload(await bdsRequest({ type: 'restart', projectPath, profile })),
  command: async (projectPath: string, command: string): Promise<void> => {
    await bdsRequest({ type: 'command', projectPath, command })
  },
  logs: async (projectPath: string, cursor: number): Promise<BdsLogs> =>
    servicePayload(await bdsRequest({ type: 'logs', projectPath, cursor })),
  worlds: async (projectPath: string): Promise<BdsWorlds> =>
    servicePayload(await bdsRequest({ type: 'worlds', projectPath })),
  pushWorld: async (
    projectPath: string,
    sourcePath: string,
    options: { name?: string; replace?: boolean } = {}
  ): Promise<BdsWorlds> =>
    servicePayload(
      await bdsRequest({
        type: 'pushWorld',
        projectPath,
        sourcePath,
        name: options.name,
        replace: options.replace ?? false
      })
    ),
  createWorld: async (projectPath: string, name: string, kind: BdsWorldKind): Promise<BdsWorlds> =>
    servicePayload(await bdsRequest({ type: 'createWorld', projectPath, name, kind })),
  selectWorld: async (projectPath: string, name: string): Promise<BdsWorlds> =>
    servicePayload(await bdsRequest({ type: 'selectWorld', projectPath, name })),
  deleteWorld: async (projectPath: string, name: string): Promise<BdsWorlds> =>
    servicePayload(await bdsRequest({ type: 'deleteWorld', projectPath, name }))
}

export type NativeBdsServer = typeof nativeBdsServer
