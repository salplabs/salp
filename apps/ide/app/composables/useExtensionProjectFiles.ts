import { AuthoredPlanConflict, sameAuthoredBytes } from '@salpland/ide-core/workspace'
import type { ProjectFileHost, ProjectFileOpenOptions } from '@salpland/ide-extension-api'
import { captureProjectOperation } from '~/utils/projectOperation'
import { createAuthoredPlanCapture, unsavedDocumentPaths } from '~/utils/authoredPlanCapture'
import { applyAuthoredFeaturePlan } from '~/utils/authoredFeaturePlan'
import type { VanillaImportOptions } from './useVanillaImport'

const normalize = (path: string) => {
  const normalized = path.replaceAll('\\', '/').replace(/^\.?\//, '')
  if (!normalized || normalized.split('/').some(part => part === '..' || part === ''))
    throw new Error(`Not a project path: ${path}`)
  return normalized
}

/** Project file access for UI extensions, through the same publication as feature creation. */
export function useExtensionProjectFiles(
  options: Omit<VanillaImportOptions, 'packRoots' | 'toast' | 'source'> & {
    icon: NonNullable<ProjectFileHost['icon']>
    remove(path: string, isCurrent: () => boolean): Promise<void>
    open(path: string, options: ProjectFileOpenOptions): Promise<void>
  }
): ProjectFileHost & Required<Pick<ProjectFileHost, 'editText'>> {
  const operation = (signal: AbortSignal) => {
    const owner = captureProjectOperation(
      options.currentProject,
      options.documents,
      () => !signal.aborted
    )
    if (!owner) throw new Error('Open a project first')
    return owner
  }
  /** A write replaces the editor's text, so unsaved edits would be lost. */
  const assertSaved = (paths: string[]) => {
    const unsaved = unsavedDocumentPaths(options.documents, paths)
    if (unsaved.length) throw new Error(`Save or revert ${unsaved.join(', ')} first.`)
  }
  const publish = async (
    owner: NonNullable<ReturnType<typeof captureProjectOperation>>,
    capture: ReturnType<typeof createAuthoredPlanCapture>,
    writes: Array<{ path: string; bytes: Uint8Array; text?: string }>
  ) => {
    await applyAuthoredFeaturePlan({
      ...options,
      operation: owner,
      capture,
      writes,
      notify: options.captureFileChangeNotifications()
    })
    owner.assertCurrent()
    options.imported?.(writes.map(write => write.path))
  }
  return {
    icon: (path, fileType) => options.icon(normalize(path), fileType),
    async read(path, signal) {
      path = normalize(path)
      const owner = operation(signal)
      const bytes = await owner.run(async () =>
        (await owner.fs.exists(path)) ? new Uint8Array(await owner.fs.readBytes(path)) : null
      )
      owner.assertCurrent()
      return bytes
    },
    async write(files, signal) {
      if (!files.length) return
      const owner = operation(signal)
      const capture = createAuthoredPlanCapture(owner, options.documents)
      const encoder = new TextEncoder()
      const writes = files.map(file => {
        const path = normalize(file.path)
        return typeof file.content === 'string'
          ? { path, bytes: encoder.encode(file.content), text: file.content }
          : { path, bytes: file.content }
      })
      if (new Set(writes.map(write => write.path)).size !== writes.length)
        throw new Error('Each file can be written once per call')
      assertSaved(writes.map(write => write.path))
      for (const [index, write] of writes.entries()) {
        const { disk } = await capture.capture(write.path)
        const expected = files[index]!.expected
        if (expected !== undefined && !sameAuthoredBytes(expected, disk))
          throw new AuthoredPlanConflict(write.path)
      }
      // Edits typed while the capture read the disk are unsaved now; later
      // ones change the captured revision, which publishing reports.
      assertSaved(writes.map(write => write.path))
      await publish(owner, capture, writes)
    },
    async editText(path, change, signal) {
      path = normalize(path)
      const owner = operation(signal)
      assertSaved([path])
      // The plan writes over exactly the input captured here, or reports a
      // conflict, so an edit saved in between is never lost.
      const capture = createAuthoredPlanCapture(owner, options.documents)
      const { disk, document } = await capture.capture(path)
      // Edits typed while the capture read the disk are unsaved now.
      assertSaved([path])
      let current: string | null = null
      if (document) {
        // An open, saved document holds the file's text as editors read it.
        current = document.source
      } else if (disk) {
        try {
          // Editors drop a byte-order mark on read and save; so does this.
          current = new TextDecoder('utf-8', { fatal: true }).decode(disk)
        } catch {
          throw new Error(`${path} is not UTF-8 text.`)
        }
      }
      const text = change(current)
      if (text === null || text === current) return false
      await publish(owner, capture, [{ path, bytes: new TextEncoder().encode(text), text }])
      return true
    },
    async remove(path, signal) {
      path = normalize(path)
      const owner = operation(signal)
      await options.remove(path, () => owner.isCurrent())
      options.imported?.([])
    },
    async open(path, openOptions, signal) {
      path = normalize(path)
      operation(signal)
      await options.open(path, openOptions)
    }
  }
}
