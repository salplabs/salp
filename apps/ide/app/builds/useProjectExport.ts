import { createSignal, onCleanup, untrack } from '@solidjs/signals'
import { exportProject } from '@salplabs/ide-runtime/browser'
import { resolveWebProjectDirectoryHandle } from '@salplabs/ide-runtime/browser/hub'
import type { ExportFormat, ProjectSession } from '@salplabs/ide-runtime/protocol'
import type { PackArchiveFormat } from '~/shell/appActions/buildActions'
import type { ExportStatus } from '~/builds/useExportStatus'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import {
  developmentProfile,
  exportOf,
  findProfile,
  type ProfileSummary
} from '~/shared/buildProfiles'
import { taskProgress, type ProgressTask } from '~/shared/taskProgress'
import type { NotificationSink } from '~/utils/notifications'
import type { ProjectLifetime, ProjectOperation } from '~/utils/projectOperation'
import type { TemplateExportTarget } from '~/utils/templateExport'
import { archivesOf, createExportDelivery } from './exportDelivery'

/** One export from the menu or the Export window. */
type ExportChoice = {
  /** What to make; every export of `profile` when unset. */
  format?: ExportFormat
  /** Selected pack ids for `.mcaddon` and `.mcpack`. Omit to use the profile selection. */
  packs?: string[]
  /** The world of a `.mcworld` or `.mctemplate`. */
  world?: TemplateExportTarget
  /** A channel other than the profile's. */
  channel?: string
  /** Export what the live session builds, with its development profile (else `dev`). */
  development?: boolean
  /** The profile whose export settings apply; `release` when unset. */
  profile?: string
}

/** Exports the project from its saved files, or from what the live session builds. */
export function useProjectExport(options: {
  workspace: ReturnType<typeof useProjectWorkspace>
  lifetime: ProjectLifetime
  buildProfiles: ProjectConfig['buildProfiles']
  toast: NotificationSink
  /** Await pending storage effects without saving authored sources. */
  beforeExport: () => Promise<void>
  /** Changes only when saved project files change; draft edits do not advance it. */
  exportSourceRevision: () => number
  exportStatus: Pick<ExportStatus, 'start' | 'busy' | 'busyNow'>
}) {
  const {
    workspace,
    lifetime,
    buildProfiles,
    toast,
    beforeExport,
    exportSourceRevision,
    exportStatus
  } = options

  const [exportDialogOpen, setExportDialogOpen] = createSignal(false)
  const [exportError, setExportError] = createSignal<string | null>(null)
  const delivery = createExportDelivery(toast)
  let exportTask: ProgressTask | null = null
  let isActive = true
  const forgetExport = () => {
    delivery.forget()
    exportTask?.finish()
    exportTask = null
    setExportDialogOpen(false)
    setExportError(null)
  }
  onCleanup(workspace.subscribeProjectChange(forgetExport))
  onCleanup(() => {
    isActive = false
    forgetExport()
  })

  async function exportPackAction(format: PackArchiveFormat) {
    await exportProjectAs({ format })
  }

  async function exportTemplateAction(target: TemplateExportTarget) {
    await exportProjectAs({ format: 'mctemplate', world: target })
  }

  async function exportWorldAction(target: TemplateExportTarget) {
    await exportProjectAs({ format: 'mcworld', world: target })
  }

  /** Export what the live session builds, on its profile's channel. */
  async function developmentExportAction() {
    await exportProjectAs({ format: 'mcaddon', development: true })
  }

  /** Make every export `profile` lists, delivered together. */
  async function exportProfileAction(profile: string) {
    // Resolved as the menus show it: a profile config.json dropped is its built-in.
    const summary = findProfile(buildProfiles(), profile)
    if (!summary.exports.length) {
      toast.add({
        title: `${summary.name} has no exports`,
        description: 'Add one under Edit Profiles…, or choose Export As….',
        color: 'warning'
      })
      return
    }
    await exportProfile(summary)
  }

  /**
   * What Build delivers in a browser: `profile`'s exports, or an `.mcaddon`
   * when it lists none. Returns whether the download started.
   */
  async function exportBuildAction(profile: string): Promise<boolean> {
    if (exportStatus.busyNow()) {
      toast.add({
        title: 'Another export is still running',
        description: 'Build again when it finishes to download this build.',
        color: 'warning'
      })
      return false
    }
    return (await exportProfile(findProfile(buildProfiles(), profile))) === null
  }

  async function exportProfile(summary: ProfileSummary) {
    // The development profile the session builds with exports what it built,
    // unsaved edits included, as Development Export does.
    const live =
      summary.mode === 'debug' &&
      untrack(workspace.buildMode) === 'debug' &&
      untrack(workspace.buildProfile) === summary.name
    const development = live ? { development: true } : {}
    // One request builds once and makes every export the profile lists.
    return await exportProjectAs({ profile: summary.name, ...development })
  }

  function openExportDialog() {
    setExportError(null)
    setExportDialogOpen(true)
  }

  /** Export from the dialog; it stays open with the error when the export fails. */
  async function exportFromDialog(choice: ExportChoice) {
    setExportError(null)
    const failure = await exportProjectAs(choice)
    if (failure === null) setExportDialogOpen(false)
    else if (failure) setExportError(failure)
  }

  /**
   * Build, version and deliver an export. Returns `null` on success, the error
   * message on failure, or `undefined` when it didn't run.
   */
  async function exportProjectAs(choice: ExportChoice): Promise<string | null | undefined> {
    const operation = lifetime.capture(() => isActive)
    const running = operation && exportStatus.start()
    if (!running) return undefined
    const { session } = operation.project
    const task = taskProgress.start({
      label: exportLabel(choice),
      icon: 'package',
      detail: 'Waiting for saved project files'
    })
    exportTask = task
    try {
      await operation.run(beforeExport)
      running.takeProject(!!choice.development)
      const revision = exportSourceRevision()
      const assertRevision = () => {
        operation.assertCurrent()
        if (exportSourceRevision() !== revision) {
          throw new Error(
            'Saved project files changed during export. Export again to include the latest saved content.'
          )
        }
      }
      const source = await sourceOf(operation)
      assertRevision()
      task.update({ detail: 'Building saved files and packaging' })
      const results = await operation.run(() =>
        exportProject({ ...source, ...request(choice, session) })
      )
      const named = hasOwnFileName(choice)
      // Pending saves must settle before checking the saved revision for
      // download. A Development Export took unsaved edits from the session, so
      // a save landing meanwhile is already in it.
      if (!choice.development) {
        await operation.run(beforeExport)
        assertRevision()
      }
      const made = { results, format: choice.format, world: choice.world }
      const archives = archivesOf(made, named)
      task.update({
        detail: `Delivering ${archives.length === 1 ? archives[0]!.filename : `${archives.length} archives`}`
      })
      delivery.deliver(operation, archives, made)
      running.delivered()
      return null
    } catch (error) {
      if (!operation.isCurrent()) return undefined
      task.fail(error)
      const message = error instanceof Error ? error.message : String(error)
      toast.add({ title: 'Export failed', description: message, color: 'error' })
      return message
    } finally {
      running.end()
      task.finish()
      if (exportTask === task) exportTask = null
    }
  }

  /** The folder to export from. */
  async function sourceOf(operation: ProjectOperation) {
    const { project } = operation
    if (project.origin === 'native') return { rootPath: project.locationKey }
    const directoryHandle = await operation.run(() => resolveWebProjectDirectoryHandle(project))
    return { directoryHandle: directoryHandle ?? undefined }
  }

  /** What to ask the service for. */
  function request(
    { development, profile, format, packs, world, channel }: ExportChoice,
    session: ProjectSession | undefined
  ) {
    // Without the session, the export would quietly leave out unsaved edits.
    if (development && !session)
      throw new Error(
        'Development Export needs the project’s build session. Open the project again, then export.'
      )
    return {
      // The profile the session builds with, so its built packs are reused.
      ...(development
        ? {
            session,
            profile: developmentProfile(
              untrack(workspace.buildMode),
              untrack(workspace.buildProfile)
            )
          }
        : {}),
      ...(profile ? { profile } : {}),
      ...(format ? { format } : {}),
      ...(packs ? { packs } : {}),
      ...(world ? { worldPath: world.path } : {}),
      ...(channel ? { channel } : {})
    }
  }

  /** Whether the profile of an export names its archives with `fileName`. */
  function hasOwnFileName({ profile, development, format }: ExportChoice): boolean {
    const used =
      profile ??
      (!development
        ? 'release'
        : untrack(workspace.buildMode) === 'debug'
          ? untrack(workspace.buildProfile)
          : 'dev')
    return !!exportOf(findProfile(untrack(buildProfiles), used), format)?.fileName
  }

  return {
    exportBusy: exportStatus.busy,
    exportPackAction,
    exportTemplateAction,
    exportWorldAction,
    developmentExportAction,
    exportProfileAction,
    exportBuildAction,
    openExportDialog,
    exportFromDialog,
    exportDialogOpen,
    setExportDialogOpen,
    exportError
  }
}

function exportLabel({ format, profile, world, development }: ExportChoice): string {
  if (!format) return `Export ${profile ?? 'release'}`
  if (world) return `Export ${world.name}.${format}`
  return development ? 'Development export' : `Export .${format}`
}
