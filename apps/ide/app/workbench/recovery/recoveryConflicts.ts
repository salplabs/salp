import { createMemo } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { onDisk } from '~/files/notFound'
import type {
  AnyEditorResource,
  BinaryResource,
  DocumentResource
} from '~/workbench/resources/editorResources'
import type { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { isBinary, isDocument, isDraftPath } from './recoveryCapture'

type ProjectDisk = Pick<OpenedProject['fs'], 'readText' | 'readBytes'>

const isInConflictNow = (
  resource: AnyEditorResource
): resource is DocumentResource | BinaryResource<unknown> =>
  isDocument(resource)
    ? resource.snapshot().sourceConflict
    : isBinary(resource) && resource.snapshot().conflict

const changedMeanwhile = () =>
  new Error('The working copy changed while resolving the conflict. Try again.')

/** Project files that changed on disk while an editor has unsaved changes. */
export function createRecoveryConflicts(resources: EditorResourceRegistry) {
  const choices = createMemo(() =>
    resources.read().flatMap(resource => {
      let external: unknown
      if (isDocument(resource) && resource.sourceConflict.value)
        external = resource.externalSourceText.value
      else if (isBinary(resource) && resource.conflict.value)
        external = resource.externalBytes.value
      else return []
      return (resource.sourcePaths ?? [])
        .filter(isDraftPath)
        .map(path => ({ path, canUseDisk: external !== null }))
    })
  )
  const paths = createMemo(() => [...new Set(choices().map(({ path }) => path))])

  /** Shows a conflict the file as it is now. Null if the editor changed or closed meanwhile. */
  async function readAgain(
    resource: DocumentResource | BinaryResource<unknown>,
    path: string,
    disk: ProjectDisk,
    isCurrent: () => boolean
  ): Promise<{ revision: number; exists: boolean } | null> {
    const { revision } = resource.snapshot()
    if (isDocument(resource)) {
      const source = (await onDisk(() => disk.readText(path))) ?? null
      if (!isCurrent() || !resource.observeExternalSource(source, revision)) return null
      return { revision, exists: source !== null }
    }
    const bytes = (await onDisk(async () => new Uint8Array(await disk.readBytes(path)))) ?? null
    if (!isCurrent() || !resource.observeExternalBytes(bytes, revision)) return null
    return { revision, exists: bytes !== null }
  }

  return {
    choices,
    paths,
    async refresh(disk: ProjectDisk, isCurrent: () => boolean): Promise<void> {
      for (const resource of resources.list().filter(isInConflictNow))
        for (const path of (resource.sourcePaths ?? []).filter(isDraftPath))
          if (isInConflictNow(resource)) await readAgain(resource, path, disk, isCurrent)
    },
    async resolve(
      path: string,
      useDisk: boolean,
      disk: ProjectDisk,
      isCurrent: () => boolean
    ): Promise<void> {
      for (const resource of resources.forPath(path).filter(isInConflictNow)) {
        const file = await readAgain(resource, path, disk, isCurrent)
        if (!file) throw changedMeanwhile()
        if (useDisk && !file.exists)
          throw new Error(
            'The project file is unavailable. Keep the editor changes to recreate it, or restore the file before trying again.'
          )
        if (!(await resource.resolveConflict(useDisk, file.revision))) throw changedMeanwhile()
      }
    }
  }
}
