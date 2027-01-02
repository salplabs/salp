import { taskProgress } from '~/shell/taskProgress'
import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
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
} from './buildState'
import { Cell } from '~/shared/cell'
import type { BuildSelection } from './useBuildSource'
import type { ProjectSelection } from '~/project/projectOperation'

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

function idleBuild(trigger: BuildTrigger): BuildState {
  return { ...initialBuildState(), stats: null, diagnostics: [], overwrite: null, trigger }
}

export function useBuildSession(options: {
  workspace: ProjectSelection
  /** Switch the open session to `profile`, which compiles in `mode`. */
  setBuildProfile?: (profile: string, mode: SalpBuildMode, targets?: string[]) => Promise<void>
  /** Wait until editor commits and their host overlays have settled. */
  beforeBuild?: () => Promise<void>
  /** The session that builds, when not the project's own: that of a draft being tested. */
  source?: (opened: OpenedProject) => Promise<BuildSelection>
}) {
  const build = new Cell(idleBuild('manual'))
  const watch = new Cell(false)
  const { projectNow, subscribeProjectChange } = options.workspace
  let watchTimer: ReturnType<typeof setTimeout> | null = null
  let lastSavedAt = -Infinity
  let profileRequest = 0
  let disposed = false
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

  const isBuilding = createMemo(() => isBusy(build.value.phase))

  const [now, setNow] = createSignal(0)
  createEffect(isBuilding, busy => {
    if (!busy) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(timer)
  })
  const elapsedMs = () => {
    const { startedAt, finishedAt } = build.value
    return startedAt ? Math.max(0, (finishedAt ?? now()) - startedAt) : 0
  }

  async function executeBuild(opened: OpenedProject, queue: CoalescingTask<void>) {
    const isSessionCurrent = () => scheduler === queue
    if (!isSessionCurrent()) return
    let revision = sourceRevision
    const cancelledBefore = cancelled
    const isCurrent = () => isSessionCurrent() && revision === sourceRevision
    const trigger: BuildTrigger = manualPending ? 'manual' : 'watch'
    manualPending = false
    const full = fullPending
    fullPending = false

    // IDE sessions compile saved files; drafts remain available to live previews.
    build.set({
      ...beginBuilding({ ...initialBuildState(), startedAt: Date.now() }),
      stats: null,
      diagnostics: [],
      overwrite: null,
      trigger
    })

    const task = taskProgress.start({
      label: 'Salp build',
      icon: 'hammer',
      detail: 'Saving project files'
    })
    try {
      await options.beforeBuild?.()
      if (!isSessionCurrent()) return
      const following = followed?.session === opened.session
      if (watch.now && !following) {
        await follow(opened.session)
        if (!isSessionCurrent()) return
      }
      revision = sourceRevision
      const selection = await options.source?.(opened)
      if (!isCurrent()) return
      if (selection && !selection.isCurrent()) {
        build.set(idleBuild(trigger))
        return
      }
      const session = selection?.session ?? opened.session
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
            build.set({ ...build.now, progress: phase })
          }
        },
        // A draft's session hears of no changes, so it reads its files again.
        {
          tracked: trigger === 'watch' && following && session === opened.session,
          full
        }
      )
      if (!isCurrent()) return
      build.set({
        ...build.now,
        ...finishSuccess(build.now, Date.now()),
        stats,
        diagnostics: (stats.warnings ?? []).map(parseDiagnosticMessage),
        overwrite: null
      })
    } catch (err) {
      if (!isCurrent()) return
      const failure = hostErrorFromUnknown(err)
      const message = failure.message
      const diagnostic =
        typeof err === 'object' && err && 'kind' in err
          ? (err as SalpDiagnostic)
          : parseDiagnosticMessage(message)
      build.set({
        ...build.now,
        ...finishFailure(build.now, Date.now(), err),
        diagnostics: [diagnostic],
        overwrite: failure.code === 'unmanaged-pack' ? (failure.overwrite ?? null) : null
      })
    } finally {
      if (isSessionCurrent()) building = null
      task.finish()
      if (isSessionCurrent() && revision !== sourceRevision) build.set(idleBuild(trigger))
    }
  }

  /**
   * Build now, or after the build running now; watched saves pass `watch`. A
   * `full` build starts over instead of building what changed.
   */
  async function runBuild(trigger: BuildTrigger = 'manual', full = false) {
    const opened = projectNow()
    if (!opened || disposed) return
    if (trigger === 'manual') manualPending = true
    if (full) fullPending = true
    if (!scheduler) {
      const queue: CoalescingTask<void> = new CoalescingTask(() => executeBuild(opened, queue))
      scheduler = queue
    }
    try {
      await scheduler.request()
    } catch {
      // Pending requests are rejected when their session closes or is cancelled.
      // Execution errors are reported by executeBuild for the current session.
    }
  }

  function stopTimer() {
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = null
  }

  function cancel() {
    stopTimer()
    manualPending = false
    fullPending = false
    scheduler?.cancelPending()
    cancelled++
    const session = projectNow()?.session
    session?.cancel()
    if (building !== session) building?.cancel()
  }

  function scheduleWatchBuild() {
    forgetLastBuild()
    if (disposed || !watch.now || !projectNow()) return
    stopTimer()
    // A save on its own builds at once. More of them right after it, as from
    // Save All, wait until no other comes and share one build.
    const savedAt = Date.now()
    const delay = savedAt - lastSavedAt < SAVES_TOGETHER_MS ? SAVES_TOGETHER_MS : 0
    lastSavedAt = savedAt
    watchTimer = setTimeout(() => {
      watchTimer = null
      void runBuild('watch')
    }, delay)
  }

  function setWatchEnabled(enabled: boolean) {
    watch.set(enabled)
    if (!enabled) {
      unfollow()
      stopTimer()
    }
  }

  async function setProfile(profile: string, mode: SalpBuildMode, targets?: string[]) {
    const request = ++profileRequest
    await options.setBuildProfile?.(profile, mode, targets)
    if (request === profileRequest && !disposed && projectNow()) forgetLastBuild()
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

  function retireProject() {
    profileRequest++
    building = null
    void scheduler?.close()
    scheduler = null
    manualPending = false
    fullPending = false
    unfollow()
    stopTimer()
    if (!disposed) build.set(idleBuild(build.now.trigger))
  }
  onCleanup(subscribeProjectChange(retireProject))
  onCleanup(() => {
    disposed = true
    retireProject()
  })

  function clear() {
    if (!isBusy(build.now.phase)) build.set(idleBuild(build.now.trigger))
  }

  return {
    state: () => build.value,
    snapshot: () => build.now,
    clear,
    isBuilding,
    elapsedMs,
    watchEnabled: () => watch.value,
    runBuild,
    cancel,
    setProfile,
    /** Another source builds from now on. */
    sourceChanged: forgetLastBuild,
    /** The next build starts over, because what it works with changed outside of the project. */
    startOver() {
      fullPending = true
      forgetLastBuild()
    },
    setWatchEnabled,
    scheduleWatchBuild
  }
}
