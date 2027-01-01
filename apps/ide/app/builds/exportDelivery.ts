import { downloadBytes, type ExportedProject } from '@salplabs/ide-runtime/browser'
import type { ExportFormat } from '@salplabs/ide-runtime/protocol'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectOperation } from '~/project/projectOperation'
import { archiveDownloadName, type TemplateExportTarget } from './templateExport'

type Archive = { filename: string; bytes: Uint8Array }
type NoticeAction = { label: string; onClick: (event?: MouseEvent) => unknown }

/** An export of the project, which can consist of several formats. */
type Delivery = {
  results: readonly ExportedProject[]
  /** The format that was asked for. Without one, the profile decides. */
  format?: ExportFormat
  /** The world that was exported. Its name becomes the filename. */
  world?: TemplateExportTarget
}

/**
 * Downloads exports, says what was made and keeps the last one, so that it can be downloaded or
 * shared again without another export.
 */
export function createExportDelivery(toast: NotificationSink) {
  let kept: readonly Archive[] | null = null
  let noticeId: string | null = null

  function removeNotice() {
    if (noticeId) toast.remove?.(noticeId)
    noticeId = null
  }

  /** Lets go of the last export, for example because its project was closed. */
  function forget() {
    kept = null
    removeNotice()
  }

  /** The archives of a notice, unless a newer export or another project replaced them. */
  function keptOf(archives: readonly Archive[], operation: ProjectOperation) {
    if (!operation.isCurrent()) return []
    if (kept === archives) return archives
    toast.add({
      title: 'This export is no longer retained',
      description:
        'Only the latest export is kept in this open project session. Export again to create a new update.',
      color: 'info'
    })
    return []
  }

  async function share(archives: readonly Archive[], operation: ProjectOperation) {
    const current = keptOf(archives, operation)
    if (!current.length) return
    try {
      await navigator.share({
        title: current[0]!.filename,
        files: current.map(
          archive =>
            new File([archive.bytes.slice().buffer], archive.filename, {
              type: 'application/octet-stream'
            })
        )
      })
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError') && operation.isCurrent())
        toast.add({ title: 'Sharing failed', description: String(error), color: 'error' })
    }
  }

  function actionsOf(archives: readonly Archive[], operation: ProjectOperation): NoticeAction[] {
    const action = (label: string, run: () => unknown): NoticeAction => ({
      label,
      onClick(event) {
        event?.preventDefault()
        return run()
      }
    })
    const actions = [action('Download again', () => download(keptOf(archives, operation)))]
    // Browsers may block every download after the first one a page starts on its own; one click per
    // archive always works.
    if (archives.length > 1 && operation.project.origin !== 'native')
      for (const archive of archives)
        actions.push(
          action(`Download ${archive.filename}`, () =>
            download(keptOf(archives, operation).filter(kept => kept === archive))
          )
        )
    // Opening it in Minecraft is what's next, so this leads.
    if (canShare(archives))
      actions.unshift(action('Share / open with…', () => share(archives, operation)))
    return actions
  }

  function deliver(
    operation: ProjectOperation,
    archives: readonly Archive[],
    { results, format = results[0]?.format, world }: Delivery
  ) {
    download(archives)
    kept = archives
    removeNotice()
    noticeId = toast.remove
      ? `export-result:${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}:${Math.random()}`}`
      : null
    const versions = [...new Set(results.flatMap(result => result.version?.join('.') ?? []))]
    const version = versions.length
      ? `Version${versions.length > 1 ? 's' : ''} ${versions.join(' and ')}, `
      : ''
    const size = formatBytes(archives.reduce((total, archive) => total + archive.bytes.length, 0))
    const note = world
      ? format === 'mcworld'
        ? 'Import as a new test world; existing player worlds are not updated.'
        : 'Install the newer template and create a new test world; existing worlds are not updated.'
      : `Open ${archives.length > 1 ? 'each file' : 'the file'} to import it into Minecraft.`
    toast.add({
      id: noticeId ?? undefined,
      duration: 0,
      progress: false,
      title:
        archives.length === 1
          ? `Exported ${archives[0]!.filename}`
          : results.length > 1
            ? `Exported ${archives.length} archives`
            : `Exported ${archives.length} .${format} files`,
      description: `${version}${size}. ${note}`,
      color: 'success',
      actions: actionsOf(archives, operation)
    })
    warn(results)
  }

  function warn(results: readonly ExportedProject[]) {
    const reused = results.find(result => result.versionReused)?.version
    if (reused)
      toast.add({
        title: `Raise the version before you publish`,
        description: `The packs differ from the last ${reused.join('.')} export, and Minecraft doesn’t update an installed pack to the version it already has. Raise it in the manifests or with “salp version patch”.`,
        color: 'warning'
      })
    const warnings = results.flatMap(result => result.report.warnings)
    if (warnings.length)
      toast.add({
        title: 'Large files in this export',
        description: [...new Set(warnings)].join(' '),
        color: 'warning'
      })
  }

  return { deliver, forget }
}

/** What an export is saved as. A profile can name its archives, and the service does that. */
export function archivesOf({ results, world }: Delivery, named: boolean): Archive[] {
  return uniqueFilenames(
    results.flatMap(result =>
      result.archives.map(({ name, bytes }) => ({
        filename:
          world && !named
            ? archiveDownloadName(world.name, result.label, result.version, result.format)
            : name,
        bytes
      }))
    )
  )
}

function download(archives: readonly Archive[]) {
  for (const { filename, bytes } of archives) downloadBytes(filename, bytes)
}

function canShare(archives: readonly Archive[]): boolean {
  const { navigator } = globalThis
  if (typeof navigator?.share !== 'function') return false
  const files = archives.map(
    ({ filename }) => new File([], filename, { type: 'application/octet-stream' })
  )
  return !!navigator.canShare?.({ files })
}

/** `archives` with a number before the extension of any filename already taken. */
function uniqueFilenames(archives: readonly Archive[]): Archive[] {
  const taken = new Set<string>()
  return archives.map(archive => {
    let filename = archive.filename
    const dot = filename.lastIndexOf('.')
    const [stem, extension] =
      dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, '']
    for (let index = 2; taken.has(filename); index++) filename = `${stem}-${index}${extension}`
    taken.add(filename)
    return filename === archive.filename ? archive : { ...archive, filename }
  })
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
