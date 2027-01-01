import { createEffect, createMemo, onCleanup, runWithOwner, untrack } from '@solidjs/signals'
import { exportProject } from '@salplabs/ide-runtime/browser'
import type { useIdePrefs } from '~/shell/useIdePrefs'
import { useProjectExport } from '~/builds/useProjectExport'
import type { ProjectConfig } from '~/project/useProjectConfig'
import { updatePreference } from '~/utils/idePreferences'
import type { NotificationSink } from '~/utils/notifications'
import { StaleProjectOperation } from '~/utils/projectOperation'
import type { DraftTests } from '~/workbench/agent/draftTest'
import type { ScriptDebugger } from '~/workbench/debugger/scriptDebugger'
import { useBuildSession } from '~/builds/useBuildSession'
import { useBuildSource } from '~/builds/useBuildSource'
import { useMinecraftSync } from '~/minecraft/useMinecraftSync'
import { useExportStatus } from '~/builds/useExportStatus'
import { useServerMove } from '~/minecraft/useServerMove'
import type { BuildConfiguration } from '~/builds/useSessionProfile'
import { useDeviceLink } from '~/minecraft/useDeviceLink'
import { useLiveReload } from '~/minecraft/useLiveReload'
import { useBuildMethod } from '~/builds/useBuildMethod'
import {
  developmentProfile,
  exportChannels,
  findProfile,
  profileLabel,
  serverPin
} from '~/shared/buildProfiles'
import { createBuildProfile, createServer } from './buildProfile'
import type { Project } from './project'
import type { createWorldDiscovery } from './worlds'

export type Build = ReturnType<typeof createBuild>

export function createBuild(options: { project: Project; configuration: BuildConfiguration }) {
  const { workspace, documents, lifetime } = options.project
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
    configuration: () => options.configuration.forProfile(untrack(workspace.buildProfile))
  })
  const buildSession = useBuildSession({
    source: buildSource.session,
    workspace,
    beforeBuild: async () => {
      const operation = lifetime.capture()
      if (!operation) throw new StaleProjectOperation()
      if (exportStatus.busyNow())
        throw new Error('Wait for the current export to finish before building.')
      await operation.run(() => operation.controller.waitForWrites())
    },
    buildMode: workspace.buildMode,
    setBuildMode: workspace.setBuildMode,
    buildProfile: workspace.buildProfile,
    // Passes the targets in the same request, so that the server stays one of them.
    setBuildProfile: (profile, mode) =>
      workspace.setBuildProfile(profile, mode, options.configuration.forProfile(profile))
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

export type Builds = ReturnType<typeof createBuilds>

/** What builds the open project: its server, the builds themselves and the profile they use. */
export function createBuilds(
  options: Parameters<typeof createServer>[0] &
    Pick<Parameters<typeof createBuildProfile>[0], 'idePrefs' | 'persistentStorage'>
) {
  const server = createServer(options)
  const engine = createBuild({ project: options.project, configuration: server.configuration })
  const profile = createBuildProfile({ ...options, server, build: engine.build })
  return { ...engine, server, profile }
}

export function createProjectExport(
  { workspace, documents, lifetime }: Project,
  { build, exportStatus }: Build,
  options: Pick<Parameters<typeof useProjectExport>[0], 'buildProfiles' | 'toast'>
) {
  return useProjectExport({
    ...options,
    workspace,
    lifetime,
    beforeExport: async () => {
      const operation = lifetime.capture()
      if (!operation) throw new StaleProjectOperation()
      if (build.isBuilding())
        throw new Error('Wait for the current build to finish before exporting.')
      await operation.run(() => operation.controller.waitForWrites())
    },
    exportSourceRevision: () => documents.controller.storageRevision,
    exportStatus
  })
}

export type BuildTargets = ReturnType<typeof createBuildTargets>

export function createBuildTargets(options: {
  project: Project
  builds: Builds
  idePrefs: ReturnType<typeof useIdePrefs>
  projectExport: ReturnType<typeof useProjectExport>
  config: ProjectConfig
  scriptDebugger: ScriptDebugger | undefined
  toast: NotificationSink
  markBuild(): void
  saveAll(): Promise<boolean>
  openConsole(): void
  showServerPanel(): void
}) {
  const {
    project: { workspace, lifetime },
    projectExport,
    config,
    idePrefs,
    scriptDebugger,
    toast,
    saveAll,
    openConsole,
    showServerPanel
  } = options
  const { build, buildSession, buildSource, exportStatus, server } = options.builds
  const { native, bdsServer, serverInUse } = server
  const { selectProfile, ensureDevelopmentProfile } = options.builds.profile
  const minecraftSync = useMinecraftSync({
    project: workspace.project,
    native,
    toast,
    profile: workspace.buildProfile,
    preview: () => findProfile(config.buildProfiles(), workspace.buildProfile()).preview,
    async configureSession({ profile, overwrite }) {
      const lasting = server.configuration.forProfile(profile)
      // Only the session that builds next may overwrite packs.
      const draft = buildSource.selected()
      await workspace.configureSession(draft ? lasting : { ...lasting, overwrite })
      if (draft && buildSource.selected() === draft)
        buildSource.configure({ ...lasting, overwrite })
    },
    runBuild: async () => {
      const operation = lifetime.capture()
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
      findProfile(config.buildProfiles(), workspace.buildProfile()).targets.includes('device'),
    describe() {
      const project = untrack(workspace.project)?.name ?? ''
      const draft = buildSource.selected()
      const name = draft ? `${draft.title} – ${project}` : project
      const development = untrack(workspace.buildMode) === 'debug'
      // Devices get development builds, so `dev` replaces a release profile.
      const profile = development ? untrack(workspace.buildProfile) : 'dev'
      const summary = findProfile(config.buildProfiles(), profile)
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
  /**
   * Whether Build will ask where to test first. Until then, nothing builds on its own, because a
   * watch build would go where the user hasn't chosen.
   */
  const unanswered = () => native() && idePrefs.askBuildProfile()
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
        !unanswered() &&
        findProfile(config.buildProfiles(), workspace.buildProfile()).targets.some(
          target => target === 'minecraft' || target === 'minecraftPreview'
        )
    ),
    notify: (title, description) => void toast.add({ title, description, color: 'info' })
  })
  const buildMethod = useBuildMethod({
    asking: idePrefs.askBuildProfile,
    profile: workspace.buildProfile,
    targets: profile => findProfile(config.buildProfiles(), profile).targets,
    async chooseProfile(profile) {
      updatePreference('defaultBuildProfile', profile)
      await selectProfile(profile)
    },
    native,
    build: full => build.runBuild('manual', full),
    project: () => workspace.projectNow()?.locationKey,
    phase: () => build.snapshot().phase,
    minecraft: {
      check: () => liveReload.checkSetup(),
      connect: () => void liveReload.setUp({ announce: true })
    },
    web: {
      download: profile => projectExport.exportBuildAction(profile)
    },
    server: { running: () => bdsServer.active(), start: () => bdsServer.start() },
    device: { running: () => deviceLink.status().running, show: () => deviceLink.show() }
  })
  /** Tests the draft of an agent thread. Every build uses it until `stop` is called. */
  const draftTests: DraftTests = {
    current: () => buildSource.selected()?.id ?? null,
    shown: () => buildSource.current()?.id ?? null,
    async test(draft) {
      const operation = lifetime.capture()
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
      if (!untrack(unanswered)) await build.runBuild()
    }
  }
  createEffect(
    () => workspace.buildMode() === 'production',
    release => {
      if (release && buildSource.selected()) buildSource.select(null)
    }
  )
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
    workspace.subscribeProjectChange(() => {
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
  useServerMove({
    pin: () => {
      if (!serverInUse()) return null
      const profile = findProfile(config.buildProfiles(), workspace.buildProfile())
      return JSON.stringify(serverPin(profile))
    },
    start: () => bdsServer.start(),
    build: () => build.runBuild()
  })
  async function launchDedicatedServer() {
    const operation = lifetime.capture()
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

  // Build after every save while a server is running, even if watch builds are off.
  createEffect(
    () =>
      (idePrefs.watchBuilds() && !unanswered() && !buildMethod.exports()) || bdsServer.running(),
    enabled => untrack(() => build.setWatchEnabled(enabled))
  )

  return {
    minecraftSync,
    deviceLink,
    liveReload,
    buildMethod,
    draftTests,
    userBuild,
    launchDedicatedServer
  }
}

export function createExportDialog(
  workspace: Project['workspace'],
  projectExport: ReturnType<typeof useProjectExport>,
  config: ProjectConfig,
  worlds: ReturnType<typeof createWorldDiscovery>
) {
  return {
    get open() {
      return projectExport.exportDialogOpen()
    },
    set open(value) {
      runWithOwner(null, () => projectExport.setExportDialogOpen(() => value))
    },
    get busy() {
      return projectExport.exportBusy()
    },
    get error() {
      return projectExport.exportError()
    },
    get packs() {
      return Object.keys(config.packRoots())
    },
    get worlds() {
      return worlds.targets()
    },
    get worldDiscovery() {
      return worlds.status()
    },
    get channels() {
      const profiles = config.buildProfiles()
      const development = developmentProfile(workspace.buildMode(), workspace.buildProfile())
      return {
        release: exportChannels(findProfile(profiles, 'release')),
        development: exportChannels(findProfile(profiles, development))
      }
    },
    run: projectExport.exportFromDialog
  }
}
