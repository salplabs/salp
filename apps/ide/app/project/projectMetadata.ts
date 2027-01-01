import { SerialQueue } from '@salplabs/task-queue'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import { isNotFound } from '~/files/notFound'
import { ensureProjectParentDirectories } from '~/files/projectAssetWriter'
import { projectFormatter } from '~/files/projectFormatting'
import type { ProjectOperation } from './projectOperation'

export type ProjectMetadataIo = { read(): Promise<string>; write(source: string): Promise<void> }

/** Report a failed write even if the project closed before it finished. */
export function projectMetadataIo(
  operation: ProjectOperation,
  file: string,
  label: string,
  refreshGitStatus?: () => Promise<unknown>
): ProjectMetadataIo {
  return {
    read: () => operation.fs.readText(file),
    write: source =>
      operation
        .runWrite(() =>
          operation.controller.write(file, async () => {
            await ensureProjectParentDirectories(operation.fs, file)
            await operation.fs.writeText(file, await projectFormatter(operation.fs)(file, source))
            if (operation.isCurrent()) await refreshGitStatus?.()
          })
        )
        .catch(error => {
          if (!operation.isCurrent() && !isOperationRetired(error))
            console.error(`[salp] Retired ${label} write failed`, error)
          throw error
        })
  }
}

type VersionedJsonFormat<T> = {
  /** How errors name the file, such as `Saved tab group file`. */
  label: string
  /** The property holding the entries beside `version: 1`. */
  key: string
  /** The file's entries; throws to keep a file it cannot accept as it is. */
  decode(entries: readonly unknown[]): T[]
}

/**
 * A `{ "version": 1, "<key>": [...] }` file: a missing file has no entries,
 * one it cannot read is preserved, and writes run one at a time in call order.
 */
export function createVersionedJsonFile<T>(io: ProjectMetadataIo, format: VersionedJsonFormat<T>) {
  const writes = new SerialQueue({ defer: true })
  async function read(): Promise<T[]> {
    let source: string
    try {
      source = await io.read()
    } catch (cause) {
      if (isNotFound(cause)) return []
      throw cause
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(source)
    } catch {
      throw new Error(`${format.label} is not valid JSON. Its contents were preserved.`)
    }
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      !('version' in decoded) ||
      decoded.version !== 1 ||
      !Array.isArray((decoded as Record<string, unknown>)[format.key])
    )
      throw new Error(`${format.label} uses an unsupported format. Its contents were preserved.`)
    return format.decode((decoded as Record<string, unknown[]>)[format.key]!)
  }
  const serialize = (entries: readonly T[]) =>
    `${JSON.stringify({ version: 1, [format.key]: entries }, null, 2)}\n`
  return {
    read,
    /** Change the entries as they are on disk; `write: false` leaves the file untouched. */
    update<R>(mutate: (entries: T[]) => { entries: T[]; result: R; write?: boolean }): Promise<R> {
      return writes.enqueue(async () => {
        const changed = mutate(await read())
        if (changed.write !== false) await io.write(serialize(changed.entries))
        return changed.result
      })
    },
    /** Replace every entry. */
    replace(entries: readonly T[]): Promise<void> {
      return writes.enqueue(() => io.write(serialize(entries)))
    }
  }
}
