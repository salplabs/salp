import { attachmentName } from '../../app/workbench/agent/attachmentPaths'
import { referencedThread } from '../../app/workbench/agent/references'
import type { AgentSnapshot } from './contracts'

/** How the composer names a file or thread the user attached. */
export function referenceLabel(threads: AgentSnapshot['threads'], reference: string) {
  const id = referencedThread(reference)
  if (id) {
    const title = threads.find(thread => thread.id === id)?.title ?? 'Deleted thread'
    return { icon: 'message-square', short: title, full: `Thread · ${title}` }
  }
  const name = attachmentName(reference)
  return {
    icon: 'at-sign',
    short: name ?? reference.split('/').pop()!,
    full: name ?? reference
  }
}
