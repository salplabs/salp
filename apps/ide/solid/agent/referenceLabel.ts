import { attachmentName } from '../../app/workbench/agent/attachmentPaths'
import { referencedThread } from '../../app/workbench/agent/references'

/** How the composer names a file or thread the user attached. */
export function referenceLabel(titleOf: (id: string) => string | undefined, reference: string) {
  const id = referencedThread(reference)
  if (id) {
    const title = titleOf(id) ?? 'Deleted thread'
    return { icon: 'message-square', short: title, full: `Thread · ${title}` }
  }
  const name = attachmentName(reference)
  return {
    icon: 'at-sign',
    short: name ?? reference.split('/').pop()!,
    full: name ?? reference
  }
}
