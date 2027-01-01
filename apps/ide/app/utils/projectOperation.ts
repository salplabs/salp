import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { OperationRetiredError, type OperationRetirement } from '@salplabs/ide-core/workspace'
import type {
  OpenedProject,
  ProjectFileSystem,
  ProjectSession
} from '@salplabs/ide-runtime/protocol'
import { SerialQueue } from '@salplabs/task-queue'
import type { Accessor } from '@solidjs/signals'
import type { IdeDocuments } from '~/composables/useIdeDocuments'

/** The open project, for rendering and for commands. */
export type ProjectSelection = {
  /** A signal. It follows a switch only after Solid has settled, so commands don't use it. */
  project: Accessor<OpenedProject | null>
  /** The project that is open right now. Reading it tracks nothing. */
  projectNow(): OpenedProject | null
  /**
   * Calls `listener` before the change returns to its caller. A new name and a new build mode also
   * replace the project object.
   */
  subscribeProjectChange(
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ): () => void
}

/** The project was closed, reopened or replaced while an operation was using it. */
export class StaleProjectOperation extends OperationRetiredError {
  constructor(retirement: OperationRetirement = 'superseded') {
    super(retirement, 'Project operation is stale.')
    this.name = 'StaleProjectOperation'
  }
}

const sessionTurns = new WeakMap<ProjectSession, SerialQueue>()

/**
 * The turns of a session. It gets one change after the other, because an edit and a save or move of
 * the same file would otherwise replace each other. Read the text to send when the turn starts.
 */
export function turnsOf(session: ProjectSession): SerialQueue {
  let turns = sessionTurns.get(session)
  if (!turns) sessionTurns.set(session, (turns = new SerialQueue({ defer: true })))
  return turns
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
  // Stays true while the project is reopened for another build mode.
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
  // Operations with several steps, such as creating a world, check before each file access.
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

/**
 * The time from opening a project until it is closed or replaced. Its documents, connections, builds
 * and operations end with it.
 */
export function createProjectLifetime(
  workspace: Omit<ProjectSelection, 'project'>,
  documents: Parameters<typeof captureProjectOperation>[1] &
    Pick<IdeDocuments, 'subscribeActivation'>
) {
  return {
    /**
     * Starts an operation, or returns null without an open project. After an `await`, the operation
     * tells whether the project is still open and `ownsRequest` still holds.
     */
    capture: (ownsRequest?: () => boolean) =>
      captureProjectOperation(workspace.projectNow, documents, ownsRequest),
    /** Calls `listener` when the project object changes and when its documents are released. */
    onEnd(listener: () => void): () => void {
      const stopProject = workspace.subscribeProjectChange(listener)
      const stopDocuments = documents.subscribeActivation(listener)
      return () => {
        stopProject()
        stopDocuments()
      }
    }
  }
}

export type ProjectLifetime = ReturnType<typeof createProjectLifetime>
export type ProjectOperation = NonNullable<ReturnType<typeof captureProjectOperation>>
export type CaptureFileChangeNotifications = (
  operation: ProjectOperation
) => FileChangeNotifications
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
