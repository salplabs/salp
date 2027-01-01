import { FileChangedError, sameAuthoredBytes } from '@salplabs/ide-core/workspace'
import type { ProjectFileHost, ProjectFileOpenOptions } from '@salplabs/ide-extension-api'
import { captureProjectOperation } from '~/utils/projectOperation'
import { unsavedDocumentPaths } from '~/utils/projectFiles'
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
    icon: ProjectFileHost['icon']
    remove(path: string, isCurrent: () => boolean): Promise<void>
    open(path: string, options: ProjectFileOpenOptions): Promise<void>
  }
): ProjectFileHost {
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
      const { createFilePlan } = await import('~/utils/filePlan')
      const capture = createFilePlan(owner, options.documents, options)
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
          throw new FileChangedError(write.path)
      }
      await capture.apply(writes)
      owner.assertCurrent()
      options.imported?.(writes.map(write => write.path))
    },
    async editText(path, change, signal) {
      path = normalize(path)
      const owner = operation(signal)
      assertSaved([path])
      const { createFilePlan } = await import('~/utils/filePlan')
      const plan = createFilePlan(owner, options.documents, options)
      const current = await plan.readText(path)
      assertSaved([path])
      const text = change(current)
      if (text === null || text === current) return false
      await plan.apply([{ path, bytes: new TextEncoder().encode(text), text }])
      owner.assertCurrent()
      options.imported?.([path])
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
