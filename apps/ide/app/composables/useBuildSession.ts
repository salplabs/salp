import { taskProgress } from '~/shared/taskProgress'
import { Accessor, createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import { HostFailure, hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'

import type {
  BuildStats,
  OpenedProject,
  ProjectSession,
  SalpBuildMode,
  SalpDiagnostic
} from '@salplabs/ide-runtime/protocol'
import { CoalescingTask } from '@salplabs/task-queue'
import {
  beginBuilding,
  finishFailure,
  finishSuccess,
  initialBuildState,
  isBusy,
  type BuildStateSnapshot
} from '../utils/buildState'
import { createBuildSessionControl } from './buildSessionControl'

export type BuildState = BuildStateSnapshot & {
  stats: BuildStats | null
  diagnostics: SalpDiagnostic[]
  /** After a build stopped at a pack Salp didn't write: the rule that replaces it. */
  overwrite: string | null
  /** Whether someone asked for this build, or watching saved files started it. */
  trigger: BuildTrigger
}

export type BuildTrigger = 'manual' | 'watch'

/** Saves closer together than this share one watch build. */
const SAVES_TOGETHER_MS = 250

function parseDiagnosticMessage(message: string): SalpDiagnostic {
  const match = message.match(/^(.+?):(\d+)(?::(\d+))?\s*[-—:]?\s*(.*)$/)
  if (match) {
    return {
      kind: 'salpDiagnostic',
      path: match[1],
      line: Number(match[2]),
      column: match[3] ? Number(match[3]) : undefined,
      message: match[4]?.trim() || message
    }
  }
  return { kind: 'salpDiagnostic', message }
}

export function useBuildSession(options: {
  project: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
  subscribeProjectChange?: (
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ) => () => void
  buildMode: Accessor<SalpBuildMode>
  /** Switch the open session, which keeps its sources, to `mode`. */
  setBuildMode?: (mode: SalpBuildMode) => Promise<void>
  buildProfile?: Accessor<string>
  /** Switch the open session to `profile`, which compiles in `mode`. */
  setBuildProfile?: (profile: string, mode: SalpBuildMode) => Promise<void>
  /** Wait until editor commits and their host overlays have settled. */
  beforeBuild?: () => Promise<void>
  /** The session that builds, when not the project's own: that of a draft being tested. */
  source?: (opened: OpenedProject) => Promise<ProjectSession>
}) {
  let accepted: BuildState = {
    ...initialBuildState(),
    stats: null,
    diagnostics: [],
    overwrite: null,
    trigger: 'manual'
  }
  const [state, setState] = createSignal<BuildState>(accepted)
  const publishState = (update: (current: BuildState) => BuildState) => {
    accepted = update(accepted)
    setState(accepted)
  }
  const currentProject = options.currentProject ?? options.project
  let acceptedWatch = false
  const [watchEnabled, writeWatchEnabled] = createSignal(false)
  let watchTimer: ReturnType<typeof setTimeout> | null = null
  let lastSavedAt = -Infinity
  const control = createBuildSessionControl()
  let sourceRevision = 0
  let scheduler: CoalescingTask<void> | null = null
  /** A build someone asked for is waiting; it wins over watch builds it coalesces with. */
  let manualPending = false
  /** One that starts over is waiting; it wins over any build it coalesces with. */
  let fullPending = false
  /**
   * The session that read the whole project while watch builds were on. Later
   * watch builds only need the changes it hears of.
   */
  let followed: { session: ProjectSession; stop?: () => void } | null = null
  /** The session of the build running now. */
  let building: ProjectSession | null = null
  /** Counts cancellations, for a build whose session has not started yet. */
  let cancelled = 0

  function unfollow() {
    followed?.stop?.()
    followed = null
  }

  /** Hear of files other programs change from before the full build starts. */
  async function follow(session: ProjectSession) {
    unfollow()
    const next: NonNullable<typeof followed> = { session }
    followed = next
    try {
      const stop = await session.watch?.(() => {
        // The debounced build that is already due includes this change.
        if (!watchTimer) scheduleWatchBuild()
      })
      if (followed === next) next.stop = stop
      else stop?.()
    } catch (cause) {
      if (followed === next) followed = null
      console.warn('[salp] Could not follow project files.', cause)
    }
  }

  const isBuilding = createMemo(() => isBusy(state().phase))

  const [now, setNow] = createSignal(0)
  createEffect(isBuilding, busy => {
    if (!busy) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(timer)
  })
  const elapsedMs = () => {
    const { startedAt, finishedAt } = state()
    return startedAt ? Math.max(0, (finishedAt ?? now()) - startedAt) : 0
  }

  async function executeBuild(opened: OpenedProject, generation: number) {
    const isSessionCurrent = () =>
      control.isSessionCurrent(generation) &&
      currentProject()?.session === opened.session &&
      currentProject()?.id === opened.id
    if (!isSessionCurrent()) return
    let revision = sourceRevision
    const cancelledBefore = cancelled
    const isCurrent = () => isSessionCurrent() && revision === sourceRevision
    const trigger: BuildTrigger = manualPending ? 'manual' : 'watch'
    manualPending = false
    const full = fullPending
    fullPending = false

    // IDE sessions compile saved files; drafts remain available to live previews.
    publishState(() => ({
      ...beginBuilding({
        ...initialBuildState(),
        startedAt: Date.now()
      }),
      stats: null,
      diagnostics: [],
      overwrite: null,
      trigger
    }))

    const task = taskProgress.start({
      label: 'Salp build',
      icon: 'hammer',
      detail: 'Saving project files'
    })
    try {
      await options.beforeBuild?.()
      if (!isSessionCurrent()) return
      const following = followed?.session === opened.session
      if (acceptedWatch && !following) {
        await follow(opened.session)
        if (!isSessionCurrent()) return
      }
      revision = sourceRevision
      const session = (await options.source?.(opened)) ?? opened.session
      if (!isSessionCurrent()) return
      if (cancelled !== cancelledBefore)
        throw new HostFailure({
          code: 'cancelled',
          message: 'The build was cancelled.',
          paths: [],
          causes: []
        })
      building = session
      const stats = await session.build(
        phase => {
          if (isCurrent()) {
            task.update({ detail: phase })
            publishState(previous => ({ ...previous, progress: phase }))
          }
        },
        // A draft's session hears of no changes, so it reads its files again.
        {
          tracked: trigger === 'watch' && following && session === opened.session,
          full
        }
      )
      if (!isCurrent()) return
      publishState(() => ({
        ...accepted,
        ...finishSuccess(accepted, Date.now()),
        stats,
        diagnostics: (stats.warnings ?? []).map(parseDiagnosticMessage),
        overwrite: null
      }))
    } catch (err) {
      if (!isCurrent()) return
      const failure = hostErrorFromUnknown(err)
      const message = failure.message
      const diagnostic =
        typeof err === 'object' && err && 'kind' in err
          ? (err as SalpDiagnostic)
          : parseDiagnosticMessage(message)
      publishState(() => ({
        ...accepted,
        ...finishFailure(accepted, Date.now(), err),
        diagnostics: [diagnostic],
        overwrite: failure.code === 'unmanaged-pack' ? (failure.overwrite ?? null) : null
      }))
    } finally {
      building = null
      task.finish()
      if (isSessionCurrent() && revision !== sourceRevision) {
        publishState(() => ({
          ...initialBuildState(),
          stats: null,
          diagnostics: [],
          overwrite: null,
          trigger: accepted.trigger
        }))
      }
    }
  }

  /**
   * Build now, or after the build running now; watched saves pass `watch`. A
   * `full` build starts over instead of building what changed.
   */
  async function runBuild(trigger: BuildTrigger = 'manual', full = false) {
    const opened = currentProject()
    if (!opened) return
    if (trigger === 'manual') manualPending = true
    if (full) fullPending = true
    const generation = control.sessionGeneration()
    scheduler ??= new CoalescingTask(() => executeBuild(opened, generation))
    try {
      await scheduler.request()
    } catch {
      // Pending requests are rejected when their session closes or is cancelled.
      // Execution errors are reported by executeBuild for the current session.
    }
  }

  function cancel() {
    control.bumpWatch()
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = null
    manualPending = false
    fullPending = false
    scheduler?.cancelPending()
    cancelled++
    const session = currentProject()?.session
    session?.cancel()
    if (building !== session) building?.cancel()
  }

  function scheduleWatchBuild() {
    sourceRevision++
    if (!isBusy(accepted.phase)) {
      publishState(() => ({
        ...initialBuildState(),
        stats: null,
        diagnostics: [],
        overwrite: null,
        trigger: accepted.trigger
      }))
    }
    if (!acceptedWatch || !currentProject()) {
      return
    }
    if (watchTimer) {
      clearTimeout(watchTimer)
    }
    const generation = control.bumpWatch()
    // A save on its own builds at once. More of them right after it, as from
    // Save All, wait until no other comes and share one build.
    const savedAt = Date.now()
    const delay = savedAt - lastSavedAt < SAVES_TOGETHER_MS ? SAVES_TOGETHER_MS : 0
    lastSavedAt = savedAt
    watchTimer = setTimeout(() => {
      watchTimer = null
      if (!control.isWatchCurrent(generation) || !acceptedWatch) {
        return
      }
      void runBuild('watch')
    }, delay)
  }

  function setWatchEnabled(enabled: boolean) {
    acceptedWatch = enabled
    writeWatchEnabled(() => enabled)
    if (!enabled) unfollow()
    if (!enabled && watchTimer) {
      clearTimeout(watchTimer)
      watchTimer = null
    }
  }

  async function setProfile(profile: string, mode: SalpBuildMode) {
    const request = control.bumpMode()
    if (
      options.buildProfile?.() === profile &&
      options.buildMode() === mode &&
      currentProject()?.buildMode === mode &&
      // Another project, or this one reopened, has a session of its own to configure.
      currentProject()?.buildProfile === profile
    )
      return
    await options.setBuildProfile?.(profile, mode)
    if (control.isModeCurrent(request) && currentProject()) forgetLastBuild()
  }

  async function setMode(mode: SalpBuildMode) {
    const request = control.bumpMode()
    if (options.buildMode() === mode && currentProject()?.buildMode === mode) {
      return
    }
    await options.setBuildMode?.(mode)
    if (control.isModeCurrent(request) && currentProject()) forgetLastBuild()
  }

  /**
   * Switching profile, mode or source doesn't build: the last build, or one still
   * running, described the other one, so its result goes, and the next save or
   * Build uses the new one. A save already waiting to build still does.
   */
  function forgetLastBuild() {
    sourceRevision++
    clear()
  }

  let boundProject = currentProject()
  function retireProject(next: OpenedProject | null) {
    if (next === boundProject) return
    boundProject = next
    control.bumpSession()
    void scheduler?.close()
    scheduler = null
    manualPending = false
    fullPending = false
    unfollow()
    // Watch builds are a preference, not project state: drop only the old project's pending build.
    if (watchTimer) {
      clearTimeout(watchTimer)
      watchTimer = null
    }
    publishState(() => ({
      ...initialBuildState(),
      stats: null,
      diagnostics: [],
      overwrite: null,
      trigger: accepted.trigger
    }))
  }
  const stopProject = options.subscribeProjectChange?.((_previous, next) => retireProject(next))
  createEffect(
    () => options.project(),
    next => retireProject(next),
    { defer: true }
  )

  function clear() {
    if (!isBusy(accepted.phase))
      publishState(() => ({
        ...initialBuildState(),
        stats: null,
        diagnostics: [],
        overwrite: null,
        trigger: accepted.trigger
      }))
  }

  onCleanup(() => {
    stopProject?.()
    unfollow()
    control.bumpSession()
    control.dispose()
    void scheduler?.close()
    if (watchTimer) {
      clearTimeout(watchTimer)
    }
  })

  return {
    state,
    snapshot: () => accepted,
    clear,
    isBuilding,
    elapsedMs,
    watchEnabled,
    runBuild,
    cancel,
    setMode,
    setProfile,
    /** Another source builds from now on. */
    sourceChanged: forgetLastBuild,
    setWatchEnabled,
    scheduleWatchBuild
  }
}
