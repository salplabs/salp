import { createEffect, createSignal, onCleanup, untrack, type Accessor } from '@solidjs/signals'
import type { BuildStats, DeviceBuild, DeviceLinkStatus, DeviceProject } from '@salplabs/protocol'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createGenerationGate, createLatestValueQueue } from '@salplabs/task-queue'
import { Cell } from '~/shared/cell'
import type { BuildTrigger } from '~/builds/useBuildSession'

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
  const status = new Cell<DeviceLinkStatus>({ running: false, requested: false })
  const [open, setOpen] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const runtime = () => import('@salplabs/ide-runtime/desktop')

  /** The last build that changed something; exports name the build they package. */
  let changedBuild = 0
  let lastFailure: string | null = null
  // Requests arrive before the next status poll.
  let building: { requested: boolean } | undefined
  function finishBuild() {
    const requested = status.now.requested || !!building?.requested
    building = undefined
    return requested
  }

  // Builds of the project before say nothing about this one. A device that asked gets this one.
  createEffect(options.project, (_, before) => {
    if (!before) return
    lastFailure = null
    changedBuild += 1
    if (building && finishBuild()) answerRequest()
  })

  type Desktop = Awaited<ReturnType<typeof runtime>>
  let page: ReturnType<typeof observe> | undefined
  const lifetime = createGenerationGate()
  onCleanup(() => {
    lifetime.dispose()
    page?.close()
  })

  /** Each desktop page has one listener, poll and queue of exports. */
  function observe(desktop: Desktop) {
    const current = () => page === self
    const poll = setInterval(async () => {
      const previous = status.now
      const next = await desktop.deviceLinkStatus().catch(() => null)
      if (next && current() && previous === status.now) status.set(next)
    }, STATUS_POLL_MS)
    let unlisten: (() => void) | undefined
    const ready = desktop
      .listenDeviceRequests(() => {
        if (current()) void answerRequest()
      })
      .then(stop => {
        if (current()) unlisten = stop
        else stop()
      })
      .catch(cause => {
        if (current()) self.close()
        throw cause
      })

    // Keep draining after a failure. Only the last attempt decides the result.
    let failure: unknown
    const exports = createLatestValueQueue<number>(async build => {
      failure = undefined
      try {
        const latest = await options.developmentExport()
        if (!current()) return
        const next = await desktop.publishToDevices(latest.label, latest.files, {
          version: latest.version,
          build
        })
        if (current()) status.set(next)
      } catch (cause) {
        failure = cause
      }
    })
    async function publish() {
      await exports.push(changedBuild)
      if (current() && failure !== undefined) throw failure
    }
    const self = {
      ready,
      publish,
      async publishReporting() {
        try {
          await publish()
          if (current()) setError(null)
        } catch (cause) {
          if (!current()) return
          const message = hostErrorFromUnknown(cause).message
          setError(message)
          await desktop.failDeviceRequest(message).catch(() => {})
        }
      },
      fail: (message: string) => desktop.failDeviceRequest(message).catch(() => {}),
      report(build: DeviceBuild) {
        void desktop.reportDeviceBuild({ project: options.describe(), build }).catch(() => {})
      },
      close() {
        page = undefined
        exports.dispose()
        clearInterval(poll)
        unlisten?.()
      }
    }
    return self
  }

  // The desktop app may still serve the page after this view was recreated.
  async function restore() {
    const epoch = lifetime.generation
    const previous = status.now
    try {
      const desktop = await runtime()
      const next = await desktop.deviceLinkStatus().catch(() => null)
      if (!lifetime.isCurrent(epoch) || page || previous !== status.now) return
      if (next) status.set(next)
      if (!status.now.running) return
      page = observe(desktop)
      if (status.now.requested) void answerRequest()
      await page.ready
    } catch (cause) {
      if (lifetime.isCurrent(epoch) && !page) setError(hostErrorFromUnknown(cause).message)
    }
  }
  createEffect(options.native, native => {
    if (native && !page) void restore()
  })

  function report(build: DeviceBuild) {
    if (status.now.running) page?.report(build)
  }

  /** A device asked for the latest build: export it now, or once the running build is done. */
  function answerRequest() {
    if (!status.now.running || !page) return
    if (building) building.requested = true
    else if (lastFailure !== null) void page.fail(`The last build failed: ${lastFailure}`)
    else void page.publishReporting()
  }

  async function show() {
    if (lifetime.disposed || !options.native() || !options.project()) return
    setOpen(true)
    setError(null)
    setBusy(true)
    const epoch = lifetime.generation
    try {
      const desktop = await runtime()
      const next = await desktop.startDeviceLink()
      if (!lifetime.isCurrent(epoch)) return
      status.set(next)
      const started = (page ??= observe(desktop))
      await started.ready
      if (page !== started) return
      report({
        sequence: changedBuild,
        phase: lastFailure === null ? 'succeeded' : 'failed',
        at: Date.now(),
        ...(lastFailure === null ? {} : { message: lastFailure })
      })
      await started.publish()
    } catch (cause) {
      if (lifetime.isCurrent(epoch)) setError(hostErrorFromUnknown(cause).message)
    } finally {
      if (lifetime.isCurrent(epoch)) setBusy(false)
    }
  }

  async function stop() {
    const epoch = lifetime.bump()
    page?.close()
    setBusy(false)
    try {
      await (await runtime()).stopDeviceLink()
      if (!lifetime.isCurrent(epoch) || page) return
      status.set({ running: false, requested: false })
      setOpen(false)
    } catch (cause) {
      if (!lifetime.isCurrent(epoch) || page) return
      setError(hostErrorFromUnknown(cause).message)
      await restore()
    }
  }

  return {
    available: options.native,
    status: () => status.value,
    open,
    busy,
    error,
    /** Start serving, publish the development build and show the window. */
    show,
    /** Hide the window; the page keeps running. */
    close: () => setOpen(false),
    stop,
    /** A build started. */
    beforeBuild() {
      building ??= { requested: false }
      report({ sequence: changedBuild + 1, phase: 'building', at: Date.now() })
    },
    /**
     * A build was cancelled or dropped unfinished, as when sources changed
     * while it ran; the page shows the one before it again, and a device that
     * asked meanwhile gets that one.
     */
    afterCancel() {
      if (!building) return
      const asked = finishBuild()
      report(
        lastFailure === null
          ? { sequence: changedBuild, phase: 'succeeded', at: Date.now() }
          : { sequence: changedBuild + 1, phase: 'failed', at: Date.now(), message: lastFailure }
      )
      if (asked) answerRequest()
    },
    /** A build failed. */
    afterFailure(message: string) {
      const requested = finishBuild()
      lastFailure = message
      report({ sequence: changedBuild + 1, phase: 'failed', at: Date.now(), message })
      if (status.now.running && requested) void page?.fail(`The build failed: ${message}`)
    },
    /** After a successful build. */
    afterBuild(stats: BuildStats, trigger: BuildTrigger) {
      const requested = finishBuild()
      lastFailure = null
      const changed = buildChanged(stats)
      if (changed) changedBuild += 1
      const current = status.now
      if (!current.running) return
      report({ sequence: changedBuild, phase: 'succeeded', at: Date.now() })
      const offered = current.export?.build
      if (offered === changedBuild) return
      // A device that asked gets this build with any profile; otherwise only
      // a profile that builds for devices updates the page.
      if (
        (requested || untrack(options.followsBuilds)) &&
        exportAfterBuild({ trigger, changed, empty: !current.export, requested })
      )
        void page?.publishReporting()
    }
  }
}
