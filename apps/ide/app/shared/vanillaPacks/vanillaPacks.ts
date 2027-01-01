import { createSignal, type Accessor } from '@solidjs/signals'
import type {
  MinecraftEdition,
  VanillaCatalog,
  VanillaDownloadProgress,
  VanillaRelease,
  VanillaStatus,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'
import type { VanillaSourceOptions } from '../vanillaSource'

/**
 * Whether a release is installed for the settings. `fallback` marks another
 * installed release used while the chosen one is not installed: the newest
 * on the chosen edition, else on the other edition.
 */
export type VanillaPacksStatus =
  | { kind: 'checking' }
  | { kind: 'missing' }
  | { kind: 'installed'; version: VanillaVersion; fallback?: true }
  | { kind: 'error'; message: string }

export type VanillaPacksProgress = {
  phase: 'resolving' | 'download' | 'unpack' | 'ready'
  completed: number
  total: number
}

/**
 * The one install task. A failed download can be retried as it was; a refused
 * ZIP would be refused again, so its `retry` asks for another file.
 */
type VanillaPacksInstall =
  | { kind: 'idle' }
  | { kind: 'running'; progress: VanillaPacksProgress | null }
  | { kind: 'failed'; source: 'download' | 'archive'; message: string; retry(): void }

export type VanillaPacksState = { status: VanillaPacksStatus; install: VanillaPacksInstall }

/** What `request()` resolves with. Failures stay in `state().install`. */
type VanillaPacksResult = VanillaCatalog | 'cancelled' | 'failed'

/** The download dialog's question; the dialog keeps its own view state. */
export type VanillaDownloadRequest = {
  /** The settings' release, preselected. */
  initial: VanillaSourceOptions
  /** Whether this host can download releases itself; browsers install a ZIP instead. */
  canDownload: boolean
  /** The largest ZIP the service installs, once the status was read; checked before reading a file. */
  maxArchiveBytes(): number | null
  releases(): Promise<readonly VanillaRelease[]>
  /** A null version is the newest release on the edition. */
  download(choice: VanillaSourceOptions): void
  installFile(file: File): void
  cancel(): void
}

export type VanillaPackSource = {
  /** The service resolves which installed release the settings select. */
  status(options: VanillaSourceOptions): Promise<VanillaStatus>
  releases(): Promise<VanillaRelease[]>
  /** An installed release's file catalog. */
  catalog(version: VanillaVersion): Promise<VanillaCatalog>
  download(
    edition: MinecraftEdition,
    version: string,
    onProgress: (progress: VanillaDownloadProgress) => void
  ): Promise<VanillaCatalog>
  /** The service reads the release from the file name and verifies the bytes. */
  installArchive(
    fileName: string,
    bytes: Uint8Array,
    onProgress: (progress: VanillaDownloadProgress) => void
  ): Promise<VanillaCatalog>
}

/** The Vanilla Packs settings; `write` changes edition and version together. */
export type VanillaPacksSettings = {
  read(): VanillaSourceOptions
  write(choice: VanillaSourceOptions): void
  /** Called once per external change of the edition or version. */
  subscribe(listener: () => void): () => void
}

type VanillaPacksTask = {
  update(progress: { detail: string; completed: number; total: number }): void
  fail(cause: unknown): void
  finish(): void
}

type VanillaPacksOptions = {
  source: VanillaPackSource
  settings: VanillaPacksSettings
  canDownload(): boolean
  /** A background task shown while installing. */
  task?(icon: string): VanillaPacksTask
  /** Detach catalog reads started before an install. */
  installed?(): void
  /** The release in use changed after the first check (switch, install, fallback). */
  releaseChanged?(): void
}

/**
 * Whether what vanilla draws is missing: no usable release, or one installing
 * or failed. Quiet while the first check runs.
 */
export const lacksVanillaPacks = ({ status, install }: VanillaPacksState) =>
  install.kind !== 'idle' || status.kind === 'missing' || status.kind === 'error'

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const sameRelease = (left: VanillaVersion, right: VanillaVersion) =>
  left.edition === right.edition &&
  left.version === right.version &&
  left.revision === right.revision

const phaseOf = (phase: string): VanillaPacksProgress['phase'] =>
  phase === 'download' || phase === 'unpack' || phase === 'ready' ? phase : 'resolving'

const detailOf = (phase: VanillaPacksProgress['phase']) =>
  phase === 'download'
    ? 'Downloading release ZIP'
    : phase === 'unpack'
      ? 'Verifying and unpacking files'
      : 'Reading release metadata'

type Attempt = { kind: 'download'; choice: VanillaSourceOptions } | { kind: 'archive'; file: File }

const idle: VanillaPacksInstall = { kind: 'idle' }

/**
 * Whether the settings' vanilla release is installed, and the one way to
 * install one. Nothing runs until a method is called.
 */
export function createVanillaPacks(options: VanillaPacksOptions) {
  const { source, settings } = options
  let current: VanillaPacksState = { status: { kind: 'checking' }, install: idle }
  const [state, publish] = createSignal<VanillaPacksState>(current)
  const [dialog, setDialog] = createSignal<VanillaDownloadRequest | null>(null)
  const [archiveLimit, setArchiveLimit] = createSignal<number | null>(null)
  /** The release in use as one key; undefined until the first check resolves. */
  let release: string | null | undefined
  const update = (patch: Partial<VanillaPacksState>) => {
    current = { ...current, ...patch }
    publish(current)
    const status = patch.status
    if (!status || status.kind === 'checking') return
    const next =
      status.kind === 'installed'
        ? `${status.version.edition}/${status.version.version}/${status.version.revision}`
        : null
    const changed = release !== undefined && next !== release
    release = next
    if (changed) options.releaseChanged?.()
  }

  let checks = 0
  let checked: Promise<VanillaPacksStatus> | null = null
  let running: Promise<VanillaCatalog | 'failed'> | null = null
  let asking: {
    promise: Promise<VanillaPacksResult>
    resolve(result: VanillaPacksResult): void
  } | null = null
  /** The settings the status was last read for; our own writes are not changes. */
  let observed: VanillaSourceOptions | null = null
  let unsubscribe: (() => void) | null = null
  const sameOptions = (left: VanillaSourceOptions | null, right: VanillaSourceOptions) =>
    !!left && left.edition === right.edition && left.version === right.version

  /** Follow settings changes from the first use on. */
  function connect() {
    unsubscribe ??= settings.subscribe(() => {
      if (sameOptions(observed, settings.read())) return
      if (current.install.kind === 'failed') update({ install: idle })
      void refresh()
    })
  }

  /** The release `selected` resolves to, as the service's catalog reads resolve it. */
  async function resolve(selected: VanillaSourceOptions): Promise<VanillaVersion | null> {
    const result = await source.status(selected)
    setArchiveLimit(result.maxArchiveBytes)
    return result.selected
  }
  /**
   * The release previews and catalogs use: the one the settings select,
   * else the newest installed on that edition, else on the other edition.
   * A missing choice never leaves an installed release unused.
   */
  async function usable(selected: VanillaSourceOptions): Promise<VanillaPacksStatus> {
    const chosen = await resolve(selected)
    if (chosen) return { kind: 'installed', version: chosen }
    const other: MinecraftEdition = selected.edition === 'stable' ? 'preview' : 'stable'
    const fallbacks: VanillaSourceOptions[] = [
      ...(selected.version ? [{ edition: selected.edition, version: null }] : []),
      { edition: other, version: null }
    ]
    for (const options of fallbacks) {
      const version = (await source.status(options)).selected
      if (version) return { kind: 'installed', version, fallback: true }
    }
    return { kind: 'missing' }
  }

  /** Read the download cache again; only the latest listing is published. */
  function refresh(): Promise<VanillaPacksStatus> {
    connect()
    const request = ++checks
    const selected = settings.read()
    observed = selected
    checked = (async (): Promise<VanillaPacksStatus> => {
      let next: VanillaPacksStatus
      try {
        next = await usable(selected)
      } catch (cause) {
        next = { kind: 'error', message: message(cause) }
      }
      if (request === checks) update({ status: next })
      return next
    })()
    return checked
  }

  /** The current status, checking once on first use. */
  function ensure(): Promise<VanillaPacksStatus> {
    connect()
    return checked ?? refresh()
  }

  /**
   * The installed release in use (the settings', else a fallback), or null
   * when none is or the check failed. A check that failed before runs again,
   * once for all callers: otherwise vanilla stays missing until a restart.
   */
  async function installedRelease(): Promise<VanillaVersion | null> {
    const check = ensure()
    let status = await check
    if (status.kind === 'error') status = await (checked === check ? refresh() : ensure())
    return status.kind === 'installed' ? status.version : null
  }

  /** The file catalog of `installedRelease()`, or null without one. */
  async function installedCatalog(): Promise<VanillaCatalog | null> {
    const version = await installedRelease()
    return version ? source.catalog(version) : null
  }

  async function perform(
    attempt: Attempt,
    onProgress: (progress: VanillaDownloadProgress) => void
  ): Promise<VanillaCatalog> {
    if (attempt.kind === 'archive') {
      const bytes = new Uint8Array(await attempt.file.arrayBuffer())
      return source.installArchive(attempt.file.name, bytes, onProgress)
    }
    let version = attempt.choice.version
    if (!version) {
      const releases = await source.releases()
      version = releases.find(entry => entry.edition === attempt.choice.edition)?.version ?? null
    }
    if (!version) throw new Error('No release is available for this edition.')
    return source.download(attempt.choice.edition, version, onProgress)
  }

  /**
   * Make the installed release the settings' release, but only once it is
   * installed: a failed download never breaks a working setup.
   */
  async function commit(attempt: Attempt, catalog: VanillaCatalog) {
    const before = settings.read()
    let next: VanillaSourceOptions | null = null
    if (attempt.kind === 'download') {
      if (before.edition !== attempt.choice.edition || before.version !== attempt.choice.version)
        next = attempt.choice
    } else {
      // Preserve "latest" only if it resolves to the installed ZIP.
      const selected = await resolve(before).catch(() => null)
      if (!sameOptions(before, settings.read())) return
      if (!selected || !sameRelease(selected, catalog.version))
        next = { edition: catalog.version.edition, version: catalog.version.version }
    }
    if (next) {
      observed = next
      settings.write(next)
    }
    // Only now: a refresh while the selection was resolved read the old
    // settings, and must not outlive the status read for the new ones.
    const request = ++checks
    observed = settings.read()
    const status = await usable(observed).catch(() => refresh())
    if (request !== checks) return
    checked = Promise.resolve(status)
    update({ status })
  }

  /** One install at a time; concurrent callers share it. */
  function run(attempt: Attempt): Promise<VanillaCatalog | 'failed'> {
    if (running) return running
    const task = options.task?.(attempt.kind === 'archive' ? 'file-archive' : 'download')
    update({ install: { kind: 'running', progress: null } })
    const progress = (value: VanillaDownloadProgress) => {
      const phase = phaseOf(value.phase)
      task?.update({ detail: detailOf(phase), completed: value.completed, total: value.total })
      if (current.install.kind === 'running')
        update({
          install: {
            kind: 'running',
            progress: { phase, completed: value.completed, total: value.total }
          }
        })
    }
    running = (async () => {
      try {
        const catalog = await perform(attempt, progress)
        options.installed?.()
        // Installed shows once the new status is in; going idle first would
        // flash the missing state and its Download button.
        await commit(attempt, catalog)
        update({ install: idle })
        return catalog
      } catch (cause) {
        task?.fail(cause)
        update({
          install: {
            kind: 'failed',
            source: attempt.kind,
            message: message(cause),
            retry: attempt.kind === 'archive' ? () => void request() : () => void run(attempt)
          }
        })
        return 'failed' as const
      } finally {
        task?.finish()
        running = null
      }
    })()
    return running
  }

  function settle(result: VanillaPacksResult) {
    const pending = asking
    asking = null
    setDialog(null)
    pending?.resolve(result)
  }

  /**
   * The only way to get packs installed: asks which release to install,
   * preselecting the settings' release, then installs it. Joins an install or
   * question already in progress.
   */
  function request(): Promise<VanillaPacksResult> {
    connect()
    if (running) return running
    if (asking) return asking.promise
    // A new question starts clean; the last failure is not this one's.
    if (current.install.kind === 'failed') update({ install: idle })
    // The status also carries the ZIP limit the dialog checks.
    void ensure()
    let resolve!: (result: VanillaPacksResult) => void
    const promise = new Promise<VanillaPacksResult>(done => {
      resolve = done
    })
    const ticket = { promise, resolve }
    asking = ticket
    const answer = (attempt: Attempt) => {
      if (asking !== ticket) return
      asking = null
      setDialog(null)
      void run(attempt).then(resolve)
    }
    setDialog({
      initial: settings.read(),
      canDownload: options.canDownload(),
      maxArchiveBytes: archiveLimit,
      releases: () => source.releases(),
      download: choice =>
        answer({
          kind: 'download',
          choice: { edition: choice.edition, version: choice.version?.trim() || null }
        }),
      installFile: file => answer({ kind: 'archive', file }),
      cancel: () => {
        if (asking === ticket) settle('cancelled')
      }
    })
    return promise
  }

  return {
    /** Status and install task as one value; read it directly. */
    state: state as Accessor<VanillaPacksState>,
    ensure,
    installedRelease,
    installedCatalog,
    /** Check the cache again, e.g. after removing a download. */
    refresh,
    request,
    /** The open download question, for the one dialog that answers it. */
    dialog: dialog as Accessor<VanillaDownloadRequest | null>,
    canDownload: () => options.canDownload(),
    dispose() {
      unsubscribe?.()
      unsubscribe = null
      if (asking) settle('cancelled')
    }
  }
}

export type VanillaPacks = ReturnType<typeof createVanillaPacks>
