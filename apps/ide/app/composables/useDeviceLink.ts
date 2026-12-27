import { createEffect, createSignal, onCleanup, untrack, type Accessor } from '@solidjs/signals'
import type { BuildStats, DeviceBuild, DeviceLinkStatus, DeviceProject } from '@salpland/protocol'
import { hostErrorFromUnknown } from '@salpland/ide-runtime/protocol'
import type { OpenedProject } from '@salpland/ide-runtime/browser/shell'
import type { BuildTrigger } from './useBuildSession'

const STATUS_POLL_MS = 2_000

/**
 * Whether a build changed what an export would hold. A build that published
 * nowhere can't tell, so it counts as a change.
 */
function buildChanged(stats: BuildStats): boolean {
  const published = stats.published ?? []
  return (
    !published.length ||
    published.some(destination => destination.filesWritten > 0 || destination.filesRemoved > 0)
  )
}

/**
 * When the device page gets a new export. Each one takes a version, so only
 * builds someone asked for are exported right away; watch builds wait until
 * a device asks for them, and builds that changed nothing reuse the export.
 */
export function exportAfterBuild(options: {
  trigger: BuildTrigger
  changed: boolean
  /** The page has no export yet. */
  empty: boolean
  /** A device asked for the latest build. */
  requested: boolean
}): boolean {
  if (options.empty || options.requested) return true
  return options.trigger === 'manual' && options.changed
}

type DeviceFile = { name: string; bytes: Uint8Array }

/**
 * Send to Device, on the desktop. The device page follows builds and offers
 * the latest Development Export.
 *
 * Builds count by what they change: a build that changed nothing keeps the
 * number of the one before, so the export made from that one still counts as
 * current and nothing is versioned twice.
 */
export function useDeviceLink(options: {
  project: Accessor<OpenedProject | null>
  native: Accessor<boolean>
  /**
   * Whether the profile builds for devices: a development profile with the
   * `device` target. Then builds update the page; otherwise devices ask.
   */
  followsBuilds: Accessor<boolean>
  /** The project and profile the page names. */
  describe: () => DeviceProject
  /** The current Development Export's archives and their version. */
  developmentExport: () => Promise<{ label: string; version: string; files: DeviceFile[] }>
}) {
  const status = createSignal<DeviceLinkStatus>({ running: false, requested: false })
  const open = createSignal(false)
  const busy = createSignal(false)
  const error = createSignal<string | null>(null)
  const runtime = () => import('@salpland/ide-runtime/desktop')

  /** The last build that changed something; exports name the build they package. */
  let changedBuild = 0
  /** The build reported as running, until it finishes. */
  let running: number | null = null
  let building = false
  let lastFailure: string | null = null
  /** A device asked while a build ran; it gets that build. The polled status lags. */
  let pendingRequest = false

  let poll: ReturnType<typeof setInterval> | undefined
  const stopPolling = () => {
    if (poll) clearInterval(poll)
    poll = undefined
  }
  let stopListening: (() => void) | undefined
  /** Callers that overlap share one listener, so a request is answered once. */
  let listening: Promise<void> | undefined
  let listenGeneration = 0
  const listen = () => {
    listening ??= (async () => {
      const generation = listenGeneration
      const module = await runtime()
      const stop = await module.listenDeviceRequests(() => void answerRequest())
      // Stopped meanwhile: don't keep a listener for a page that's gone.
      if (generation !== listenGeneration || !untrack(status[0]).running) {
        stop()
        if (generation === listenGeneration) listening = undefined
        return
      }
      stopListening = stop
    })().catch(cause => {
      listening = undefined
      throw cause
    })
    return listening
  }
  const unlisten = () => {
    listenGeneration += 1
    listening = undefined
    stopListening?.()
    stopListening = undefined
  }
  onCleanup(() => {
    stopPolling()
    unlisten()
  })
  const startPolling = () => {
    stopPolling()
    poll = setInterval(() => void refresh(), STATUS_POLL_MS)
  }
  const refresh = async () => {
    try {
      const next = await (await runtime()).deviceLinkStatus()
      if (next) status[1](next)
    } catch {
      // Status polls are best effort; the next one tries again.
    }
  }
  // The desktop app may still serve the page after this view was recreated.
  createEffect(
    () => options.native(),
    native => {
      if (!native || untrack(status[0]).running) return
      void refresh().then(() => {
        if (!untrack(status[0]).running) return
        if (!poll) startPolling()
        void listen()
        // A device may have asked while no view listened.
        if (untrack(status[0]).requested) void answerRequest()
      })
    }
  )

  const report = (build: DeviceBuild) => {
    if (!untrack(status[0]).running) return
    void runtime()
      .then(module => module.reportDeviceBuild({ project: options.describe(), build }))
      .catch(() => {
        // The page catches up with the next build.
      })
  }

  /** Export the development build and offer it on the page. One at a time. */
  let publishing: Promise<void> | null = null
  let again = false
  function publish(): Promise<void> {
    if (publishing) {
      again = true
      return publishing
    }
    publishing = (async () => {
      let failure: unknown
      do {
        again = false
        failure = undefined
        try {
          const build = changedBuild
          const latest = await options.developmentExport()
          status[1](
            await (
              await runtime()
            ).publishToDevices(latest.label, latest.files, { version: latest.version, build })
          )
        } catch (cause) {
          // A build that finished meanwhile is offered still; only the last
          // attempt's failure counts.
          failure = cause
        }
      } while (again)
      if (failure !== undefined) throw failure
    })().finally(() => {
      publishing = null
    })
    return publishing
  }

  function publishReporting() {
    return publish().then(
      () => error[1](null),
      async cause => {
        const message = hostErrorFromUnknown(cause).message
        error[1](message)
        // The page stops waiting and says why.
        await (await runtime()).failDeviceRequest(message).catch(() => {})
      }
    )
  }

  /** A device asked for the latest build: export it now, or once the running build is done. */
  async function answerRequest() {
    if (!untrack(status[0]).running) return
    if (building) {
      pendingRequest = true
      return
    }
    if (lastFailure !== null) {
      await (
        await runtime()
      )
        .failDeviceRequest(`The last build failed: ${lastFailure}`)
        .catch(() => {})
      return
    }
    await publishReporting()
  }

  async function show() {
    if (!options.native() || !options.project()) return
    open[1](true)
    error[1](null)
    busy[1](true)
    try {
      status[1](await (await runtime()).startDeviceLink())
      startPolling()
      await listen()
      // The page names the project and the last build before the first one here.
      report({
        sequence: changedBuild,
        phase: lastFailure === null ? 'succeeded' : 'failed',
        at: Date.now(),
        ...(lastFailure === null ? {} : { message: lastFailure })
      })
      await publish()
    } catch (cause) {
      error[1](hostErrorFromUnknown(cause).message)
    } finally {
      busy[1](false)
    }
  }

  async function stop() {
    stopPolling()
    unlisten()
    try {
      await (await runtime()).stopDeviceLink()
      status[1]({ running: false, requested: false })
      open[1](false)
    } catch (cause) {
      error[1](hostErrorFromUnknown(cause).message)
      // Show what is really running, and keep it current while it runs.
      await refresh()
      if (untrack(status[0]).running) {
        if (!poll) startPolling()
        void listen()
      }
    }
  }

  return {
    available: options.native,
    status: status[0],
    open: open[0],
    busy: busy[0],
    error: error[0],
    /** Start serving, publish the development build and show the window. */
    show,
    /** Hide the window; the page keeps running. */
    close: () => open[1](false),
    stop,
    /** A build started. */
    beforeBuild() {
      building = true
      running = changedBuild + 1
      report({ sequence: running, phase: 'building', at: Date.now() })
    },
    /**
     * A build was cancelled or dropped unfinished, as when sources changed
     * while it ran; the page shows the one before it again, and a device that
     * asked meanwhile gets that one.
     */
    afterCancel() {
      if (!building) return
      building = false
      running = null
      report(
        lastFailure === null
          ? { sequence: changedBuild, phase: 'succeeded', at: Date.now() }
          : { sequence: changedBuild + 1, phase: 'failed', at: Date.now(), message: lastFailure }
      )
      const asked = pendingRequest || untrack(status[0]).requested
      pendingRequest = false
      if (asked) void answerRequest()
    },
    /** A build failed. */
    afterFailure(message: string) {
      building = false
      lastFailure = message
      const sequence = running ?? changedBuild + 1
      running = null
      report({ sequence, phase: 'failed', at: Date.now(), message })
      const current = untrack(status[0])
      const asked = pendingRequest || current.requested
      pendingRequest = false
      if (current.running && asked)
        void runtime()
          .then(module => module.failDeviceRequest(`The build failed: ${message}`))
          .catch(() => {})
    },
    /** After a successful build. */
    afterBuild(stats: BuildStats, trigger: BuildTrigger) {
      building = false
      lastFailure = null
      running = null
      const changed = buildChanged(stats)
      if (changed) changedBuild += 1
      const current = untrack(status[0])
      if (!current.running) return
      report({ sequence: changedBuild, phase: 'succeeded', at: Date.now() })
      const offered = current.export?.build
      const requested = current.requested || pendingRequest
      pendingRequest = false
      if (offered === changedBuild) return
      // A device that asked gets this build with any profile; otherwise only
      // a profile that builds for devices updates the page.
      if (
        requested ||
        (untrack(options.followsBuilds) &&
          exportAfterBuild({ trigger, changed, empty: !current.export, requested }))
      )
        void publishReporting()
    }
  }
}
