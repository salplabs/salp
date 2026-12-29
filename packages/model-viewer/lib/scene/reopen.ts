/** How long to wait before each further attempt. A graphics driver takes seconds to restart. */
const WAITS_MS = [500, 1000, 2000, 4000]

/** Opens a view again after its GPU went away. Null once `stopped`, and fails after the last try. */
export async function reopen<T>(open: () => Promise<T>, stopped: () => boolean): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    if (stopped()) return null
    try {
      return await open()
    } catch (error) {
      if (stopped()) return null
      if (attempt === WAITS_MS.length) throw error
      await new Promise(resolve => setTimeout(resolve, WAITS_MS[attempt]))
    }
  }
}
