import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { clearBedrockFileTypeCache } from './bedrockFileTypes'
import type { IdeDocuments } from '~/composables/useIdeDocuments'

/** The page admits a project only after its preceding authored documents retire. */
export function createProjectDocumentLifetime(
  documents: Pick<IdeDocuments, 'controller' | 'dispose'>
) {
  let tail: Promise<void> = Promise.resolve()

  function dispose(next?: OpenedProject | null): Promise<void> {
    const pending = tail
      .then(() => documents.dispose(next ?? undefined))
      .finally(clearBedrockFileTypeCache)
    // A failed close rejects its activation, while the next attempt can retry.
    tail = pending.catch(() => undefined)
    return pending
  }

  async function beforeReleaseCurrent(
    current: OpenedProject | null,
    next: OpenedProject | null
  ): Promise<void> {
    await tail
    const controller = documents.controller
    if (current && !controller.authoredProject) controller.bindAuthoredProject(current)
    // Build-mode reopen retains the authored filesystem and document history.
    // Retain the owner across a null selection while that session is replaced.
    if (controller.authoredProject && (!next || !controller.ownsAuthoredProject(next)))
      await dispose(next)
    if (next && !documents.controller.bindAuthoredProject(next))
      throw new Error('Workspace belongs to another authored project')
  }

  return { beforeReleaseCurrent, dispose }
}
