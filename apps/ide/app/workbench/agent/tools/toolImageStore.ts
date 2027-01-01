import { readToolImages, type ToolResultImage } from '@salplabs/agent-host/toolResults'
import { STORAGE_AREAS } from '@salplabs/ide-runtime/protocol'
import { createProjectRecords, recordPrefix } from '../threads/projectRecords'

/**
 * Images agent tools showed the model, kept beside the thread so a reopened conversation still
 * shows what the agent looked at. Threads are rewritten as they change, so images live apart.
 */
export type ToolImageStore = {
  save(
    projectKey: string,
    threadId: string,
    messageId: string,
    images: readonly ToolResultImage[]
  ): Promise<void>
  /** Images by message id for one thread. */
  load(projectKey: string, threadId: string): Promise<Map<string, ToolResultImage[]>>
  /** Forget the images of a project's threads that no longer exist. */
  prune(projectKey: string, threadIds: ReadonlySet<string>): Promise<void>
}

type StoredImages = { threadId: string; messageId: string; images: ToolResultImage[] }

const records = createProjectRecords(STORAGE_AREAS.agentImages.path, 'images')

/** Without IndexedDB (tests, locked-down browsers) images stay live-only. */
export function createBrowserToolImageStore(): ToolImageStore {
  return {
    async save(projectKey, threadId, messageId, images) {
      if (!records.available() || !images.length) return
      const record: StoredImages = {
        threadId,
        messageId,
        images: images.map(image => ({ ...image }))
      }
      await records.transact('readwrite', store =>
        store.put(record, recordPrefix(projectKey, threadId) + messageId)
      )
    },
    async load(projectKey, threadId) {
      const found = new Map<string, ToolResultImage[]>()
      if (!records.available()) return found
      await records.transact('readonly', store =>
        records.scan(store, recordPrefix(projectKey, threadId), cursor => {
          const record = cursor.value as Partial<StoredImages>
          // Stored data is re-validated like any other image entering the transcript.
          const images = Array.isArray(record.images)
            ? readToolImages(record.images.map(image => ({ ...image, type: 'image' })))
            : []
          if (typeof record.messageId === 'string' && images.length)
            found.set(record.messageId, images)
        })
      )
      return found
    },
    async prune(projectKey, threadIds) {
      if (!records.available()) return
      await records.transact('readwrite', store =>
        records.scan(store, recordPrefix(projectKey), cursor => {
          const threadId = (cursor.value as Partial<StoredImages>).threadId
          if (typeof threadId !== 'string' || !threadIds.has(threadId)) cursor.delete()
        })
      )
    }
  }
}

/** Deterministic in-memory store for tests and embedded hosts. */
export function createMemoryToolImageStore(): ToolImageStore & {
  records: Map<string, StoredImages>
} {
  const records = new Map<string, StoredImages>()
  return {
    records,
    async save(projectKey, threadId, messageId, images) {
      if (images.length)
        records.set(recordPrefix(projectKey, threadId) + messageId, {
          threadId,
          messageId,
          images: images.map(image => ({ ...image }))
        })
    },
    async load(projectKey, threadId) {
      const start = recordPrefix(projectKey, threadId)
      return new Map(
        [...records]
          .filter(([key]) => key.startsWith(start))
          .map(([, record]) => [record.messageId, record.images.map(image => ({ ...image }))])
      )
    },
    async prune(projectKey, threadIds) {
      const start = recordPrefix(projectKey)
      for (const [key, record] of records)
        if (key.startsWith(start) && !threadIds.has(record.threadId)) records.delete(key)
    }
  }
}
