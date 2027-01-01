import { createEffect, createMemo, onCleanup, runWithOwner, untrack } from '@solidjs/signals'
import { exportProject } from '@salplabs/ide-runtime/browser'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { useIdePrefs } from '~/composables/useIdePrefs'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import { updatePreference } from '~/utils/idePreferences'
import type { NotificationSink } from '~/utils/notifications'
import { readStored, writeStored, type PersistentStorage } from '~/utils/persistentStorage'
import { captureProjectOperation, StaleProjectOperation } from '~/utils/projectOperation'
import type { DraftTests } from '~/workbench/agent/agentSession'
import type { ScriptDebugger } from '~/workbench/debugger/scriptDebugger'
import { useBuildSession } from '~/composables/useBuildSession'
import { useBuildSource } from '~/composables/useBuildSource'
import { useMinecraftSync } from '~/composables/useMinecraftSync'
import { useExportStatus } from '~/composables/useExportStatus'
import { useServerMove } from '~/composables/useServerMove'
import { useSessionProfile } from '~/composables/useSessionProfile'
import { useDeviceLink } from '~/composables/useDeviceLink'
import { useLiveReload } from '~/composables/useLiveReload'
import { useBuildMethod } from '~/composables/useBuildMethod'
import {
  DEFAULT_PROFILE,
  developmentProfile,
  exportChannels,
  findProfile,
  profileLabel,
  serverPin,
  withServerTarget
} from '~/shared/buildProfiles'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'
import { isBdsActive, useBdsServer } from '../composables/useBdsServer'
import type { createWorldDiscovery } from './worlds'

type BuildProject = {
  documents: IdeDocuments
  workspace: ReturnType<typeof useProjectWorkspace>
}

export function createBuild(
  options: BuildProject & {
    configuration: ReturnType<typeof useSessionProfile>['configuration']
    exportBusy(): boolean
  }
) {
  const { workspace, documents } = options
  const exportStatus = useExportStatus({
    scope: () => {
      const project = workspace.project()
      return project
        ? JSON.stringify([project.locationKey, workspace.buildMode(), workspace.buildProfile()])
        : null
    },
    resources: documents.resources
  })
  const buildSource = useBuildSource({
    configuration: () => options.configuration(untrack(workspace.buildProfile))
  })
  const buildSession = useBuildSession({
    source: buildSource.session,
    project: workspace.project,
    currentProject: workspace.currentProject,
    subscribeProjectChange: workspace.subscribeProjectChange,
    beforeBuild: async () => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) throw new StaleProjectOperation()
      if (options.exportBusy())
        throw new Error('Wait for the current export to finish before building.')
      await operation.run(() => operation.controller.waitForWrites())
    },
    buildMode: workspace.buildMode,
    setBuildMode: workspace.setBuildMode,
    buildProfile: workspace.buildProfile,
    // Passes the targets in the same request, so that the server stays one of them.
    setBuildProfile: (profile, mode) =>
      workspace.setBuildProfile(profile, mode, options.configuration(profile))
  })
  const build = {
    ...buildSession,
    /** Call this after project files change. `path` is set if a single file was saved. */
    scheduleWatchBuild(path?: string) {
      exportStatus.changed(path)
      buildSession.scheduleWatchBuild()
    }
  }
  return { build, buildSession, buildSource, exportStatus }
}

export function createBuildTargets(
  options: BuildProject & {
    engine: ReturnType<typeof createBuild>
    idePrefs: ReturnType<typeof useIdePrefs>
    projectCommands: ReturnType<typeof useIdeProjectCommands>
    persistentStorage: PersistentStorage | null
    scriptDebugger: ScriptDebugger | undefined
    toast: NotificationSink
    serverEnabled(): boolean
    markBuild(): void
    saveAll(): Promise<boolean>
    openConsole(): void
    showServerPanel(): void
  }
) {
  const {
    workspace,
    documents,
    projectCommands,
    persistentStorage,
    idePrefs,
    scriptDebugger,
    toast,
    saveAll,
    openConsole,
    showServerPanel
  } = options
  const { build, buildSession, buildSource, exportStatus } = options.engine
  const native = createMemo(
    () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
  )
  const bdsServer = useBdsServer({
    project: workspace.project,
    profile: workspace.buildProfile,
    native,
    toast,
    enabled: createMemo(options.serverEnabled)
  })
  const minecraftSync = useMinecraftSync({
    project: workspace.project,
    native,
    toast,
    profile: workspace.buildProfile,
    preview: () => findProfile(projectCommands.buildProfiles(), workspace.buildProfile()).preview,
    async configureSession(configuration) {
      const { overwrite, ...lasting } = sessionProfile.withServer(configuration)
      // Only the session that builds next may overwrite packs.
      const draft = buildSource.selected()
      await workspace.configureSession(draft ? lasting : { ...lasting, overwrite })
      if (draft && buildSource.selected() === draft)
        buildSource.configure({ ...lasting, overwrite })
    },
    runBuild: async () => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) return
      openConsole()
      if (!(await saveAll()) || !operation.isCurrent()) return
      await build.runBuild()
    }
  })
  /** The title of the draft in the last device export, or null if that used the project. */
  let sentDraft: string | null = null
  const deviceLink = useDeviceLink({
    project: workspace.project,
    native,
    followsBuilds: () =>
      workspace.buildMode() === 'debug' &&
      findProfile(projectCommands.buildProfiles(), workspace.buildProfile()).targets.includes(
        'device'
      ),
    describe() {
      const project = untrack(workspace.project)?.name ?? ''
      const draft = buildSource.selected()
      const name = draft ? `${draft.title} – ${project}` : project
      const development = untrack(workspace.buildMode) === 'debug'
      // Devices get development builds, so `dev` replaces a release profile.
      const profile = development ? untrack(workspace.buildProfile) : 'dev'
      const summary = findProfile(projectCommands.buildProfiles(), profile)
      const made =
        summary.exports.find(item => (item.format ?? 'mcaddon') === 'mcaddon') ?? summary.exports[0]
      const label = profileLabel({
        name: profile,
        mode: 'debug',
        label: made?.label ?? summary.label
      })
      return { name, profile, ...(label ? { label } : {}) }
    },
    async developmentExport() {
      const opened = workspace.project()
      if (!opened) throw new Error('No project is open.')
      // Without the session, the export would leave out unsaved edits.
      if (!opened.session) throw new Error('The project’s build session isn’t open yet.')
      const session = await buildSource.session(opened)
      sentDraft = session === opened.session ? null : (buildSource.selected()?.title ?? null)
      const [result] = await exportProject({
        rootPath: opened.locationKey,
        session,
        // The same profile as the build session, so that its built packs are reused.
        profile: developmentProfile(untrack(workspace.buildMode), untrack(workspace.buildProfile)),
        format: 'mcaddon',
        forDevice: true
      })
      if (!result?.allocation) throw new Error('The project has no packs to export.')
      const identity = result.allocation.identity
      return {
        label: `${identity.channel} ${identity.version.join('.')}`,
        version: identity.version.join('.'),
        files: result.archives.map(archive => ({ name: archive.name, bytes: archive.bytes }))
      }
    }
  })
  const buildMethod = useBuildMethod({
    asking: idePrefs.askBuildProfile,
    profile: workspace.buildProfile,
    targets: profile => findProfile(projectCommands.buildProfiles(), profile).targets,
    async chooseProfile(profile) {
      updatePreference('defaultBuildProfile', profile)
      await selectProfile(profile)
    },
    native,
    build: full => build.runBuild('manual', full),
    project: () => workspace.currentProject()?.locationKey,
    phase: () => build.snapshot().phase,
    minecraft: {
      check: () => liveReload.checkSetup(),
      connect: () => void liveReload.setUp({ announce: true })
    },
    web: {
      download: profile => projectCommands.exportBuildAction(profile)
    },
    server: { running: () => bdsServer.active(), start: () => bdsServer.start() },
    device: { running: () => deviceLink.status().running, show: () => deviceLink.show() }
  })
  /** Tests the draft of an agent thread. Every build uses it until `stop` is called. */
  const draftTests: DraftTests = {
    current: () => buildSource.selected()?.id ?? null,
    shown: () => buildSource.current()?.id ?? null,
    async test(draft) {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) return
      // Drafts need a development build, because release builds always use the project.
      await ensureDevelopmentProfile()
      if (!operation.isCurrent()) return
      buildSource.select(draft)
      build.sourceChanged()
      openConsole()
      await buildMethod.build()
    },
    move(draft) {
      buildSource.select(draft)
      buildSession.scheduleWatchBuild()
    },
    changed(id) {
      if (buildSource.selected()?.id === id) buildSession.scheduleWatchBuild()
    },
    async stop(id, kept = false) {
      const draft = buildSource.selected()
      if (!draft || (id && draft.id !== id)) return
      buildSource.select(null)
      build.sourceChanged()
      if (sentDraft === draft.title && !kept && untrack(deviceLink.status).running)
        toast.add({
          title: `Your device may still have “${draft.title}”`,
          description: 'Install the next version from its page to go back to your project.',
          color: 'info'
        })
      // If the user hasn't chosen where to test yet, the draft was never built.
      if (!untrack(buildMethod.unanswered)) await build.runBuild()
    }
  }
  createEffect(
    () => workspace.buildMode() === 'production',
    release => {
      if (release && buildSource.selected()) buildSource.select(null)
    }
  )
  const liveReload = useLiveReload({
    debugger: scriptDebugger,
    projectPath: createMemo(() => {
      const project = workspace.project()
      return workspace.runtimeKind() === 'tauri' && project?.origin === 'native'
        ? project.locationKey
        : null
    }),
    // Builds go nowhere until the user has chosen where to test.
    reaches: createMemo(
      () =>
        !buildMethod.unanswered() &&
        findProfile(projectCommands.buildProfiles(), workspace.buildProfile()).targets.some(
          target => target === 'minecraft' || target === 'minecraftPreview'
        )
    ),
    notify: (title, description) => void toast.add({ title, description, color: 'info' })
  })
  /** For builds that the user starts. They go where the user chose to test. */
  const userBuild = {
    ...build,
    runBuild: () => buildMethod.build(),
    rebuild: () => buildMethod.build(true),
    exports: buildMethod.exports,
    exported: exportStatus.status,
    tested: buildSource.current,
    stopTesting: () => draftTests.stop()
  }
  // The device link serves the builds of one project, so stop it when another one opens.
  onCleanup(
    workspace.subscribeProjectChange((previous, next) => {
      // Renaming a project also triggers this event. The link stays active then.
      if (previous?.locationKey === next?.locationKey) return
      buildSource.select(null)
      exportStatus.forget()
      if (untrack(deviceLink.status).running) void deviceLink.stop()
    })
  )
  createEffect(
    () => build.state(),
    (state, previous) => {
      // The device page shows builds in progress.
      if (state.startedAt && state.startedAt !== previous?.startedAt && !state.finishedAt)
        untrack(() => deviceLink.beforeBuild())
      if (state.finishedAt === previous?.finishedAt) {
        // The build was dropped before it finished, for example because sources changed.
        if (previous?.startedAt && !state.startedAt) untrack(() => deviceLink.afterCancel())
        return
      }
      if (state.phase === 'error') {
        const message = state.diagnostics[0]?.message ?? 'The build failed.'
        untrack(() => deviceLink.afterFailure(message))
      }
      if (state.phase === 'cancelled') untrack(() => deviceLink.afterCancel())
      if (state.phase === 'error' && state.overwrite) {
        const rule = state.overwrite
        untrack(() => minecraftSync.afterUnmanagedPack(rule))
        return
      }
      if (state.phase !== 'success') return
      options.markBuild()
      if (state.stats) {
        const stats = state.stats
        untrack(() => minecraftSync.afterBuild(stats))
        untrack(() => deviceLink.afterBuild(stats, state.trigger))
      }
      untrack(() => bdsServer.afterBuild())
    }
  )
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
  useServerMove({
    pin: () => {
      if (!serverInUse()) return null
      const profile = findProfile(projectCommands.buildProfiles(), workspace.buildProfile())
      return JSON.stringify(serverPin(profile))
    },
    start: () => bdsServer.start(),
    build: () => build.runBuild()
  })
  const sessionProfile = useSessionProfile({
    project: workspace.project,
    current: workspace.currentProject,
    profiles: projectCommands.buildProfiles,
    profilesState: projectCommands.profilesState,
    serverInUse,
    defaultProfile: idePrefs.defaultBuildProfile,
    stored: {
      read: id => readStored(persistentStorage, `salp-build-profile:${id}`),
      write: (id, profile) => writeStored(persistentStorage, `salp-build-profile:${id}`, profile)
    },
    setProfile: (profile, mode) => build.setProfile(profile, mode),
    configure: configuration => workspace.configureSession(configuration),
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
      const profile = findProfile(projectCommands.buildProfiles(), workspace.buildProfile())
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

  /** Switches to the profile `name` and the mode that `config.json` sets for it. */
  function selectProfile(name: string) {
    return sessionProfile.choose(name)
  }
  /** The server and the debugger need a development build. */
  async function ensureDevelopmentProfile() {
    if (workspace.buildMode() !== 'debug') await selectProfile(DEFAULT_PROFILE)
  }
  async function launchDedicatedServer() {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    showServerPanel()
    if (!bdsServer.eulaAccepted()) return
    await ensureDevelopmentProfile()
    if (!operation.isCurrent()) return
    if (!(await saveAll())) return
    await build.runBuild()
    if (!operation.isCurrent()) return
    await bdsServer.start()
  }

  function watchSaves() {
    // Build after every save while a server is running, even if watch builds are off.
    createEffect(
      () =>
        (idePrefs.watchBuilds() && !buildMethod.unanswered() && !buildMethod.exports()) ||
        bdsServer.running(),
      enabled => untrack(() => build.setWatchEnabled(enabled))
    )
  }

  return {
    bdsServer,
    minecraftSync,
    deviceLink,
    liveReload,
    buildMethod,
    draftTests,
    userBuild,
    configuration: sessionProfile.configuration,
    selectProfile,
    ensureDevelopmentProfile,
    launchDedicatedServer,
    watchSaves
  }
}

export function createExportDialog(
  workspace: BuildProject['workspace'],
  projectCommands: ReturnType<typeof useIdeProjectCommands>,
  worlds: ReturnType<typeof createWorldDiscovery>
) {
  const { packRoots } = projectCommands
  return {
    get open() {
      return projectCommands.exportDialogOpen()
    },
    set open(value) {
      runWithOwner(null, () => projectCommands.setExportDialogOpen(() => value))
    },
    get busy() {
      return projectCommands.exportBusy()
    },
    get error() {
      return projectCommands.exportError()
    },
    get packs() {
      return Object.keys(packRoots())
    },
    get worlds() {
      return worlds.targets()
    },
    get worldDiscovery() {
      return worlds.status()
    },
    get channels() {
      const profiles = projectCommands.buildProfiles()
      const development = developmentProfile(workspace.buildMode(), workspace.buildProfile())
      return {
        release: exportChannels(findProfile(profiles, 'release')),
        development: exportChannels(findProfile(profiles, development))
      }
    },
    run: projectCommands.exportFromDialog
  }
}
