import { createEffect, createMemo, untrack } from '@solidjs/signals'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'
import type { useIdePrefs } from '~/settings/useIdePrefs'
import type { ProjectConfig } from '~/project/useProjectConfig'
import { useSessionProfile } from '~/builds/useSessionProfile'
import { DEFAULT_PROFILE, findProfile, withServerTarget } from '~/builds/buildProfiles'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { readStored, writeStored, type PersistentStorage } from '~/shared/persistentStorage'
import { isBdsActive, useBdsServer } from '~/minecraft/useBdsServer'
import type { Build } from './build'
import type { ProjectServices } from './project'

/** The Dedicated Server of the open project, and what builds send there while it runs. */
export function createServer(options: {
  project: ProjectServices
  toast: NotificationSink
  enabled(): boolean
}) {
  const { workspace } = options.project
  const native = createMemo(
    () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
  )
  const bdsServer = useBdsServer({
    project: workspace.project,
    profile: workspace.buildProfile,
    native,
    toast: options.toast,
    enabled: createMemo(options.enabled)
  })
  /**
   * Whether the server of the open project is active, so that builds publish to it. Right after a
   * project switch, the status can still belong to the previous project, so the path is compared
   * too.
   */
  const serverInUse = createMemo(
    () =>
      isBdsActive(bdsServer.status()?.state) &&
      bdsServer.statusPath() === workspace.project()?.locationKey
  )
  return {
    native,
    bdsServer,
    serverInUse
  }
}

/** The build profile of the open project. */
export function createBuildProfile(options: {
  project: ProjectServices
  config: ProjectConfig
  server: ReturnType<typeof createServer>
  build: Build['build']
  idePrefs: ReturnType<typeof useIdePrefs>
  persistentStorage: PersistentStorage | null
  toast: NotificationSink
}) {
  const {
    project: { workspace },
    config: { buildProfiles, profilesState },
    server: { serverInUse },
    build,
    persistentStorage,
    toast
  } = options
  /** Switches to a profile and the mode that `config.json` sets for it. */
  const { choose: selectProfile } = useSessionProfile({
    project: workspace.project,
    current: workspace.projectNow,
    profiles: buildProfiles,
    profilesState,
    serverInUse,
    defaultProfile: options.idePrefs.defaultBuildProfile,
    stored: {
      read: id => readStored(persistentStorage, `salp-build-profile:${id}`),
      write: (id, profile) => writeStored(persistentStorage, `salp-build-profile:${id}`, profile)
    },
    setProfile: build.setProfile,
    configure: workspace.configureSession,
    runBuild: () => build.runBuild(),
    onConfigureError: (cause, server) =>
      toast.add({
        title: server ? 'Could not build into the server' : 'Could not update where builds go',
        description: hostErrorFromUnknown(cause).message,
        color: 'error'
      })
  })
  // A profile that maps packs to their own folders can't have the server as a target.
  createEffect(
    () => {
      if (!serverInUse()) return null
      const profile = findProfile(buildProfiles(), workspace.buildProfile())
      return withServerTarget(profile.targets) ? null : profile.name
    },
    (profile, previous) => {
      if (profile && profile !== previous)
        untrack(() =>
          toast.add({
            title: 'Builds don’t reach the server',
            description: `Profile ${profile} maps packs to their own folders. Add "server" to its target list to build into the server too.`,
            color: 'warning'
          })
        )
    }
  )
  /** The server and the debugger need a development build. */
  async function ensureDevelopmentProfile() {
    if (workspace.buildMode() !== 'debug') await selectProfile(DEFAULT_PROFILE)
  }
  return { selectProfile, ensureDevelopmentProfile }
}
