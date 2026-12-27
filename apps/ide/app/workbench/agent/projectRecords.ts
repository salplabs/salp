/**
 * An IndexedDB database with one object store whose records belong to a project, keyed by a path of
 * parts such as project, thread and message.
 */

// The separator cannot occur in project keys or ids, so a prefix range selects exactly one project or thread.
const SEP = '\u0000'

/** The key prefix shared by every record below `parts`. */
export const recordPrefix = (...parts: string[]) => parts.map(part => part + SEP).join('')

export function createProjectRecords(database: string, storeName: string) {
  function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(database, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(storeName)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
    })
  }

  return {
    /** Tests and locked-down browsers have no IndexedDB. */
    available: () => typeof indexedDB !== 'undefined',

    /** Run one transaction; settles once it has committed or failed. */
    async transact(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void): Promise<void> {
      const db = await open()
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(storeName, mode)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
          run(tx.objectStore(storeName))
        })
      } finally {
        db.close()
      }
    },

    /** Visit every record under a key prefix; `visit` may delete through the cursor. */
    scan(
      store: IDBObjectStore,
      prefix: string,
      visit: (cursor: IDBCursorWithValue) => void,
      done?: () => void
    ) {
      const request = store.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`))
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return done?.()
        visit(cursor)
        cursor.continue()
      }
    }
  }
}
