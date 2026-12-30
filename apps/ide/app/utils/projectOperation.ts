import type { DraftSource } from '@salpland/ide-runtime/protocol'
import { OperationRetiredError, type OperationRetirement } from '@salpland/ide-core/workspace'
import type { OpenedProject, ProjectFileSystem } from '@salpland/ide-runtime/protocol'
import type { IdeDocuments } from '~/composables/useIdeDocuments'

/** One admitted operation may use only the project activation that admitted it. */
export class StaleProjectOperation extends OperationRetiredError {
  constructor(retirement: OperationRetirement = 'superseded') {
    super(retirement, 'Project operation is stale.')
    this.name = 'StaleProjectOperation'
  }
}

export function captureProjectOperation(
  project: () => OpenedProject | null,
  documents: Pick<IdeDocuments, 'controller' | 'getResource' | 'readResourceSource'>,
  ownsRequest: () => boolean = () => true
) {
  const opened = project()
  if (!opened) return null
  const controller = documents.controller
  if (controller.authoredProject && !controller.ownsAuthoredProject(opened)) return null
  const authoredRevision = controller.revision,
    authoredSources = controller.sources
  // Authored storage can be temporarily unbound during a build-mode/session
  // reopen. This is an identity query, not a retired asynchronous read.
  const isAuthoredCurrent = () => {
    const current = project()
    return (
      documents.controller === controller &&
      controller.revision === authoredRevision &&
      controller.sources === authoredSources &&
      authoredSources.active &&
      !!current &&
      controller.ownsAuthoredProject(current) &&
      ownsRequest()
    )
  }
  const operation = controller.captureOperation(
    () => project() === opened && documents.controller === controller && ownsRequest(),
    retirement => new StaleProjectOperation(retirement)
  )
  const { sources, isCurrent, assertCurrent, run, runWrite } = operation
  // Composite runtime operations (world creation, parent-directory creation) also
  // check between their individual filesystem effects, never just at publication.
  const fs: ProjectFileSystem = {
    list: path => run(() => opened.fs.list(path)),
    readText: path => run(() => opened.fs.readText(path)),
    readBytes: path => run(() => opened.fs.readBytes(path)),
    writeText: (path, text) => runWrite(() => opened.fs.writeText(path, text)),
    writeBytes: (path, bytes) => runWrite(() => opened.fs.writeBytes(path, bytes)),
    ...(opened.fs?.writeFiles
      ? {
          writeFiles: (files: readonly { path: string; bytes: Uint8Array }[]) =>
            runWrite(() => opened.fs.writeFiles!(files))
        }
      : {}),
    createFile: (path, text) => runWrite(() => opened.fs.createFile(path, text)),
    createDirectory: path => runWrite(() => opened.fs.createDirectory(path)),
    remove: path => runWrite(() => opened.fs.remove(path)),
    rename: (from, to) => runWrite(() => opened.fs.rename(from, to)),
    copy: (from, to) => runWrite(() => opened.fs.copy(from, to)),
    exists: path => run(() => opened.fs.exists(path))
  }
  async function readCanonicalText(path: string): Promise<string | undefined> {
    return run(() => documents.readResourceSource(path))
  }
  async function readText(path: string): Promise<string> {
    const canonical = await readCanonicalText(path)
    if (canonical !== undefined) return canonical
    const disk = await fs.readText(path)
    // A document may have been edited while the disk read was pending.
    return (await readCanonicalText(path)) ?? disk
  }
  return Object.assign(operation, {
    project: opened,
    controller,
    sources,
    fs,
    isCurrent,
    assertCurrent,
    run,
    readCanonicalText,
    readText,
    isAuthoredCurrent,
    assertAuthoredCurrent: () => {
      if (!isAuthoredCurrent()) throw new StaleProjectOperation()
    }
  })
}

export type ProjectOperation = NonNullable<ReturnType<typeof captureProjectOperation>>
export type CaptureFileChangeNotifications = () => FileChangeNotifications
export type FileChangeNotifications = {
  (
    path: string,
    source: DraftSource | null,
    options?: { emitAssetChange?: boolean; revision?: number; overlay?: boolean }
  ): Promise<void>
  batch?(
    changes: readonly { path: string; source: string | null; revision?: number }[],
    options?: { emitAssetChange?: boolean }
  ): Promise<void>
}
