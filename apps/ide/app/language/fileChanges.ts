import type { LanguageServerConnection, OpenedProject } from '@salplabs/ide-runtime/browser'
import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import type { GenerationGate } from '@salplabs/task-queue'
import type { IdeLanguageClient } from '~/workbench/lsp/ideLanguageClient'
import type { LanguageIndex } from './languageIndex'

export type ReadyConnection = { connection: LanguageServerConnection; client: IdeLanguageClient }
type FileChange = { path: string; source: DraftSource | null; revision?: number }

/** Tells the language server about files that the app wrote. */
export function createFileChanges(options: {
  projectNow(): OpenedProject | null
  connections: GenerationGate
  readyNow(): ReadyConnection | null
  index: LanguageIndex
}) {
  const { projectNow, connections, readyNow, index } = options

  /** Whether the server has to be told about a change that it does not follow already. */
  function needsText({ connection, client }: ReadyConnection, change: FileChange): boolean {
    const uri = connection.toFileUri(change.path)
    if (change.source !== null && change.revision === undefined) return !client.follows(uri)
    client.stored(uri)
    return true
  }

  /** Capture both project identity and connection generation before caller IO. */
  return function captureWorkspaceFileChanges() {
    const project = projectNow()
    const { generation } = connections
    const ready = readyNow()
    const isCurrent = () => projectNow() === project && connections.isCurrent(generation)
    /** Sends a change, and then raises the revision of the index, if `target` is still connected. */
    async function send(target: ReadyConnection | null, apply: () => Promise<unknown> | undefined) {
      try {
        await apply()
      } catch (error) {
        if (isCurrent() && readyNow() === target) throw error
      }
      if (isCurrent() && readyNow() === target) index.changed()
    }
    const notify = async (path: string, source: DraftSource | null, revision?: number) => {
      if (!isCurrent()) return
      // An operation admitted during handshake may publish into that same
      // generation once it becomes ready, but never into a reconnect.
      const target = ready ?? readyNow()
      await send(target, () => {
        if (target && needsText(target, { path, source, revision }))
          return target.connection.applyWorkspaceFileChange({
            path,
            source: source?.toString() ?? null,
            revision
          })
      })
    }
    return Object.assign(notify, {
      async batch(changes: readonly (FileChange & { source: string | null })[]) {
        if (!isCurrent()) return
        const target = ready ?? readyNow()
        if (!target) return
        for (let offset = 0; offset < changes.length; offset += 128) {
          if (!isCurrent()) return
          const chunk = changes
            .slice(offset, offset + 128)
            .filter(change => needsText(target, change))
          await send(target, () =>
            chunk.length ? target.connection.applyWorkspaceFileChanges(chunk) : undefined
          )
        }
      }
    })
  }
}
