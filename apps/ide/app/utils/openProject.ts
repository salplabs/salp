import { createSignal, runWithOwner } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import { clearBedrockFileTypeCache } from './bedrockFileTypes'
import type { OpenedFileStore } from './openedFiles'
import type { ProjectSelection } from './projectOperation'

/** Runs one step after the other, also if one fails. */
async function runAll(message: string, steps: ReadonlyArray<() => void | Promise<void>>) {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, message)
}

/**
 * Opens, switches and closes the project of a window. The open project is `documents.controller`.
 * The next one takes its place once the documents and the session of the previous one are closed.
 */
export function createOpenProject(
  documents: Pick<
    IdeDocuments,
    'controller' | 'startProject' | 'endProject' | 'dispose' | 'subscribeActivation'
  >,
  openedFiles?: Pick<OpenedFileStore, 'clear'>
) {
  const projectNow = (): OpenedProject | null => {
    const { project, signal } = documents.controller
    return signal.aborted ? null : project
  }
  // The object stays the same when the project gets another name.
  const [project, setProject] = createSignal(projectNow(), { equals: false })
  const publish = () => runWithOwner(null, () => setProject(projectNow))

  const subscribeProjectChange: ProjectSelection['subscribeProjectChange'] = listener => {
    let current = projectNow()
    return documents.subscribeActivation(() => {
      const previous = current
      current = projectNow()
      if (current !== previous) listener(previous, current)
    })
  }
  subscribeProjectChange(publish)

  let confirmReplace: ((next: OpenedProject) => Promise<boolean>) | undefined
  let latestRequest = 0
  let closing: Promise<void> | null = null

  function closeCurrent(next?: OpenedProject): Promise<void> {
    const current = projectNow()
    const previous = closing
    const pending = runAll('Could not close project', [
      // Before the first wait.
      documents.endProject,
      () => previous ?? undefined,
      documents.dispose,
      clearBedrockFileTypeCache,
      () => (next ? openedFiles?.clear() : undefined),
      () => current?.session.dispose()
    ])
    closing = pending
    const done = () => {
      if (closing === pending) closing = null
    }
    void pending.then(done, done)
    return pending
  }

  return {
    project,
    projectNow,
    subscribeProjectChange,
    /**
     * Call this before the project is prepared, and the result with the project. Only the latest
     * request opens its project. The others release theirs and return false.
     */
    begin() {
      const request = ++latestRequest
      const isLatest = () => request === latestRequest
      return async (next: OpenedProject): Promise<boolean> => {
        let canOpen = isLatest()
        try {
          if (canOpen && confirmReplace) canOpen = (await confirmReplace(next)) && isLatest()
        } catch (error) {
          try {
            await next.session.dispose()
          } catch (releaseError) {
            throw new AggregateError([error, releaseError], 'Could not open or release project')
          }
          throw error
        }
        if (canOpen) {
          try {
            await closeCurrent(next)
          } catch (error) {
            // The previous project is closed all the same, so this is no reason to open neither.
            console.error(error)
          }
        }
        if (!canOpen || !isLatest()) {
          await next.session.dispose()
          return false
        }
        documents.startProject(next)
        return true
      }
    },
    close(): Promise<void> {
      latestRequest++
      return closeCurrent()
    },
    /** Its documents, session and running work stay. */
    rename(name: string): void {
      const current = projectNow()
      if (!current) return
      current.name = name
      publish()
    },
    /**
     * Sets what decides whether `next` may replace the open project, which was usable while `next`
     * loaded. Without it, every project may.
     */
    onReplace(handler: NonNullable<typeof confirmReplace>): void {
      confirmReplace = handler
    }
  }
}

export type OpenProject = ReturnType<typeof createOpenProject>
